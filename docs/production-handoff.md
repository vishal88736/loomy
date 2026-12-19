# Loomy production implementation and independent review

## Paste this into the implementation model

> Work through docs/production-handoff.md in order. Read AGENTS.md and PLAN.md first. Implement one unchecked item at a time. Start each item by inspecting the named files and writing a failing acceptance test for the missing behavior. Make the smallest complete change, run the relevant checks below, record evidence and commit each verified piece. Continue automatically. If a dependency is unavailable, record the blocker and continue independent work. Resume from the ledger on the next session. Finish with a review handoff. Leave production changes and external communications for explicit authorization.

## Starting point

At commit `5943eee` the deployed API container used Bedrock Nova Lite and `LOOMY_TOOL_PROVIDER=none`. The connection router returned HTTP 503 with “Connected apps are not configured yet.” The Composio key was absent. Local fixture mode connects a demo inbox. Google sign-in establishes Loomy identity. Each connected service needs its own authorized access.

Direct Bedrock streaming and an isolated Pi turn produced text. Caddy logged four canceled event streams on December 19, 2026 around 13:57 UTC. The signed-in failure still needs reproduction. A canceled request can also result from navigation. Preserve that distinction in the report.

The landing page contains sample pairings. Live connections currently support one Gmail account per owner. Existing schedules store a recurring prompt. The workflow system below is new work.

## Work ledger

Keep this checklist in the branch. For each ID append a short evidence line with the test command, observed result, environment and remaining blocker. Use separate rows per app in C5. Check a box when its stated test passes. A fixture pass counts only for local acceptance. Keep live results in R2. On restart inspect `git status -sb` and `git log -8 --oneline` before resuming.

### A · Establish the baseline

- [x] **A1** Use the Node and pnpm versions pinned in package.json. Run `pnpm install --frozen-lockfile` from the root even if node_modules exists. The previous install stopped partway. Run the local checks below. Record pre-existing failures separately. Pass when you can reproduce a fixture chat through the normal web UI and see the demo inbox.
  - Evidence (local, 2026-12-19): Installed `node@24.24.0` and `pnpm@11.25.0` via `mise`; `pnpm install --frozen-lockfile` exited 0 (`+1030` packages). `pnpm typecheck` PASS; `pnpm lint` PASS; `pnpm build` PASS (Next.js 16.4.5); `pnpm test:prototype` 17/17 PASS; `@loomy/web test` 7/7 PASS; `@loomy/providers test` 5/5 PASS; `pnpm test:integration` 10 passed / 7 env-gated skipped; `playwright test -g "streams and reconnects|fixture inbox"` 2/2 PASS using `/usr/bin/chromium` (`159.0.8154.112`). Pre-existing failure: `@loomy/api test` 31/32 passed — `src/usage.test.ts:50` asserts `weeklyLimit("0")` throws, whereas `5943eee` changed `weeklyLimit` to allow `0` (inactive plan). Blocker: none for local baseline; live checks remain in R2.
- [x] **A2** Compare .env.example, deploy/prepare-env.py, deploy/validate-env.mjs and deploy/compose.production.yaml. Report presence and mode only. The last AWS session expired. Keep development credentials in the local environment and production keys in Secrets Manager. Leave interactive production OAuth to the user. Pass when a mocked deployment renders both missing-key and configured modes and the API receives the intended mode.
  - Evidence (local + AWS metadata, 2026-12-19): Updated `.env.example`, `deploy/prepare-env.py`, `deploy/validate-env.mjs`, and their tests to align Cognito/Google domain, DynamoDB, Bedrock, `LOOMY_WEEKLY_TOKEN_LIMIT`, and `LOOMY_DEFAULT_FREE_TOKENS` checks with `deploy/compose.production.yaml` (`api` receives server-only keys; `web` receives public auth vars only). `node --test deploy/validate-env.test.mjs` 6/6 PASS; `PYTHONDONTWRITEBYTECODE=1 python3 deploy/prepare-env.test.py` 5/5 PASS (missing-key defaults `bedrock`+`none`, configured `sarvam`+`composio`+`tavily`+Google auth, and missing-domain failure); `bash deploy/rollout.test.sh` PASS. AWS STS session active (`997416683339`, `ap-south-1`, currently `root`; recommend scoped IAM role). Secrets Manager `loomy/prod/app` key names present: `LOOMY_VAPID_PRIVATE_KEY`, `RIVET_TOKEN` (`SARVAM_API_KEY`, `COMPOSIO_API_KEY`, `TAVILY_API_KEY` absent). Blocker: no live `COMPOSIO_API_KEY`/`SARVAM_API_KEY`/direct OAuth secrets provisioned; interactive Google OAuth left to user.

### B · Restore chat first

- [x] **B1** Trace one synthetic prompt through apps/web/src/components/chat.tsx, apps/api/src/http.ts, actor.ts, pi.ts, state.ts and apps/web/src/lib/use-run-events.ts. Capture HTTP status, anonymized run ID, queued/running/terminal times, event cursor and text length. Compare the saved history, live stream and rendered bubble for the same run. Exercise fresh and existing bots. Pass when a failing test identifies the first missing transition. If only the live symptom is blocked, record it and proceed with controlled failure cases.
  - Evidence (local trace, 2026-12-19): `vitest run src/chat-reliability.test.ts` traced fresh and existing bots through `http.ts` → `actor.ts` → `state.ts` SSE + history: `fresh-bot` (`postStatus=202`, `sseStatus=200`, `run-1a049dd8`, queued `14:32:15.529Z`, running `14:32:15.544Z`, completed `14:32:15.753Z`, `lastCursor=5`, `textLength=50`, `parity=true`); `existing-bot` (`postStatus=202`, `sseStatus=200`, `run-b4667722`, queued `14:32:15.949Z`, running `14:32:15.965Z`, completed `14:32:16.173Z`, `lastCursor=10`, `textLength=53`, `parity=true`). Failing guards confirmed the missing transitions: (1) `pi.ts` lacks `classifyTurnError`, `ensureVisibleOutput` (empty `done` turns return `"completed"`), and bounded turn timeout; (2) `http.ts` returns `text/event-stream` instead of a JSON snapshot on `GET .../events?format=json`; (3) `use-run-events.ts` lacks heartbeat-only stall recovery and `use-chat-history.ts` `saveRunEvents` concatenates without `mergeEvents`. Live context: Dec 19 ~13:57 UTC Caddy logs showed 4 `context canceled` warnings on two runs (`e9bb8297`, `91ffb94f`), retried ~1.1s later (navigation/reload vs non-terminal stream remains ambiguous until R2 signed-in reproduction).
- [x] **B2** In actor.ts and pi.ts distinguish queue delay, pending question, pending approval, quota, provider timeout, empty output and storage failure. Add bounded timeouts and safe error categories. Preserve cancellation and legitimate tool-only waits. A completed text turn must have visible output. Test that a failed turn releases the next queued turn, wakes after restart and reports a useful status. Keep message bodies, cookies, tokens and raw provider errors out of logs.
  - Evidence (local, 2026-12-19): Added `RunErrorCode` in `packages/contracts/src/index.ts`; added `turnTimeoutMs`, `classifyTurnError`, `ensureVisibleOutput`, bounded turn timeout abort, and empty-output guard in `apps/api/src/pi.ts`; updated `apps/api/src/actor.ts` to emit safe error categories, record `queueDelayMs`/`durationMs` without prompts/tokens/raw error messages, preserve pending question/approval waits, and always release `activeBots`. `pnpm typecheck` PASS; `vitest run src/pi.test.ts src/state.test.ts` 12/12 PASS; `vitest run src/runtime.test.ts` 11 passed / 7 skipped (includes failed turn releasing queued follow-up). Note: pre-existing `src/usage.test.ts:50` remains to be aligned with `5943eee` in R1.
- [x] **B3** In http.ts expose an owner-checked journal snapshot using the same cursor and ownership checks as GET /api/loomy/bots/{bot}/runs/{run}/events. Reuse state.ts readEvents. In use-run-events.ts recover from a stalled stream with bounded snapshot retries. Merge overlapping events by ID in order. Stop timers and requests on unmount or completion. Preserve late artifacts and existing history pagination. Pass when a heartbeat-only stream, dropped socket, duplicate replay and bot switch each yield one reply with exactly one prompt POST.
  - Evidence (local, 2026-12-19): Added `?format=json` / `Accept: application/json` snapshot branch in `apps/api/src/http.ts` reusing `owner.events` (`state.ts:readEvents`) with identical cursor and ownership checks. Extracted `followRunEvents` in `apps/web/src/lib/api.ts` (bounded stall timeout + snapshot retries + timer/body abort on completion/unmount), wired into `apps/web/src/lib/use-run-events.ts`, and fixed `saveRunEvents` in `apps/web/src/lib/use-chat-history.ts` to deduplicate via `mergeEvents`. `pnpm typecheck` PASS; `@loomy/web test` 10/10 PASS (heartbeat-only stall fallback, bounded persistent-stall exit, dropped-socket overlapping replay); `vitest run src/runtime.test.ts` 11 passed / 7 skipped (snapshot JSON + cursor + cross-owner 404 + invalid cursor 400).
- [x] **B4** Extend apps/web/e2e/chat.spec.ts and apps/api/src/runtime.test.ts. Test refresh mid-answer, queued turns behind an approval, cancel, quota exhaustion and a second owner requesting the first owner's events. Pass when errors are visible, cross-owner data stays private and the next eligible turn works. Repeat the original signed-in case in R2.
  - Evidence (local, 2026-12-19): Extended `apps/api/src/runtime.test.ts` and `apps/web/e2e/chat.spec.ts`, and fixed two real bugs caught by the new tests (`weeklyLimit("")` coerced empty strings to `0` in `apps/api/src/usage.ts`, and `dictate` returned the wrong 429 message when `userRecord` was absent in `apps/api/src/http.ts`). `vitest run src/usage.test.ts src/runtime.test.ts` 20 passed / 7 env-gated skipped; `playwright test -g "refresh mid-answer"` 1/1 PASS (reload mid-stream with 1 POST, queued turn behind approval, cancel + recovery, visible 429 quota alert + recovery, cross-owner SSE & JSON snapshot 404). Original signed-in live case remains in R2.

### C · Connect real accounts

- [x] **C1** In packages/contracts/src/index.ts define stable app IDs, capability IDs, display names and connection states. Keep the existing Gmail and fixture identities. In packages/providers/src/connections.ts store connections by verified owner, app and local connection ID. Read legacy Gmail records and preserve pending draft approvals. Test migration twice, two simultaneous apps, two owners, concurrent connect and restart.
  - Evidence (local, 2026-12-19): Created `packages/contracts/src/apps.ts` (re-exported from `index.ts`) defining `AppId` (15 real apps + `fixture-inbox`), `CapabilityId`, `AppDefinition`, `ConnectionState`, `Connection`, `DraftApproval`, `ActionApproval`, and `CatalogEntry`. Upgraded `packages/providers/src/connections.ts` to per-owner multi-app `connections-v2` / `gmail-connections-v2` storage with idempotent legacy migration preserving IDs, drafts, and pending draft approvals, plus `hashPayload` and `requestAction`. `pnpm typecheck` PASS; `@loomy/providers test` 6/6 PASS (twice-run migration, simultaneous apps, two owners, concurrent connect deduplication, restart, preserved legacy approval, unknown app 400).
- [x] **C2** Generalize packages/providers/src/composio.ts. Verify each toolkit, required scopes and operation against current provider documentation. Use a server-owned allowlist. Bind authorization attempts to owner, requested toolkit, expiry and provider account. Check returned identity, status and redirect host. Handle expired links, denial, refresh, revoke and reconnect. Test wrong-owner IDs, mismatched toolkit, duplicate callbacks and revoked access. Keep provider tokens server-side.
  - Evidence (local, 2026-12-19): Generalized `packages/providers/src/composio.ts` into `ComposioClient` (keeping `ComposioGmail` alias) with server-owned `TOOLKIT_ALLOWLIST` for all 15 real apps (`google-photos` restricted to `https://photospicker.googleapis.com`, rejecting retired `photoslibrary.googleapis.com`), HTTPS/host validation for Connect Links, `verifyCallback` binding owner/account/toolkit/expiry, SSRF origin guards on `proxy`, and safe 409/429/503 error mapping. `pnpm typecheck` PASS; `@loomy/providers test` 7/7 PASS (wrong-owner IDs, mismatched toolkit, duplicate callbacks, expired links, disallowed proxy origins, revoked access). Live Composio token/OAuth verification remains blocked in R2 (`COMPOSIO_API_KEY` absent).
- [x] **C3** Extend packages/providers/src/index.ts with a capability catalog and per-app connect/status/disconnect. Preserve existing Gmail routes and bodyless connect. Reject unknown apps and return actionable configuration errors. In apps/web/src/components/connection-panel.tsx replace rows[0] with searchable rows keyed by app/account. Show disabled reasons, pending authorization, retry and disconnect. Refresh after OAuth and on return to the tab. Test two simultaneous accounts, revoked access and missing credentials on mobile and desktop.
  - Evidence (local, 2026-12-19): Added `GET /api/loomy/catalog`, `?app=` filter on `GET /connections`, `{ app }` option on `POST /connections/connect` (bodyless preserved; unknown app 400; unconfigured 503 with actionable `COMPOSIO_API_KEY` message), and `GET /connections/:id` in `packages/providers/src/index.ts`. Exported `@loomy/contracts/apps` subpath for Next.js Turbopack compatibility. Replaced `rows[0]` in `apps/web/src/components/connection-panel.tsx` with searchable per-app/account rows showing disabled reasons, pending links, retry/reconnect, disconnect, and focus/visibility refresh. `pnpm typecheck` PASS; `pnpm lint` PASS; `pnpm build` PASS; `@loomy/providers test` 8/8 PASS; Playwright `fixture inbox` + `multi-app catalog` 2/2 PASS (desktop & 390px mobile).
- [x] **C4** Register narrowly typed tools in apps/api/src/pi.ts and actor.ts from enabled capabilities. Resolve accounts from the signed-in owner. Treat retrieved text as untrusted. Validate arguments, bound output and restrict outbound destinations. Reuse the Gmail approval pattern for writes. Bind approval to the exact destination, payload, owner, run and account. Invalidate edited or revoked requests. Prove denial makes zero writes and duplicate approval makes one.
  - Evidence (local, 2026-12-19): Created `apps/api/src/tools.ts` (`frameUntrusted`, bounded output, `validateDestination`, `bindApprovalDigest`, `resolveOwnerConnection`, `stageBoundWrite`, `installCapabilityTools`), re-exported `hashPayload`/`ComposioClient`/`TOOLKIT_ALLOWLIST` from `@loomy/providers`, and wired `capabilities?: CapabilityBridge` into `apps/api/src/pi.ts` with untrusted-data system instructions. `pnpm typecheck` PASS; `vitest run src/tools.test.ts src/pi.test.ts` 5/5 PASS (untrusted framing, truncation, SSRF/traversal destination rejection, wrong-owner 404, edited payload 409, denied = 0 writes, duplicate approval = 1 write, revoked = stale / 0 writes). Full adapter dispatch into `actor.ts` completes in C5.
- [ ] **C5** Repeat the following table one app at a time. Implement a real adapter, wire it through Apps, chat and workflow execution, then add a success test and a revoked-access test. Record the actual provider operation, scopes, limitations and test result per row. Verify returned artifacts by reading them back where supported. Use a dedicated test account and explicit authorization for external writes.

| App | Minimum end-to-end operation |
| --- | --- |
| Gmail | Read inbox and create an approved unsent draft |
| Google Drive | Search files and return authorized links |
| Google Docs | Read a selected document and create an approved document |
| Google Sheets | Read a range and append an approved row exactly once |
| Google Slides | Read slide titles and create an approved presentation |
| Google Calendar | List upcoming events and create an approved event |
| Google Meet | Create an approved meeting space and verify its join link |
| Google Photos | Let the user select photos with Picker and retrieve the selection |
| Google Tasks | List tasks and create an approved task |
| Google Contacts | Search authorized contacts |
| Google Forms | Read a selected form and summarize responses |
| Google Chat | List spaces and prepare an approved message |
| Slack | Read a permitted thread and prepare an approved channel update |
| GitHub | List repository issues and create an approved issue |
| Notion | Search shared pages and append approved blocks |

- [ ] **C6** Expand coverage across the remaining Google services. Enumerate current Google APIs and available provider toolkits, including YouTube, Classroom, Keep, Maps, Analytics and Search Console. Record each service as verified, restricted, blocked or unavailable with a reason. Apply C5 to every supported service. For gaps use the official API with least-privilege incremental consent and protected refresh-token storage. Verify account eligibility and API restrictions before advertising a capability. Google Photos Library listing covers app-created content. Use Picker for user-selected existing photos. See [Photos access](https://developers.google.com/photos/library/guides/list) and [Picker](https://developers.google.com/photos/picker/guides/get-started).
- [ ] **C7** Align apps/web/src/components/home/features.tsx and README.md with the verified catalog. Keep examples labeled as samples. Pass when each advertised live operation maps to an enabled tool and a tested adapter.

### D · Create and run connected nodes from chat

Build this first example with fixture accounts, then repeat it with authorized accounts.

> Every weekday at 9 AM Asia/Kolkata, get today's Calendar meetings, find related files in Drive, summarize them, and ask me before posting to Slack.

Expected graph, with both reads feeding the summary:

```text
Weekday trigger ─┬─ Calendar events ─┐
                 └─ Drive search ────┴─ Summary → Approval → Slack post
```

Use an explicit Drive query for independent reads. When the query needs meeting titles, connect Calendar to Drive and wait for that output. Ask for a missing channel or search criterion before activation.

- [ ] **D1** Add shared Workflow, Node, Edge, WorkflowVersion and StepRun types in packages/contracts/src/index.ts. Store immutable versions under the bot in apps/api/src/state.ts with backward-compatible defaults. Each edge maps a named output to a typed input. Validate one trigger, unique IDs, reachable nodes, allowed capabilities, ownership, limits, required inputs and acyclic dependencies. Test invalid graphs and the example above.
- [ ] **D2** Add owner-scoped create, list, inspect, update, run, pause and archive actions in actor.ts and routes in http.ts. Use expected-version checks for edits. In pi.ts expose structured tools that translate natural language into a validated draft. Persist the draft and emit a workflow event before claiming creation. Test that a follow-up like “move this to 10 AM” edits the correct graph and that a second owner cannot view or execute it.
- [ ] **D3** Render the saved event inline in chat.tsx. Show named nodes, directed edges, app icons, missing connections and step status. Allow selecting, connecting, disconnecting and editing nodes, saving, running and pausing. Provide a keyboard-accessible ordered view on narrow screens. Test reload, zoom, edits, missing authorization and rejected cycles. Confirm the displayed version matches the executed version.
- [ ] **D4** Execute validated nodes in dependency order through the same C4 tools. Persist each step result before releasing dependents. Bound concurrency, runtime and retries. Use a stable key per occurrence, version and node. For uncertain writes pause for reconciliation. Test join ordering, failed prerequisites, stale approvals, cancellation, provider rate limits and a crash after a write. Denying Slack must end the branch with zero posts.
- [ ] **D5** Extend apps/api/src/schedules.ts and dispatchOccurrence in state.ts to reference a saved workflow version. Preserve text schedules. Deduplicate repeated deliveries and pause future runs on revocation. Test timezone changes, a missed wake, pause/resume, restart and an offline browser. A scheduled run must reopen in the same bot with step results and any pending decision.
- [ ] **D6** Run the example from chat without manually seeding the graph. Change the time, replace Slack with a Notion page, reload, run and inspect the saved result. Verify each upstream output appears in the intended downstream input. Record screenshots with synthetic data and the real test outcome separately.

### R · Verify and hand off

Run from the repository root. Use package-specific tests during each item and the complete suite before review.

```sh
pnpm typecheck
pnpm test
pnpm test:integration
pnpm lint
pnpm build
pnpm test:browser
python3 -B deploy/prepare-env.test.py
git diff --check
```

- [ ] **R1** Run all checks. Record exact failures, skipped tests and reproduction commands. Verify deploy/rollout.sh refreshes changed secrets even when prepare-env.py is unchanged. Test rollback with the previous image and matching private environment. Keep all secret values out of output.
- [ ] **R2** With authorized staging access, verify the actual API runtime mode, signed-in chat, reconnect and each C5/C6 operation. Use separate accounts to test isolation. Run D6 and verify the artifact in the destination. Record deployment SHA, UTC time, provider, evidence and cleanup. If authorization is missing, mark that row blocked. Public health and fixture tests alone cannot establish live acceptance.
- [ ] **R3** Provide branch, base SHA, head SHA, commit list, per-task ledger, reproduction steps, redacted evidence paths, remaining risks and rollback instructions. Keep the branch available for independent review before release.

## Paste this back to the independent reviewer

> Review the implementation against docs/production-handoff.md from the recorded base through HEAD. Inspect the entire diff and reproduce the original Apps 503 and missing chat reply conditions. Rerun the checks and independently exercise one successful graph, one revoked account, one denied write, one cross-owner request and one restart during execution. Verify each claimed live connector against its evidence. Report findings by severity with file and line, reproduction, expected behavior and actual result. Mark each task passed, failed or unverified and identify release blockers.
