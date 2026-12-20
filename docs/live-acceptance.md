# Loomy live acceptance checklist

Last updated: `2026-12-20`
Production origin: `https://d20wvis3736tfa.cloudfront.net`
Baseline deployed SHA at start of audit: `85e5f07fc85a4def25a7a0e21dd26c67f6b53894`
Current deployed SHA: pending push/deploy monitoring (update after rollout)

> Mocked and fixture tests are **never** counted as live verification. Unchecked rows remain pending or blocked until exercised against live providers with explicit approval gates and provider-side read-back.

## 1. Google Cloud configuration

- [x] Install Google Cloud CLI (`gcloud` authenticated).
- [x] Complete CLI sign-in command.
- [x] Verify authentication using `gcloud auth list` — active account `agrawalvishal804@gmail.com`.
- [x] Identify Loomy's project using `gcloud projects list` — `creavate-514010` (project number `435031135316`), matching both Secrets Manager `GOOGLE_OAUTH_CLIENT_ID` and Cognito Google IdP `client_id` (`CLIENT_IDS_MATCH=True`, `CLIENT_SECRETS_MATCH=True`).
- [x] Enable all 13 required Google APIs in `creavate-514010`:
  - `calendar-json.googleapis.com` (already enabled)
  - `docs.googleapis.com` (already enabled)
  - `drive.googleapis.com` (already enabled)
  - `gmail.googleapis.com` (already enabled)
  - `photospicker.googleapis.com` (already enabled)
  - `sheets.googleapis.com` (already enabled)
  - `slides.googleapis.com` (enabled `2026-12-20`)
  - `meet.googleapis.com` (enabled `2026-12-20`)
  - `photoslibrary.googleapis.com` (enabled `2026-12-20`)
  - `tasks.googleapis.com` (enabled `2026-12-20`)
  - `people.googleapis.com` (enabled `2026-12-20`)
  - `forms.googleapis.com` (enabled `2026-12-20`)
  - `chat.googleapis.com` (enabled `2026-12-20`)
- [ ] **Manual Console step**: Configure OAuth consent screen and requested data access scopes in Google Cloud Auth Platform (`https://console.cloud.google.com/auth/overview`). Not writable via non-deprecated `gcloud` APIs (`iap oauth-brands` is deprecated/disabled).
- [ ] **Manual Console step**: Add both Google accounts (`agrawalvishal804@gmail.com`, `rajutatuskar2006@gmail.com`) as test users while the consent screen is in Testing.
- [ ] **Manual Console step**: Register additional redirect URI on the existing Web OAuth client (`https://console.cloud.google.com/auth/clients`):
  - Keep existing Cognito sign-in callback: `https://loomy-997416683339.auth.ap-south-1.amazoncognito.com/oauth2/idpresponse`
  - Add direct Google app callback: `https://d20wvis3736tfa.cloudfront.net/api/loomy/connections/google/callback`
  - Note: Production route check `GET /api/loomy/connections/google/callback?state=invalid-smoke&error=access_denied` returned `HTTP 401` (fail-closed unauthenticated check passed).

## 2. AWS configuration

- [x] Verify active AWS CLI authentication (`997416683339`, `ap-south-1`).
  - [ ] **Security action required**: Current session is `arn:aws:iam::997416683339:root`; switch local CLI to a scoped IAM role or IAM Identity Center session.
- [x] Verify required keys exist and are non-empty in `loomy/prod/app` Secrets Manager (`arn:aws:secretsmanager:ap-south-1:997416683339:secret:loomy/prod/app-coiXWg`, no values printed):
  - `GOOGLE_OAUTH_CLIENT_ID` (project `435031135316`, `.apps.googleusercontent.com` suffix OK, matches Cognito)
  - `GOOGLE_OAUTH_CLIENT_SECRET` (present, matches Cognito)
  - `GOOGLE_OAUTH_TOKEN_KEY` (present, valid 32-byte base64 key)
  - `COMPOSIO_API_KEY` (present, len >= 16)
  - `SARVAM_DICTATION_API_KEY` (present)
  - `TAVILY_API_KEY` (present, `tvly-` prefix OK)
  - Also present: `RIVET_TOKEN`, `LOOMY_VAPID_PRIVATE_KEY`
  - Intentionally absent: `SARVAM_API_KEY`
- [x] Preserve Bedrock as the chat model — verified on EC2 `/run/loomy/deploy.env` and `loomy-api-1` container (`LOOMY_MODEL_PROVIDER=bedrock`, `LOOMY_BEDROCK_MODEL=apac.amazon.nova-lite-v1:0`, `LOOMY_TOOL_PROVIDER=composio`, `LOOMY_AUTH_MODE=cognito`, `LOOMY_GOOGLE_AUTH_ENABLED=true`, `LOOMY_BROWSER_PROVIDER=agentcore`).
- [ ] **Manual security step**: Rotate any API keys previously shared in chat (Tavily, Sarvam dictation, Composio, Google OAuth secret if shared), update `loomy/prod/app`, and trigger rollout to refresh `/run/loomy/deploy.env`. Do **not** replace `GOOGLE_OAUTH_TOKEN_KEY` without migrating/reauthorizing stored grants.

## 3. Defects found and fixed during live verification

1. **`9bb2bf8` — `fix: Send type header in Composio proxy parameters`**
   - Live reproduction against Composio v3.1 `/tools/execute/proxy`: Notion search failed with `HTTP 400` (`Error in payload.parameters.0.type: Required`) because `packages/providers/src/composio.ts` sent `in: "header"` instead of `type: "header"`. Affects Notion and `github.issue.update`.
   - Verified fix live against Composio v3.1: `type: "header"` returned `HTTP 200`, proxy status `200`, 5 Notion pages.
2. **`227b3c7` — `fix: Map Composio bad-account 422 errors to reconnect 409`**
   - Live reproduction against expired/revoked Composio accounts (`googledrive` EXPIRED, `gmail` EXPIRED, `notion` REVOKED): Composio v3.1 returned `HTTP 422` (`TOOL_AUTH_BadConnectedAccountState`), which `ComposioClient.request` mapped to generic `503`.
   - Fixed via TDD to map only `TOOL_AUTH_BadConnectedAccountState` to recoverable `409` (`Reconnect <app>...`), preserving `503` for other errors.

## 4. Live integration testing (15 apps, 47 operations)

Status key: `LIVE PASS` = verified directly against the real provider; `BLOCKED` = waiting for manual Google OAuth setup/consent, Composio auth config/connection, Workspace account, or approved dedicated test resource.

Current Composio v3.1 inventory (`2026-12-20`):
- Enabled auth configs: `gmail`, `googledrive`, `notion` (`slack` and `github` have no auth configs or connected accounts yet; both support Composio-managed `OAUTH2`).
- Connected accounts (5):
  - `15751b4c` (`rajutatuskar2006@gmail.com`): `gmail` `ACTIVE`, `notion` `ACTIVE`, `notion` `REVOKED`, `googledrive` `EXPIRED`.
  - `60c622ae` (`agrawalvishal804@gmail.com`): `gmail` `EXPIRED`.
- Direct Google OAuth grants: none yet on EC2 host (`/srv/loomy/state/api/providers/` has no `google-grants-v1`).

| App | Operation | Live status | Evidence / Blocker |
| --- | --- | --- | --- |
| Gmail | `gmail.read` | PARTIAL (`LIVE PASS` read-only proxy; UI/app E2E pending) | Composio v3.1 proxy `messages?labelIds=INBOX&maxResults=5` -> `200` (5 msgs) + message metadata -> `200` (`has_subject_hdr=True`, `has_snippet=True`) on `15751b4c` ACTIVE account. Cross-owner proxy -> `400 ExternalProxy_UserIdMismatch`; cross-owner status list -> `0` items; expired `60c622ae` -> `422 TOOL_AUTH_BadConnectedAccountState`. |
| Gmail | `gmail.draft.create` | BLOCKED | Needs dedicated test account authorization & approved write in Loomy UI + read-back. |
| Gmail | `gmail.draft.update` | BLOCKED | Needs approved unsent draft ID + read-back. |
| Google Drive | `drive.search` | BLOCKED | Legacy Composio account is `EXPIRED` (`422 TOOL_AUTH_BadConnectedAccountState`). Direct Google OAuth pending Console redirect URI + consent. |
| Google Drive | `drive.create` | BLOCKED | Pending direct Google OAuth + approved write + read-back. |
| Google Drive | `drive.update` | BLOCKED | Pending direct Google OAuth + approved write + read-back. |
| Google Docs | `docs.read` | BLOCKED | Pending direct Google OAuth + consent. |
| Google Docs | `docs.create` | BLOCKED | Pending direct Google OAuth + approved write + read-back. |
| Google Docs | `docs.update` | BLOCKED | Pending direct Google OAuth + approved write + read-back. |
| Google Sheets | `sheets.read` | BLOCKED | Pending direct Google OAuth + consent. |
| Google Sheets | `sheets.append` | BLOCKED | Pending direct Google OAuth + approved write + read-back. |
| Google Sheets | `sheets.update` | BLOCKED | Pending direct Google OAuth + approved write + read-back. |
| Google Slides | `slides.read` | BLOCKED | Pending direct Google OAuth + consent. |
| Google Slides | `slides.create` | BLOCKED | Pending direct Google OAuth + approved write + read-back. |
| Google Slides | `slides.update` | BLOCKED | Pending direct Google OAuth + approved write + read-back. |
| Google Calendar | `calendar.list` | BLOCKED | Pending direct Google OAuth + consent. |
| Google Calendar | `calendar.create` | BLOCKED | Pending direct Google OAuth + approved write + read-back. |
| Google Calendar | `calendar.update` | BLOCKED | Pending direct Google OAuth + approved write + read-back. |
| Google Meet | `meet.read` | BLOCKED | Pending direct Google OAuth + Workspace account check + consent. |
| Google Meet | `meet.create` | BLOCKED | Pending direct Google OAuth + Workspace account check + approved write + read-back. |
| Google Meet | `meet.update` | BLOCKED | Pending direct Google OAuth + Workspace account check + approved write + read-back. |
| Google Photos | `photos.pick` | BLOCKED | Pending direct Google OAuth + consent + interactive Picker selection. |
| Google Photos | `photos.get_selection` | BLOCKED | Pending completed live Picker session. |
| Google Photos | `photos.album.create` | BLOCKED | Pending direct Google OAuth + approved write + read-back. |
| Google Photos | `photos.album.update` | BLOCKED | Pending app-created album ID + approved write + read-back. |
| Google Tasks | `tasks.list` | BLOCKED | Pending direct Google OAuth + consent. |
| Google Tasks | `tasks.create` | BLOCKED | Pending direct Google OAuth + approved write + read-back. |
| Google Tasks | `tasks.update` | BLOCKED | Pending direct Google OAuth + approved write + read-back. |
| Google Contacts | `contacts.search` | BLOCKED | Pending direct Google OAuth + consent. |
| Google Contacts | `contacts.create` | BLOCKED | Pending direct Google OAuth + approved write + read-back. |
| Google Contacts | `contacts.update` | BLOCKED | Pending direct Google OAuth + approved write + read-back. |
| Google Forms | `forms.read` | BLOCKED | Pending direct Google OAuth + consent. |
| Google Forms | `forms.summarize` | BLOCKED | Pending direct Google OAuth + consent + test form responses. |
| Google Forms | `forms.create` | BLOCKED | Pending direct Google OAuth + approved write + read-back. |
| Google Forms | `forms.update` | BLOCKED | Pending direct Google OAuth + approved write + read-back. |
| Google Chat | `chat.spaces.list` | BLOCKED | Pending direct Google OAuth + Workspace Chat API membership + consent. |
| Google Chat | `chat.message.create` | BLOCKED | Pending direct Google OAuth + Workspace Chat API membership + approved write + read-back. |
| Google Chat | `chat.message.update` | BLOCKED | Pending direct Google OAuth + Workspace Chat API membership + approved write + read-back. |
| Slack | `slack.thread.read` | BLOCKED | No Slack auth config or connected account in Composio yet (`composio_managed: ["OAUTH2"]` supported). |
| Slack | `slack.message.post` | BLOCKED | Needs Slack auth config/connection + dedicated channel + approved write + read-back. |
| Slack | `slack.message.update` | BLOCKED | Needs Slack auth config/connection + app message `ts` + approved write + read-back. |
| GitHub | `github.issues.list` | BLOCKED | No GitHub auth config or connected account in Composio yet (`composio_managed: ["OAUTH2"]` supported). |
| GitHub | `github.issue.create` | BLOCKED | Needs GitHub auth config/connection + dedicated test repo + approved write + read-back. |
| GitHub | `github.issue.update` | BLOCKED | Needs GitHub auth config/connection + test issue + approved write + read-back. (Header format fix `9bb2bf8` resolves Composio v3.1 `400`.) |
| Notion | `notion.pages.search` | PARTIAL (`LIVE PASS` read-only proxy; UI/app E2E pending) | Composio v3.1 proxy `POST /v1/search` with `type: "header"` (`9bb2bf8`) -> `200`, proxy `200`, 5 pages on `15751b4c` ACTIVE account. Cross-owner proxy -> `400 ExternalProxy_UserIdMismatch`; revoked account -> `422 TOOL_AUTH_BadConnectedAccountState`. |
| Notion | `notion.blocks.append` | BLOCKED | Needs dedicated test page + approved write + read-back (after deploying `9bb2bf8`). |
| Notion | `notion.block.update` | BLOCKED | Needs test paragraph block ID + approved write + read-back (after deploying `9bb2bf8`). |

Denial and revocation checks pending interactive UI sign-in for all 15 apps (Composio revoked/expired rejection verified directly for `notion` and `googledrive`/`gmail`).

## 5. Final production verification

- [x] **Sarvam voice-to-text API reachable**: Direct `POST https://api.sarvam.ai/v2/dictate` with `SARVAM_DICTATION_API_KEY` and 1s silent Ogg/Opus clip -> `HTTP 200`, `degraded: null`, `usage: { audio_duration_s: 1.0, words: 0 }`. (Interactive microphone test in browser UI still pending.)
- [x] **Tavily web search API reachable**: Direct `POST https://api.tavily.com/search` with `TAVILY_API_KEY` -> `HTTP 200`, 2 results. (Signed-in chat tool call still pending.)
- [x] **Bedrock chat model reachable**: `aws bedrock-runtime converse --model-id apac.amazon.nova-lite-v1:0` in `ap-south-1` -> OK (`inputTokens: 5, outputTokens: 2, totalTokens: 7`).
  - [ ] Signed-in browser chat + SSE reconnect recovery test (needs interactive Google sign-in).
- [x] **Both accounts have 250,000 weekly tokens**: DynamoDB `loomy-pilot-users` scan confirmed `agrawalvishal804@gmail.com` (`weeklyTokenLimit: 250000`, `status: active`) and `rajutatuskar2006@gmail.com` (`weeklyTokenLimit: 250000`, `status: active`). Note: `/run/loomy/deploy.env` sets `LOOMY_DEFAULT_FREE_TOKENS=25000` and `LOOMY_WEEKLY_TOKEN_LIMIT=25000` as the default for newly created users.
- [x] **Production HTTP smoke check**: `SMOKE_AUTH_MODE=cognito-google bash deploy/smoke-production.sh https://d20wvis3736tfa.cloudfront.net` passed (HTTPS, redirect, `/api/health`, sign-in, unauthenticated 401 checks).
- [x] **EC2 container health & logs**: `loomy-web-1`, `loomy-api-1`, `loomy-caddy-1`, `loomy-rivet-1` healthy; zero `error`/`fail`/`warn`/`usage`/`push`/`callback`/`google` lines in last 24h of `loomy-api-1` logs.
- [ ] **Multi-node workflow execution with real data**: Blocked pending interactive sign-in and live connected app grants.
- [ ] **Scheduled workflow execution (live production cron)**: Blocked pending interactive sign-in and live connected app grants.
- [ ] **Confirm actual destination changes after approval**: Blocked pending dedicated test resources and interactive approvals.
- [ ] **End-to-end cross-account isolation in browser UI**: API-level Composio isolation passed (`400 ExternalProxy_UserIdMismatch`, `0` items on cross-owner list); signed-in two-account UI verification still pending.
- [ ] **Browser automation & recording playback**: `loomy_pilot-lTDTt7dmFV` is `READY` with S3 recording enabled. Existing S3 batch `01MA98SMM9RV5Q2MRDRN0JXZ65/batch_1797755033868.ndjson.gz` (300 events, `2026-12-20T08:23:53Z`–`08:23:58Z`) contains only rrweb type `6` plugin events (no visual DOM types `0–4`, which `visualRecordingEvents` intentionally filters out). Needs a longer signed-in live browser session verifying DOM frames and UI replay playback.

## 6. Local verification suite (`2026-12-20`)

- `pnpm typecheck` — PASS
- `pnpm lint` — PASS
- `pnpm test` — PASS (prototype 17/17, `@loomy/web`, `@loomy/providers` 26/26, `@loomy/api` 103/103, `deploy/validate-env.test.mjs` 7/7)
- `pnpm test:integration` — PASS (20 passed, 7 env-gated skipped)
- `pnpm build` — PASS (Next.js 16.4.5)
- `python3 -B deploy/prepare-env.test.py` — PASS (5/5)
- `bash deploy/rollout.test.sh` — PASS
- `git diff --check` — PASS
- `pnpm test:browser` — PASS (43/43, 3.8m)
