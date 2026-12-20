# Loomy

Loomy is an open source Grok Bot / Muse alternative built on [Rivet](https://rivet.dev/) Actors.

## Features

- Create bots with their own instructions, chat history, and schedules.
- Attach, paste or drop up to 10 JPEG, PNG or WebP images per message (5 MB each). Chat keeps private, resized copies for follow-ups.
- Read streaming replies with Markdown, including links, lists, tables, and code.
- Search the public web and get links to sources when Tavily is configured.
- Ask a bot to schedule work in chat. Pause or resume it from the schedule panel.
- New Google accounts can use [direct Google consent](deploy/README.md#direct-google-app-connections). Slack, GitHub, Notion and existing brokered accounts continue through Composio.
- Connect 15 supported app integrations (Gmail, Google Drive, Docs, Sheets, Slides, Calendar, Meet, Photos via Picker and app-created albums, Tasks, Contacts, Forms, Chat, Slack, GitHub, and Notion) when `LOOMY_TOOL_PROVIDER=composio` and `COMPOSIO_API_KEY` are configured on the server, or use demo adapters in fixture mode. All mutating actions require explicit approval in Loomy. Current automated checks cover fixture and mocked REST contracts only (live OAuth/API verification remains pending). See [Google service coverage](docs/google-service-coverage.md) for Workspace requirements, Picker UI status, and excluded APIs (such as Google Keep).
- Watch a browser session, take control, and view screenshots or replays.
- Reopen chat to see updates from runs that kept going in the background.
- Install Loomy as a web app and turn on private notifications per device.

## Data flow

The pilot follows [deploy/compose.production.yaml](deploy/compose.production.yaml), [infra/pilot.yaml](infra/pilot.yaml), and [apps/api/src/server.ts](apps/api/src/server.ts).

```mermaid
flowchart LR
  User["Browser / PWA"] -->|HTTPS| CF["CloudFront"]
  subgraph EC2["EC2 host (EBS /srv/loomy/state)"]
    Caddy["Caddy"] --> Web["Web (Next.js)"]
    Caddy --> API["API (:3001)"]
    API --> Rivet["Rivet engine (:6420)"]
    Rivet --> Actor["Owner actor and scheduled runs"]
    Actor --> State["Actor SQLite on EBS"]
  end
  CF -->|"HTTP :80"| Caddy
  Web --> Cognito["Cognito / Google sign-in"]
  API --> Cognito
  API --> DDB["DynamoDB (users)"]
  Actor --> Bedrock["Amazon Bedrock (chat)"]
  API -.->|"optional"| Sarvam["Sarvam (dictation)"]
  Actor -.->|"optional"| Tavily["Tavily (search)"]
  API -.->|"consent pending"| Google["Direct Google OAuth"]
  API -.->|"brokered accounts"| Composio["Composio (Slack, GitHub, Notion, legacy)"]
  API --> Browser["AgentCore Browser"]
  Rivet --> S3R["S3 (rivet/*)"]
  API --> S3A["S3 (loomy/artifacts/*)"]
  Browser --> S3Rec["S3 (loomy/recordings/*)"]
  EC2 --> Ops["Secrets Manager, SSM, CloudWatch Logs"]
```

CloudFront terminates HTTPS and forwards requests to Caddy over HTTP on port 80. Cognito handles sign-in and DynamoDB stores user records. The API streams run events back to the browser. Rivet manages durable actor state and wakes scheduled work. Bedrock handles chat. Setting `SARVAM_DICTATION_API_KEY` enables voice input independently of the chat model, and `TAVILY_API_KEY` enables web search.

Signing in with Google does not grant access to Google apps. New connections need [direct OAuth setup](deploy/README.md#direct-google-app-connections) and separate consent. Live verification still requires registering the callback and connecting a test account. Composio continues to serve Slack, GitHub, Notion and existing brokered accounts.

The earlier Supabase and Sarvam chat design is archived as an [SVG](docs/chat-data-flow.svg) and an [editable Excalidraw file](docs/chat-data-flow.excalidraw).

## Run locally

Use Node.js 24 and pnpm 11.25.0.

```sh
pnpm install --frozen-lockfile
pnpm --filter @loomy/providers exec playwright install chromium
pnpm dev:fixture
```

- Open [localhost:3000](http://localhost:3000) and select **Get started**, then pick a test account. This mode uses demo data and needs no API keys.
- For live development sign-in, export the Supabase settings from [.env.example](.env.example), use a pre-created email/password account, and run `pnpm dev`.
- To use the live model, set `LOOMY_MODEL_PROVIDER=sarvam` and export `SARVAM_API_KEY`. See the [runtime notes](docs/runtime-gate.md) and [provider setup](packages/providers/README.md).
- Set `LOOMY_WEEKLY_TOKEN_LIMIT` on the API to a positive integer (default 4,000,000) or `unlimited`. Each account has its own rolling seven-day allowance. Profile → Settings → Usage shows rounded percentages of the weekly allowance. Provider-reported input (including cached context) and output stay server-side. Tracking starts with new calls. Calls already underway can exceed the allowance, and interrupted calls without a usage report cannot be counted.
- The composer mic records up to 30 seconds. Stop inserts editable text. Cancel before stopping to discard audio locally. In live mode the API forwards the clip to [Sarvam Dictate](https://docs.sarvam.ai/api-reference/dictate/clip) using the server-side dictation key. Loomy does not persist audio or start a chat turn. Fixture mode returns a fixed transcript.
- Finished dictation counts toward the active bot’s weekly usage even if the draft is never sent. Convert provider-reported seconds to input equivalents using [Sarvam pay-as-you-go rates](https://docs.sarvam.ai/api/getting-started/pricing) of ₹0.50/minute and ₹13.50/million GLM 5.3 Flash input tokens, rounded up once per clip. Failed and degraded clips are free. Review these rates when pricing changes.
- To check usage against Sarvam, export `SARVAM_API_KEY` and run `LOOMY_USAGE_SMOKE=1 pnpm --filter @loomy/api exec vitest run src/runtime.test.ts -t "live usage"`. This uses temporary fixture accounts and makes a paid model call. It injects a failed receipt and recovery read to verify that the reply arrives and accounting recovers without a second model call.
- Export the server-side `TAVILY_API_KEY` to enable [public web search](docs/web-search-options.md) for bots.

## Install and enable notifications

Open Loomy over HTTPS or on localhost. Install it from the browser menu, or use **Share → Add to Home Screen** on iPhone or iPad (iOS 16.4 or later). On iOS, launch Loomy from the new icon before signing in. Choose **Profile → Settings → Notifications → Turn on notifications** and allow the prompt. Signing out removes this browser’s subscription. Other devices keep their own subscriptions.

Alerts open the bot conversation and omit chat content. Loomy sends them for questions, approvals, scheduled results, replies and failed or interrupted tasks. A focused chat can suppress the alert during a short delay. When offline, reopening a conversation shows a reconnect page. Private conversations are never cached by the service worker.

Fixture mode creates a local signing key under the Rivet storage directory. For other environments, set the API-only `LOOMY_VAPID_PRIVATE_KEY` as described in the [deployment guide](deploy/README.md). Without it, chat and installation still work.

To check end-to-end delivery locally, use `pnpm dev:fixture`, enable notifications, send `/approve Review this draft` and immediately switch away from the chat. Expect a generic approval alert. Open it to review the pending request, then turn notifications off. Keep the browser running when testing Chrome on macOS.

## Tech stack

- **Web** · Next.js, React, TypeScript, Tailwind CSS, and Streamdown
- **Agent** · Rivet Actors, Pi Durable, Amazon Bedrock Nova Lite (or Sarvam GLM 5.3 Flash)
- **Sign-in and tools** · AWS Cognito / DynamoDB (or local fixture / Supabase Auth), Playwright, AWS AgentCore Browser, direct Google OAuth and Composio adapters
- **Deployment** · Docker Compose, Caddy, CloudFront HTTPS, and AWS

## What’s upcoming

- Deployed checks for OAuth, browser recordings, and recovery after a host restart.
- Slack and Discord channels.

[Implementation plan](PLAN.md) · [Deployment guide](deploy/README.md)
