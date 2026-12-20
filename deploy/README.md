# Loomy deployment and recovery

The single-host AWS pilot uses Pi Durable with Sarvam, AgentCore Browser with private recordings, Composio Gmail, and Supabase OAuth. See the [runtime gate evidence](../docs/runtime-gate.md) and [provider runbook](../packages/providers/README.md) for the live smoke commands. CI verifies the local fixture build. Run the production acceptance checks against the deployed origin and confirm storage recovery before inviting other users.

For Bedrock chat with voice input, store `SARVAM_DICTATION_API_KEY` in Secrets Manager and leave `SARVAM_API_KEY` unset. The latter selects Sarvam for chat and also provides a fallback for dictation. Existing bots retain their original model provider.

## Direct Google app connections

Keep the existing Google sign-in callback. Register an additional authorized redirect URI on the web client by appending `/api/loomy/connections/google/callback` to the exact HTTPS public origin. Enable the requested Google APIs, configure OAuth data access, and add test users while the consent screen is in testing.

Store `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, and `GOOGLE_OAUTH_TOKEN_KEY` together in the deployment secret. The last value is an independent 32-byte random key encoded as base64. Preserve it with backups. Replacing it requires reauthorization or a grant migration. Keep Composio configured for Slack, GitHub, Notion, and existing brokered Google connections. With all three Google fields present, new Google grants use per-app consent, PKCE, and encrypted token storage. Disconnect removes the local grant. To revoke project-wide Google access, visit the Google Account permissions page.

Verify the new flow with a dedicated account. Connect Drive, finish consent, return to Loomy, and run a read-only search for a known test file. Check denial and reconnect separately. Test the Photos Picker with the Picker API enabled. Calendar, Chat, Meet and restricted Gmail or Drive permissions can also require organization approval.

## Credential-free local Compose

Run from a clean checkout with Docker, Compose v2 (2.40.3 verified), curl and jq:

```sh
bash deploy/smoke-local.sh
docker compose -f deploy/compose.yaml down
```

The isolated fixture frontend is available on **http://localhost:3000** (override `LOOMY_HTTP_PORT` to avoid a conflict). The fixture tokens are intentionally not valid outside fixture mode. Caddy is bound to loopback, and the API and native Rivet engine have no host-published ports. The web image is built with Next's production build command; the Caddy path forwards the API's SSE frames without compression or buffering. Chromium is installed in the API image; the named API volume persists the local Actor store and fixture provider files.

To run an independent smoke on a machine where another checkout is running:

```sh
COMPOSE_PROJECT_NAME=loomy-smoke LOOMY_HTTP_PORT=3800 bash deploy/smoke-local.sh
COMPOSE_PROJECT_NAME=loomy-smoke LOOMY_HTTP_PORT=3800 docker compose -f deploy/compose.yaml down --volumes
```

The second command deletes **only that disposable test project's volumes**. Without `--volumes`, local Actor and browser data survive a restart. In CI, the workflow runs workspace lint/typecheck/unit/build/integration/browser checks and a separate Compose smoke; no paid provider is selected.

## AWS staging gate: Browser only

Prerequisites: AWS CLI v2, an authorized staging-only CloudFormation provisioning role, budget and supported AgentCore region. Target Mumbai (`ap-south-1`) subject to account access. Use an IAM Identity Center session or other approved temporary credentials, never checked-in keys.

Validate locally, without any AWS account:

```sh
python -m venv /tmp/loomy-cfn
/tmp/loomy-cfn/bin/pip install cfn-lint==1.61.0
/tmp/loomy-cfn/bin/cfn-lint -r ap-south-1 -t infra/pilot.yaml
```

With explicit provisioning authorization, **preview** a Browser-only stack first (the host is off by default):

```sh
export AWS_REGION=ap-south-1
# Choose the date and stack name for this temporary smoke.
aws cloudformation deploy --region "$AWS_REGION" \
  --stack-name loomy-pilot --template-file infra/pilot.yaml \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides DeployHost=false BrowserName=loomy_staging ExpiryDate="$EXPIRY_DATE" \
  --no-execute-changeset
```

Review the change set, budget and role boundaries before executing it. This creates an AgentCore Browser with recording enabled, a dedicated recording role writing to private encrypted S3, and a Browser smoke managed policy. Attach the latter to the approved smoke role only for the test; detach it afterwards. It does not grant infrastructure provisioning access.

Stack outputs `AgentCoreBrowserIdentifier` and `ArtifactsBucket` supply the local smoke's `LOOMY_AGENTCORE_BROWSER_IDENTIFIER` and `LOOMY_ARTIFACTS_BUCKET`. Recording objects use `loomy/recordings/`; app artifacts use `loomy/artifacts/`. The policy includes scoped session operations and account-level creation/listing of profile resources needed to test persistence; verify its effective resource scopes during the live gate.

From the development app, check that a real browser can sign into a dedicated test site via takeover, save the profile, close, and reopen the authenticated page; verify a screenshot, recording playback, and denial of another user's Live View and artifact access. Record the observed AWS session expiration, recording format/replay path and profile behavior. Do not promise inline MP4 downloads until tested. Stop the test sessions and clean up the specifically created test profiles.

## Automatic production deployments

A push to `main` must pass both verification jobs. The production job calls [.github/workflows/deploy.yml](../.github/workflows/deploy.yml) with only `id-token: write`. Pull requests and manual runs verify without deploying by default. If GitHub misses a push event, [the recovery workflow](../.github/workflows/recover-main.yml) checks the tip of main every 15 minutes and requests the same verification and deployment. It never retries a failed, cancelled or verification-only run. GitHub may delay scheduled checks. To verify and deploy the current main revision manually, use `gh workflow run ci.yml --ref main -f deploy=true`. Both jobs must still pass. Main runs are serialized and GitHub can supersede pending runs. The host fetches the tip of main and rejects stale SHAs. Publish GitHub Releases manually for milestones.

The separate `loomy-github-deploy` CloudFormation stack in Mumbai uses [infra/deploy.yaml](../infra/deploy.yaml). Supply the matching `loomy-pilot` outputs as parameters (identifiers only). On initial setup, supply ExistingProviderArn if the account already has GitHub OIDC. Preview stack changes with CAPABILITY_IAM before applying. Update the stack separately when its template or host changes.

Configure GitHub's `production` environment to allow only the branch `main`, without reviewers for automatic deployments. Copy stack outputs into environment variables.

| Stack output | GitHub variable |
| --- | --- |
| RoleArn | AWS_ROLE_ARN |
| Target | LOOMY_INSTANCE_ID |
| Document | LOOMY_DEPLOY_DOCUMENT |
| StatusBucket | LOOMY_STATUS_BUCKET |
| PublicOrigin (from the pilot stack) | LOOMY_PUBLIC_ORIGIN |

Before installing the role, compare the trust policy subject prefix with `gh api repos/vishal88736/loomy/actions/oidc/customization/sub --jq .sub_claim_prefix`. The trust policy matches GitHub's immutable repository subject, production environment, main ref, caller workflow name, reusable workflow path and STS audience. The role can invoke only the deployment document on the configured instance and read one status object. The host writes the run ID, attempt, SHA and outcome there. Match all fields before accepting success. No AWS keys or application secrets belong in Actions. Protect changes to main, especially workflows and deployment scripts, since the host executes code from that branch as administrator.

The existing checkout at `/opt/loomy/source` must be clean with the HTTPS origin. The host locks the rollout, preserves the running API and web images as `:previous`, refreshes the private environment on every rollout, and runs public smoke checks. A failed rollout restores the previous environment alongside the images. A failed build, health check or smoke test triggers a checkout and image rollback. This cannot undo data migrations, host loss or a hard process kill. Investigate timeouts via the SSM command ID before retrying. Re-run the failed job for the current main SHA or revert the change on main to deploy a correction. Use the manual bootstrap below for a fresh host.

### Docker disk space

Before each automated build, the host tags the running API and web images for rollback, prunes dangling images and clears unused build cache older than 24 hours. If the Docker filesystem has less than 10 GiB free after image cleanup, it clears all unused build cache instead. This leaves tagged images, containers, networks, volumes and the separate state disk intact.

The rollout checks free space again before changing the checkout. If less than 10 GiB remains, it stops with the running release in place. Check `docker system df` and `df -h /var/lib/docker` on the host. Investigate other disk use or increase the root volume before rerunning the failed deployment. Keep the tagged rollback images available.

## AWS public host

1. Create a private Secrets Manager JSON secret in the staging account. Required string keys: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SARVAM_API_KEY`, `COMPOSIO_API_KEY`, `RIVET_TOKEN` (generate a strong token). Use the default Secrets Manager encryption key or explicitly authorize decryption of a customer-managed key; never put secret contents into CloudFormation parameters.

   Add the optional `TAVILY_API_KEY` string to enable public web search in the API.
2. Update the reviewed stack with `DeployHost=true AppSecretArn=<secret-arn> ExpiryDate=`, keeping the same browser name and region. A blank expiry removes the staging review tag from the persistent stack. Preview and review the change set. The template creates a public subnet and only opens TCP 80/443, a single EC2 instance with IMDSv2, SSM access, an Elastic IP, a separately encrypted gp3 EBS volume, versioned private Rivet object storage and a private CloudWatch log group. Bootstrap installs the pinned Docker Compose version and mounts the volume at `/srv/loomy/state`. Docker requires that mount before starting. The API and control plane share only the private Docker network. The host role supplies short-lived AWS credentials to trusted containers. Do not schedule arbitrary untrusted containers on this host.
3. Obtain stack outputs without exposing secret values:

   ```sh
   aws cloudformation describe-stacks --stack-name loomy-pilot \
     --query 'Stacks[0].Outputs' --output table
   ```

   For initial bootstrap, use Systems Manager to access the host. In the Loomy checkout set DEPLOY_SHA to the full verified main commit and confirm the remote tip matches before building.

   ```sh
   git fetch --no-tags --depth=1 origin refs/heads/main
   test "$(git rev-parse FETCH_HEAD)" = "$DEPLOY_SHA" || exit 1
   git checkout --detach "$DEPLOY_SHA"
   mountpoint /srv/loomy/state
   ```

   Keep the local `.env` and Git credentials out of the build context.
4. Prepare the host environment with the stack outputs as arguments (only ARN/names/region, not secret values). Inside the host as administrator:

   ```sh
   python3 deploy/prepare-env.py --secret-arn "$APP_SECRET_ARN" --region "$AWS_REGION" \
     --browser-id "$BROWSER_ID" --artifacts-bucket "$ARTIFACTS_BUCKET" \
     --rivet-bucket "$RIVET_BUCKET" --log-group "$LOG_GROUP"
   bash deploy/deploy-host.sh --production
   ```

   This creates a mode-0600 environment file under `/run/loomy` (host memory-backed runtime storage), validates config without displaying it, builds pinned base images with a frozen lockfile, and waits for health. Only the private backend and Rivet control plane receive relevant credentials. Restrict host/SSM and Docker access: container env values are visible to a host administrator. Re-run secret preparation after a reboot or rotation; do not print `docker compose config` or inspect private container environments.

5. With explicit DNS authorization, use the stack's `ElasticIp` to add a DNS-only A record named `loomy` at Cloudflare for `example.com`. Configure Supabase Site URL `https://loomy.example.com` and exact callback `https://loomy.example.com/auth/callback`; configure Google OAuth with the Supabase provider callback and disable password authentication/registration at Supabase in production. Register the origin with Composio if needed. Caddy obtains HTTPS automatically once DNS and the public route work.

## Release acceptance

Run `bash deploy/smoke-production.sh` only after deployment. Then, with an authorized dedicated test user:

- Sign in through interactive OAuth and confirm authenticated replies stream without buffering. Verify the production API returns HTTP 401 for password sessions outside the explicitly configured test account. Disable the email provider at Supabase when a dedicated production project moves to OAuth-only access.
- Connect the test inbox and save a browser profile through takeover. Schedule work in chat, close every client, wait for cold sleep, restart the runner before the job is due, and check one outcome in the correct conversation. Verify recorded artifacts only load for the owner.
- Interrupt a run and confirm recovery or an explicit interrupted status; simulate a lost provider response with a committed write and confirm no unsafe retry. Disconnect SSE and confirm event cursor replay.
- Restart the host, confirm the data mount, retained profile and transcript, then rehearse the restore procedure below. Measure downtime, loss window, cold-wake time, provider expiration, and recording access before any external users. The recovery time objective and actual recoverable data window are **not measured** yet.

For a shared project, production can opt in to password acceptance for one verified test account. Set the optional `LOOMY_PASSWORD_TEST_ACCOUNT` field in the runtime secret to the Loomy owner fingerprint and SHA-256 of its normalized email, separated by a colon. Keep the original login credentials with the test user. The matching email can submit the password form and the API accepts only the verified owner. Use `bash deploy/smoke-production.sh --password-test` for this configuration. To disable password testing, remove the optional field, rerender the runtime environment and redeploy.

## Recovery, replacement and cleanup

This pilot is a **single point of failure**. EBS holds Rivet's local log and cache plus Caddy state; S3 holds durable cold objects and recordings. S3 versioning alone is not a backup/recovery guarantee.

- For a planned upgrade or backup, stop accepting new work, wait for or explicitly interrupt existing runs, stop the stack cleanly (regenerate the env file if needed), then create a tagged EBS snapshot. Record the deployed SHA, stack name, volume ID, snapshot ID and recovery point. Preserve the existing S3 bucket and version history. Restart with the same commit/config after the snapshot.
- For a process or host reboot with healthy storage, keep the same volume and buckets. The host boot configuration mounts EBS before Docker; containers configured with `restart: unless-stopped` restart if they were running before reboot. Regenerate the env file and run the deployment command if the stack was deliberately stopped. Check API health and the latest run events.
- For host replacement, stop/fence the old host first; **never run two control planes against the same S3 namespace**. After a safe unmount and old-host stop, verify the old EBS attachment can be released before replacement (an EBS volume cannot be attached to both hosts). Preview a stack update that changes `HostPrivateIp` between the two permitted addresses. This forces EC2 replacement while keeping the same EBS volume, buckets and Elastic IP; inspect the change set and verify that storage and addresses are retained. The replacement's bootstrap locates the volume by ID and waits for attachment. If the volume itself is lost, set an approved snapshot ID using `RestoreSnapshotId` in the replacement update. This replaces the EBS volume; the old volume is retained. Consult the measured recovery procedure for consistency with the S3 cold store. Do not restore only one part of the state or overwrite newer S3 data without verifying the actual recovery boundary.
- Use SSM and CloudWatch for diagnosis; confirm the EBS mount, log-directory contents, Caddy certificate state, health and completed run IDs after recovery. Replay and inspect any ambiguous provider writes before allowing new work. Before release, conduct a live recovery drill and record the measured outage.

For an expired test stack, detach the temporary smoke policy from the smoke role and stop the specific test sessions; after confirming no required data will be lost, delete the stack:

```sh
aws cloudformation delete-stack --stack-name loomy-pilot
aws cloudformation wait stack-delete-complete --stack-name loomy-pilot
```

The stack deliberately retains versioned S3 buckets, EBS volumes and CloudWatch logs on normal deletion; remove these and any snapshots/test profiles only after reviewing their identifiers, retention obligations and data ownership. The expiry tag is a reminder, not a deletion scheduler. Remove any obsolete DNS record with separate authorization. Revoke temporary credentials and review the actual bill after teardown.

### Usage recovery

Loomy saves the chat result before settling account usage. A failed accounting write retries after one second, doubling up to one minute. On wake, the owner actor uses pending markers to recover receipts from committed Pi responses. Retries reuse the original call IDs and timestamps. A provider response without usage cannot be charged from the transcript alone.

Check the API logs for these events.

- Look for `UsageAccountingFailed` after three consecutive failures or a scheduling failure. Check Rivet storage and scheduler health. A pending marker survives until the accounting save succeeds.
- Look for `UsageReportMissing` when a completed provider response has no usable counts. Verify provider usage reporting. Never replay a user request to reconstruct usage.

## Optional Web Push

Generate a stable VAPID key pair once per environment with `pnpm --filter @loomy/api exec web-push generate-vapid-keys` in a private terminal. Store only the private key as `LOOMY_VAPID_PRIVATE_KEY` in the existing Secrets Manager JSON secret. Keep the value out of logs and build arguments. The API derives the public key at runtime. A key change requires devices to subscribe again. Leave the field absent to disable push. No additional AWS services are required.

Allow outbound HTTPS to the browser push services listed in [push.ts](../apps/api/src/push.ts). The owner Actor stores device subscriptions and pending deliveries. It retries timeouts, rate limits and temporary server failures up to five times, with jitter and any longer `Retry-After` delay. Scheduled results expire after six hours and other alerts after a day. On wake the Actor schedules outstanding work again. A provider accepting the message ends retries. This does not confirm display. A timeout after acceptance can cause a duplicate, so retries use a stable topic and notification tag.

Look for `PushScheduleFailed` and `PushDeliveryFailed` in API logs. Check signing configuration for authentication errors. Expired subscriptions are removed automatically. To verify Apple and Google delivery, use a signed-in device on each platform, enable notifications and schedule a short task. Leave the conversation, check that the alert opens the correct bot and disable notifications afterward.
