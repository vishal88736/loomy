# Loomy

**An open-source personal AI assistant that keeps working in the background — even after you close the app.**

Built on [Rivet](https://rivet.dev/) Actors, Pi Durable, Next.js 16, and AWS.

**Live pilot:** [d20wvis3736tfa.cloudfront.net](https://d20wvis3736tfa.cloudfront.net)

[Features](#features) · [Architecture](#architecture--data-flow) · [AWS Stack](#how-aws-is-used) · [Connected Apps](#connected-apps-15-apps--50-operations) · [Quick Start](#quick-start) · [Testing](#testing--verification) · [Deployment](#deployment--cicd) · [Docs](#documentation)

---

## Overview

Most AI chatbots lose momentum the moment you refresh or close the tab. Loomy runs each user's bots as durable Actors backed by persistent SQLite and object storage, so tasks, streams, schedules, and approvals survive disconnects, sleeps, and restarts.

- **Human-in-the-loop by default:** Every mutating external action requires an explicit approval bound to the exact owner, connection, destination, and payload hash.
- **Separate sign-in and app consent:** Signing in with Google establishes your Loomy identity only. Google apps use incremental direct OAuth with PKCE; Slack, GitHub, Notion, and legacy accounts use Composio.
- **Honest verification:** Automated checks cover fixture/mocked REST contracts alongside targeted live production verification recorded in [docs/live-acceptance.md](docs/live-acceptance.md).

---

## Features

### Bots & Durable Chat
- Create multiple bots with custom instructions, isolated transcripts, schedules, and animated avatars (custom shapes, colors, and `flat` / `fluffy` / `glass` materials).
- Stream Markdown replies (links, lists, tables, code) over SSE with `Last-Event-ID` cursor replay and bounded JSON snapshot fallback on stalled streams.
- Attach, paste, or drop up to **10 JPEG, PNG, or WebP images** per message (5 MB each), stored privately and resized for follow-ups.
- Use **voice dictation** (up to 30 seconds) via Sarvam Dictate — editable before sending, audio never persisted.
- Search the public web with cited source links via **Tavily**.
- Pause on structured clarifying questions (`ask_user_question`) or approval cards without losing turn state.

### Visual Multi-Node Workflows
- Describe recurring automation in plain English (e.g., *"Every weekday at 9 AM Asia/Kolkata, get today's Calendar meetings, find meeting notes files in Drive, summarize them, and ask me before posting to Slack"*).
- View, zoom, edit, connect, and disconnect typed DAG nodes inline in chat — with cycle detection, missing-connection alerts, and versioned snapshots (`v1`, `v2`, `v3`).
- Gate every write or edit behind its own approval card displaying upstream outputs and target destination before execution.
- Switch seamlessly to a keyboard-accessible ordered step list on mobile screens.

#### Create a Google Doc for each new GitHub issue

1. Connect **GitHub** and **Google Docs** in Apps. In chat, ask *“Create a workflow to make a Google Doc with headings for each new GitHub issue.”*
2. Paste the repository URL when prompted. Check the repository and the **Create document** step on the latest card. Edit the title and body if needed, then save. Lines starting with `# ` or `## ` become headings. Use `{{trigger.title}}`, `{{trigger.body}}`, `{{trigger.number}}` and `{{trigger.url}}` for issue details.
3. Select **Activate**. Loomy checks every 15 minutes by default. **Check now** runs the same check immediately. Only issues created after activation qualify. Editing an older issue or opening a pull request does not trigger a document.
4. Review each proposed document in chat. Approve to create it or deny to skip it. A successful write includes a link after Loomy verifies the content. If the outcome is uncertain, check the destination before retrying.

**Delete workflow** removes all versions of one workflow and stops its schedules. **Delete bot** in the sidebar removes that bot's chat, uploaded images, workflows and schedules. Each action has a separate confirmation. Items in connected apps stay intact.

### Scheduling & Background Runs
- Create, pause, resume, update, and inspect recurring timezone-aware schedules through chat and the schedule panel.
- Execute schedules via native Rivet Actor cron with durable occurrence deduplication so duplicate wake-ups never trigger duplicate runs or writes.
- Pin scheduled workflows to immutable versions and pause execution cleanly when app authorization is revoked.

### Browser Automation & Takeover
- Drive real Chromium locally (fixture mode) or **Amazon Bedrock AgentCore Browser** in production (`ap-south-1`).
- Watch live automation, pause and **take control** (60-second signed DCV Live View URL) to sign in interactively, save the per-owner browser profile, and hand control back.
- Capture private PNG screenshots and replay owner-scoped native `rrweb` recordings (filtering out console/network plugin events before rendering in an isolated viewer).

### Installable Web App & Web Push
- Install on desktop or mobile (including iOS 16.4+ Add to Home Screen).
- Receive generic, content-free push notifications for replies, questions, approvals, scheduled results, and interrupted tasks — clicking opens the relevant bot directly.

---

## Architecture & Data Flow

![Loomy data flow from CloudFront through Caddy, the API and Rivet to Bedrock, connected apps and storage](docs/chat-data-flow.svg)

[Open full size](docs/chat-data-flow.svg) · [Edit in Excalidraw](docs/chat-data-flow.excalidraw)

### Request & Execution Flow
1. **Edge & Routing:** CloudFront terminates HTTPS and forwards traffic over HTTP port 80 to Caddy, which routes `/api/loomy/*` (including unbuffered SSE streams) to the TypeScript API and everything else to Next.js 16.
2. **Auth & Quotas:** AWS Cognito handles Google OAuth sign-in and issues JWTs (with optional Supabase or local fixture auth modes). DynamoDB (`loomy-pilot-users`) maps each user to a stable Loomy `ownerId` and weekly token allowance (`unlimited` or numeric cap).
3. **Durable Execution:** Each user owns a Rivet Actor (`RivetKit 3.1.1`) backed by Actor SQLite, local EBS logs, and private versioned S3 cold storage. Pi Durable (`1.7.0`) orchestrates streaming turns, tools, and approvals inside the Actor.
4. **Models & Tools:** Amazon Bedrock Nova Lite powers chat via IAM `HostRole` (Sarvam GLM 5.3 Flash is selectable via `LOOMY_MODEL_PROVIDER=sarvam`). `SARVAM_DICTATION_API_KEY` enables voice input independently of the chat model, and `TAVILY_API_KEY` enables cited web search.
5. **Connected Apps:** Direct Google OAuth (`PKCE S256`, AES-256-GCM encrypted token storage) serves new Google app connections at `/api/loomy/connections/google/callback`. Composio v3.1 serves Slack, GitHub, Notion, and legacy brokered accounts.
6. **Browser & Recordings:** AgentCore Browser runs isolated Chromium sessions with saved per-owner profiles, signed Live View URLs, private S3 screenshots (`loomy/artifacts/`), and native recordings (`loomy/recordings/`).

See [deploy/compose.production.yaml](deploy/compose.production.yaml), [infra/pilot.yaml](infra/pilot.yaml), and [apps/api/src/server.ts](apps/api/src/server.ts) for the exact runtime configuration.

---

## Tech Stack

| Layer | Technologies |
| --- | --- |
| **Web Frontend** | Next.js 16 (App Router, Turbopack), React 19, TypeScript, Tailwind CSS 4, Streamdown, `open-bot-avatar`, `@rrweb/replay` |
| **API & Agent Runtime** | Node.js 24, TypeScript, Rivet Actors (`RivetKit 3.1.1`), Pi Durable (`1.7.0`), Zod, `cron-parser`, `web-push` |
| **Models & AI Services** | Amazon Bedrock Nova Lite (`apac.amazon.nova-lite-v1:0`), Sarvam GLM 5.3 Flash (optional chat), Sarvam Dictate (voice), Tavily (web search) |
| **Integrations & Browser** | Direct Google OAuth 2.0 (PKCE + AES-256-GCM), Composio v3.1 Proxy, Playwright, Amazon Bedrock AgentCore Browser + DCV Web Client |
| **Auth & Data** | AWS Cognito + DynamoDB (production), Supabase Auth (optional dev/OAuth), local fixture auth (credential-free dev/CI) |
| **Infrastructure & CI/CD** | Docker Compose, Caddy, CloudFormation (`infra/pilot.yaml`, `infra/deploy.yaml`), GitHub Actions with OIDC |

---

## How AWS Is Used

Production runs in **`ap-south-1` (Mumbai)** with keyless IAM roles — no static AWS keys in the runtime:

| AWS Service | Role in Loomy |
| --- | --- |
| **Amazon Bedrock** | Streaming chat & tool calling (`apac.amazon.nova-lite-v1:0`) via EC2 IAM `HostRole`. |
| **AgentCore Browser** | Managed Chromium automation, 60s signed DCV Live View, saved profiles, and S3 session recordings. |
| **Amazon Cognito** | Google OAuth sign-in, hosted domain callback, and JWT verification. |
| **Amazon DynamoDB** | User registry (`loomy-pilot-users`), stable `ownerId` mapping, and `unlimited` / weekly quota limits. |
| **CloudFront + EC2 + EBS** | HTTPS edge termination forwarding to Caddy, Docker Compose, and encrypted gp3 EBS state (`/srv/loomy/state`). |
| **Amazon S3** | Private versioned Rivet object storage, browser screenshots, recordings, and deploy status marker. |
| **Secrets Manager** | Runtime secret injection rendered into mode-`0600` tmpfs `/run/loomy/deploy.env` on every rollout. |
| **CloudWatch + SSM + IAM OIDC** | Centralized container logs, remote operations, and keyless GitHub Actions deployment with automatic rollback. |

---

## Connected Apps (15 Apps · 50 Operations)

The shared catalog in [packages/contracts/src/apps.ts](packages/contracts/src/apps.ts) defines **50 operations across 15 integrations**. All write and edit operations require explicit user approval before execution.

| App | Auth Path | Operations | Live Verification Status |
| --- | --- | --- | --- |
| **Gmail** | Direct Google OAuth / Composio (legacy) | `gmail.read`, `gmail.draft.create`, `gmail.draft.update` | **Live verified** (read, deny, dedup approve, edit, read-back, expiry `409`, isolation) |
| **Notion** | Composio v3.1 | `notion.pages.search`, `notion.blocks.append`, `notion.block.update` | **Live verified** (search, deny, dedup approve, edit, read-back, revoked `409`, isolation) |
| **Google Drive** | Direct Google OAuth | `drive.search`, `drive.create`, `drive.update` | OAuth `302 OK`; live consent & writes pending |
| **Google Docs** | Direct Google OAuth | `docs.read`, `docs.create`, `docs.update` | OAuth `302 OK`; live consent & writes pending |
| **Google Sheets** | Direct Google OAuth | `sheets.read`, `sheets.append`, `sheets.update` | OAuth `302 OK`; live consent & writes pending |
| **Google Slides** | Direct Google OAuth | `slides.read`, `slides.create`, `slides.update` | OAuth `302 OK`; live consent & writes pending |
| **Google Calendar** | Direct Google OAuth | `calendar.list`, `calendar.create`, `calendar.update` | OAuth `302 OK`; live consent & writes pending |
| **Google Meet** | Direct Google OAuth *(Workspace)* | `meet.read`, `meet.create`, `meet.update` | OAuth `302 OK`; Workspace consent & writes pending |
| **Google Photos** | Direct Google OAuth (Picker + app albums) | `photos.albums.list`, `photos.pick`, `photos.get_selection`, `photos.album.create`, `photos.album.update` | OAuth `302 OK`; live Picker & album checks pending |
| **Google Tasks** | Direct Google OAuth | `tasks.list`, `tasks.create`, `tasks.update` | OAuth `302 OK`; live consent & writes pending |
| **Google Contacts** | Direct Google OAuth | `contacts.search`, `contacts.create`, `contacts.update` | OAuth `302 OK`; live consent & writes pending |
| **Google Forms** | Direct Google OAuth | `forms.read`, `forms.summarize`, `forms.create`, `forms.update` | OAuth `302 OK`; live consent & writes pending |
| **Google Chat** | Direct Google OAuth *(Workspace)* | `chat.spaces.list`, `chat.message.create`, `chat.message.update` | OAuth `302 OK`; Workspace consent & writes pending |
| **Slack** | Composio v3.1 | `slack.thread.read`, `slack.message.post`, `slack.message.update` | Auth config & Connect Link verified; live consent pending |
| **GitHub** | Composio v3.1 | `github.repos.list`, `github.pulls.list`, `github.issues.list`, `github.issue.create`, `github.issue.update` | Auth config & Connect Link verified; live consent pending |

See [docs/google-service-coverage.md](docs/google-service-coverage.md) for Workspace caveats, Google Photos Picker vs. retired Library listing scopes, and excluded Google APIs (e.g., Keep). Full live evidence lives in [docs/live-acceptance.md](docs/live-acceptance.md).

### Monitor apps while chat is closed

Try **“Check every connected app every two hours and give me a digest.”** Asking for **all apps** also includes integrations you have yet to connect. Chat uses the shared catalog to look up operations, account status, input fields and available outputs. If the model misses an app or only describes a plan, Loomy can complete an unambiguous monitoring request using catalog reads. An always-on request without a specific interval defaults to hourly in UTC.

1. Review the draft in chat. To add sources to the most recent draft with a single summary, try **“Also include Google Tasks in this digest.”** The new version preserves the earlier steps, settings, approvals and schedule. Ask for timing changes separately with **“Change it to every 30 minutes in Asia/Kolkata.”**
2. Connect missing accounts in **Apps** (the **Connections** button). Answer setup questions in chat, for example **“Set the Google Drive query to quarterly reports.”** You can also fill in highlighted fields on the workflow card and save your changes.
3. Select **Run** to test the workflow, then **Activate** to start background runs. Review the latest results on the card. **Pause** stops the schedule. Closing the browser does not pause it.

A general monitor reads one supported source per app and combines bounded excerpts. It cannot inspect every resource in an account. Google Chat and Meet require eligible Workspace accounts. Background Photos checks list only albums created by Loomy and may require reconnecting Photos. Picker selections are temporary. Each write waits for your approval, including writes in scheduled runs.


---

## Repository Structure

```text
loomy/
├── apps/
│   ├── api/                 # TypeScript API, Rivet Actors, Pi Durable, workflows, schedules, dictation, push
│   └── web/                 # Next.js 16 web app, chat/workflow UI, DCV & replay viewers, Playwright E2E
├── packages/
│   ├── contracts/           # Shared types, 15-app/50-op catalog, workflow DAG schema & validation
│   └── providers/           # Direct Google OAuth (PKCE), Composio v3.1 client, 15 adapters, AgentCore/local browser
├── infra/
│   ├── pilot.yaml           # CloudFormation: EC2, EBS, S3, Cognito, DynamoDB, CloudFront, AgentCore Browser
│   └── deploy.yaml          # CloudFormation: GitHub OIDC deploy role, SSM rollout document
├── deploy/                  # Docker Compose, Caddyfile, env renderer/validator, rollout & smoke scripts
├── docs/                    # Architecture SVG/Excalidraw, coverage matrix, live acceptance ledger, review captures
├── src/                     # Retained prototype tests
├── .env.example             # Environment variable checklist (names and safe defaults only)
├── PLAN.md                  # Phased implementation plan and design decisions
└── tokens.css               # Shared design tokens (Brush / Doodle palettes)
```

---

## Quick Start

### Requirements
- **Node.js `24.x`** (pinned `24.24.0` in CI)
- **pnpm `11.25.0`**
- **Chromium** (system `/usr/bin/chromium` or Playwright's bundled browser)

### 1. Zero-credential local demo (fixture mode)

```sh
pnpm install --frozen-lockfile
pnpm --filter @loomy/providers exec playwright install chromium
pnpm dev:fixture
```

Open [http://localhost:3000](http://localhost:3000), click **Get started**, and pick a test account (`Alice` or `Bob`). No API keys or external services are required.

### 2. Local Compose smoke stack (no credentials)

```sh
bash deploy/smoke-local.sh
docker compose -f deploy/compose.yaml down
```

### 3. Live provider configuration

Copy [.env.example](.env.example) to an untracked `.env` (or store values in AWS Secrets Manager for production). Never commit credentials.

| Mode / Capability | Variables |
| --- | --- |
| **Auth** (`fixture` \| `development` \| `oauth` \| `cognito`) | `LOOMY_AUTH_MODE`, `LOOMY_PUBLIC_ORIGIN`, Cognito or Supabase vars |
| **Chat model** (`fixture` \| `sarvam` \| `bedrock`) | `LOOMY_MODEL_PROVIDER`, `LOOMY_BEDROCK_MODEL` or `SARVAM_API_KEY` |
| **Voice dictation** (independent of chat model) | `SARVAM_DICTATION_API_KEY` |
| **Web search** | `TAVILY_API_KEY` |
| **Direct Google app OAuth** | `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_OAUTH_TOKEN_KEY` (32-byte base64) |
| **Slack / GitHub / Notion / legacy Google** | `LOOMY_TOOL_PROVIDER=composio`, `COMPOSIO_API_KEY` |
| **Browser** (`local` \| `agentcore`) | `LOOMY_BROWSER_PROVIDER`, `AWS_REGION`, `LOOMY_AGENTCORE_BROWSER_IDENTIFIER`, `LOOMY_ARTIFACTS_BUCKET` |
| **Usage quotas** | `LOOMY_WEEKLY_TOKEN_LIMIT` (positive integer, `0`, or `unlimited`; default `4000000`), `LOOMY_DEFAULT_FREE_TOKENS` |
| **Web Push** | `LOOMY_VAPID_PRIVATE_KEY` |

#### Usage & dictation accounting notes
- Rolling 7-day allowances are tracked per account across interactive chat, scheduled runs, and dictation (see **Profile → Settings → Usage**). Per-user overrides in DynamoDB (`weeklyTokenLimit`: positive integer, `0`, or `NULL` for unlimited) sync automatically to the owner's Rivet Actor.
- Completed dictation clips count toward weekly usage using [Sarvam pay-as-you-go rates](https://docs.sarvam.ai/api/getting-started/pricing) (₹0.50/min converted at ₹13.50/M GLM 5.3 Flash input tokens, rounded up once per clip). Failed or degraded clips are not charged.

---

## Testing & Verification

Run the full local suite from the repository root:

```sh
pnpm typecheck                       # TypeScript checks across all workspace packages
pnpm lint                            # ESLint across workspaces
pnpm test                            # Prototype (17), web, providers (26), API unit (103), validate-env (7)
pnpm test:integration                # Rivet Actor integration & SIGKILL restart recovery tests
pnpm build                           # Next.js 16 production build
pnpm test:browser                    # Full Playwright E2E suite (43/43 tests)
python3 -B deploy/prepare-env.test.py
bash deploy/rollout.test.sh
git diff --check
```

Optional live/env-gated checks:
- **Local workflow model** runs with `LOOMY_SMOKE_WORKFLOW_MODEL=ollama pnpm --filter @loomy/api exec vitest run src/runtime.test.ts -t "local workflow model"`. Start Ollama on the local default port with `gemma4:e4b` installed or set `LOOMY_OLLAMA_MODEL` to a tool-capable model. This checks accepted model calls for a catalog-wide workflow and a separate multi-turn draft, then runs the edited draft with fixture accounts. It leaves the production model and schedules unchanged.
- **Native unattended cron:** `LOOMY_TEST_NATIVE_CRON=1 pnpm test:integration` (enabled in CI)
- **Live workflow model** with fixture accounts and a synthetic prompt runs with `LOOMY_SMOKE_WORKFLOW_MODEL=bedrock pnpm --filter @loomy/api exec vitest run src/runtime.test.ts -t "live workflow model"`. Use `sarvam` for the alternative provider. This uses a real model call, verifies a builder invocation, and leaves the workflow inactive.
- **Live AgentCore Browser smoke** (run inside the scoped EC2 `HostRole` container): `LOOMY_AGENTCORE_SMOKE=1 pnpm --filter @loomy/providers exec tsx src/agentcore-live.smoke.ts`
- **Live Sarvam usage recovery:** `LOOMY_USAGE_SMOKE=1 pnpm --filter @loomy/api exec vitest run src/runtime.test.ts -t "live usage"`
- **Production public smoke check:** `SMOKE_AUTH_MODE=cognito-google bash deploy/smoke-production.sh https://d20wvis3736tfa.cloudfront.net`

---

## Deployment & CI/CD

Pushes to `main` automatically run [.github/workflows/ci.yml](.github/workflows/ci.yml):
1. **`test` job:** lint, typecheck, unit tests, `validate-env` tests, production build, integration tests (`LOOMY_TEST_NATIVE_CRON=1`), and all 43 Playwright browser tests.
2. **`stack` job:** `cfn-lint` (`infra/pilot.yaml`, `infra/deploy.yaml`), `prepare-env.test.py`, `rollout.test.sh`, Compose config checks, Caddy validation, and local Compose smoke.
3. **`deploy` job:** assumes the scoped GitHub OIDC role (`deploy.yml`), invokes the SSM rollout document on EC2, renders Secrets Manager keys into `/run/loomy/deploy.env`, tags `:previous` rollback images, runs public smoke checks, and automatically rolls back on failure.
4. **Missed-push recovery:** [.github/workflows/recover-main.yml](.github/workflows/recover-main.yml) checks `main` every 15 minutes and dispatches verification if GitHub missed a push event.

See [deploy/README.md](deploy/README.md) for direct Google OAuth setup, manual bootstrap, backup/restore procedures, and recovery drills.

---

## Install & Enable Notifications (PWA)

1. Open Loomy over HTTPS or `localhost`.
2. Install from your browser menu (or **Share → Add to Home Screen** on iOS 16.4+, then launch from the new icon before signing in).
3. Go to **Profile → Settings → Notifications → Turn on notifications**.

Alerts omit message content and open the relevant bot conversation directly. Private chats are never cached by the service worker, and signing out removes only the current browser's subscription.

To generate a VAPID private key for live environments:

```sh
pnpm --filter @loomy/api exec web-push generate-vapid-keys
```

Store only the private key as `LOOMY_VAPID_PRIVATE_KEY` in Secrets Manager (fixture mode generates a local key automatically).

---

## Documentation

| Document | Purpose |
| --- | --- |
| [PLAN.md](PLAN.md) | Product architecture decisions and implementation phases |
| [deploy/README.md](deploy/README.md) | Production deployment, direct Google OAuth, disk checks, backups & recovery |
| [docs/live-acceptance.md](docs/live-acceptance.md) | Live verification ledger, fixes (`9bb2bf8`, `227b3c7`), and remaining interactive checks |
| [docs/google-service-coverage.md](docs/google-service-coverage.md) | 15-app inventory, Workspace caveats, Photos Picker notes, excluded Google APIs |
| [docs/backend-review-tasks.md](docs/backend-review-tasks.md) | Targeted backend regression checks |
| [docs/runtime-gate.md](docs/runtime-gate.md) | RivetKit & Pi Durable runtime selection evidence |
| [docs/web-search-options.md](docs/web-search-options.md) | Web search evaluation and Tavily integration notes |
| [packages/providers/README.md](packages/providers/README.md) | Browser, AgentCore, and connected-account adapter runbook |

---

## Roadmap

- Complete interactive OAuth consent and live write/read-back acceptance for the remaining 11 Google apps, Slack, and GitHub.
- Verify interactive DCV takeover, spoken microphone dictation, and unattended cron wake inside a signed-in production session.
- Slack and Discord chat channel adapters.
