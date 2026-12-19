# Loomy connected workflows repair plan

**Release blocked.** Use the [continuation prompt](connected-workflows-prompt.md) with this checklist. The earlier review and repair entries below are historical.

## Current checklist

- [ ] **F11 / R2 · Staging access.** Obtain explicit approval for the target and candidate SHA. Use a scoped IAM role, dedicated accounts, and required provider keys in Secrets Manager. Verify deployed SHA, runtime mode (`LOOMY_TOOL_PROVIDER=composio`, `LOOMY_MODEL_PROVIDER`), and rollback readiness.
- [ ] **F04 / B1 · Signed-in chat.** Capture HTTP status, anonymized run ID, queued/running/terminal times, event cursor, text length, and history/stream/UI parity for fresh and existing bots, reconnect mid-response, unrelated connector outage, and two-owner isolation. Leave interactive production sign-in to the user.
- [ ] **F06 / F09 · Live connections.** Verify OAuth expiry, revocation, reconnect, isolation, and all 15 C5 integrations with dedicated accounts (Workspace for Meet and Chat; Picker selection/cancel/expiry for Photos), including write denial and read-back where supported.
- [ ] **D6 · Destination verification.** With permission for external writes, repeat the weekday brief on desktop and mobile. Compare the actual Notion page content with the approved payload, verify one append, confirm denial causes zero writes, and record cleanup. A fixture receipt cannot establish delivery.
- [ ] **F11 · Final decision.** Record redacted evidence, UTC time, branch, base, HEAD, commit list, exact commands, skipped tests, remaining risks, and rollback readiness. Keep paid Sarvam and usage checks separately gated.

## F11 / R2 live operation checklist (names only; no external actions executed)

| Area / Operation | Required account / prerequisite | Required live evidence | Status / Blocker |
| --- | --- | --- | --- |
| Staging deploy & mode | Explicit deploy approval, scoped IAM role, candidate SHA, `RIVET_TOKEN`, `COMPOSIO_API_KEY` | Deployed SHA, `/api/health`, API runtime mode (`LOOMY_TOOL_PROVIDER=composio`), previous image + env snapshot rollback check | BLOCKED (no deploy auth, scoped role, or `COMPOSIO_API_KEY`) |
| B1 signed-in chat & reconnect | Interactive Google sign-in + second test user | Trace (status, anon run ID, times, cursor, length, history/stream/bubble parity) on fresh/existing bot, reconnect mid-stream, outage isolation, 2-owner 404 | BLOCKED (interactive OAuth + staging access) |
| OAuth expiry, revoke, isolation | `COMPOSIO_API_KEY` + two test accounts | Expired pending attempt fails closed, connected account survives deadline, revoke pauses dependent schedules, bob gets 404 | BLOCKED (missing `COMPOSIO_API_KEY` + test accounts) |
| Gmail (`gmail.read`, `gmail.draft.create`) | Dedicated Gmail account | Inbox read, denied draft = 0 writes, approved unsent draft read-back, revoked = 409 | BLOCKED (missing `COMPOSIO_API_KEY` + account) |
| Google Drive (`drive.search`) | Dedicated Drive account | Search returns authorized links, revoked = 409 | BLOCKED (missing `COMPOSIO_API_KEY` + account) |
| Google Docs (`docs.read`, `docs.create`) | Dedicated Docs account | Read doc text, denied = 0, approved create read-back, revoked = 409 | BLOCKED (missing `COMPOSIO_API_KEY` + account) |
| Google Sheets (`sheets.read`, `sheets.append`) | Dedicated Sheet ID + range | Read range, denied = 0, approved append once + read-back, revoked = 409 | BLOCKED (missing `COMPOSIO_API_KEY` + account) |
| Google Slides (`slides.read`, `slides.create`) | Dedicated Slides account | Read titles, denied = 0, approved create read-back, revoked = 409 | BLOCKED (missing `COMPOSIO_API_KEY` + account) |
| Google Calendar (`calendar.list`, `calendar.create`) | Dedicated Calendar account | IST/DST list window, denied = 0, approved create + read-back, revoked = 409 | BLOCKED (missing `COMPOSIO_API_KEY` + account) |
| Google Meet (`meet.create`) | Google Workspace account + sensitive scope | Denied = 0, approved space create + `GET /v2/{name}` join-link read-back, revoked = 409 | BLOCKED (Workspace + `COMPOSIO_API_KEY` + verification) |
| Google Photos (`photos.pick`, `photos.get_selection`) | Dedicated Photos account | Valid `photospicker`/`photos.google.com` link, pending fails closed, live poll ready returns items, cancel/expiry/revoke block items | BLOCKED (missing `COMPOSIO_API_KEY` + account) |
| Google Tasks (`tasks.list`, `tasks.create`) | Dedicated Tasks account | List tasks, denied = 0, approved task read-back, revoked = 409 | BLOCKED (missing `COMPOSIO_API_KEY` + account) |
| Google Contacts (`contacts.search`) | Dedicated Contacts account | Search returns authorized contact, revoked = 409 | BLOCKED (missing `COMPOSIO_API_KEY` + account) |
| Google Forms (`forms.read`, `forms.summarize`) | Dedicated Form with responses | Read metadata, summarize actual answer text, revoked = 409 | BLOCKED (missing `COMPOSIO_API_KEY` + account) |
| Google Chat (`chat.spaces.list`, `chat.message.create`) | Google Workspace + Chat API membership | List spaces, denied = 0, approved message read-back, revoked = 409 | BLOCKED (Workspace + `COMPOSIO_API_KEY` + membership) |
| Slack (`slack.thread.read`, `slack.message.post`) | Dedicated Slack workspace + channel | Read thread, denied = 0, approved post + read-back, revoked = 409 | BLOCKED (missing `COMPOSIO_API_KEY` + workspace) |
| GitHub (`github.issues.list`, `github.issue.create`) | Dedicated test repo | List issues, denied = 0, approved issue read-back, revoked = 409 | BLOCKED (missing `COMPOSIO_API_KEY` + repo) |
| Notion (`notion.pages.search`, `notion.blocks.append`) | Dedicated shared Notion page | Search page, denied = 0, approved append + read-back, revoked = 409 | BLOCKED (missing `COMPOSIO_API_KEY` + page) |
| C6 remaining Google APIs | See [google-service-coverage.md](google-service-coverage.md) | YouTube/Maps/GA4/Search Console remain blocked, Classroom restricted, Keep unavailable (not advertised live) | BLOCKED / RESTRICTED / UNAVAILABLE |
| D6 live weekday brief -> Notion | Calendar + Drive + Notion + write auth | Chat create, edit time + Notion destination on desktop & mobile, approve once, read back actual Notion page text, deny = 0, cleanup | BLOCKED (missing `COMPOSIO_API_KEY`, accounts, write auth) |
| Paid Sarvam & usage smoke | Explicit spend approval + `SARVAM_API_KEY` | Run `LOOMY_SMOKE_SARVAM=1` (4 tests) and `LOOMY_USAGE_SMOKE=1` (1 test) | BLOCKED (no paid-test auth or `SARVAM_API_KEY`) |

**Config audit (`.env.example` vs `deploy/`, names only):** `deploy/compose.production.yaml`, `deploy/prepare-env.py`, and `deploy/validate-env.mjs` align with `.env.example` (`LOOMY_API_ORIGIN` is inherited from `deploy/compose.yaml`). `prepare-env.py` derives `LOOMY_TOOL_PROVIDER=composio` from `COMPOSIO_API_KEY` and `LOOMY_MODEL_PROVIDER=sarvam` from `SARVAM_API_KEY`; `validate-env.mjs` permits `LOOMY_TOOL_PROVIDER=none` in `cognito`/`oauth` modes, so staging checks must verify runtime mode explicitly. Direct OAuth vars commented in `.env.example` (`GOOGLE_OAUTH_*`, `SLACK_*`, `GITHUB_OAUTH_*`, `NOTION_*`) are unused by `prepare-env.py`/`compose.production.yaml` because Composio brokers all 15 integrations.

## Local F08 follow-up after 3abd11f

- [x] **Pinned runs and authorization** (`3c61981`, `b91236f`). Runtime F08 checks an unsigned request (401), another owner (404), no queued runs from either request, successful historical execution with permission and a failed run with no approval after Calendar revocation.
- [x] **Persisted synthetic Notion content** (`b91236f`). Runtime F01 previously found no stored blocks after a successful approval. The fixture now saves page ID and text with the account’s approval decision. A separate connection service reads the account back from disk. Denial leaves zero blocks, concurrent approvals leave exactly one matching the gate input, and another owner receives 404. This checks local storage independently of the workflow journal. Live Notion read-back remains open.
- [x] **Keyboard, mobile and version badges** (`30d02a8`). F08 uses Enter, keyboard selection and typing, and Space to edit and save the Drive query. D3/D6 runs the chat flow on desktop and at 390×844 after account setup, including the time and destination edits, reload, approval and v3 receipt. Both views show completed badges for v3 and suppress them when a deliberately mismatched v2 run is replayed in history.

**Verified 2026-12-19 19:21 UTC on the code in `30d02a8`** with Node 24.24.0 and pnpm 11.25.0. Workspace typecheck, lint, build and unit/env tests passed (17 prototype, 16 web, 19 providers, 70 API, 6 env). Rollout and prepare-env tests passed. Default integration passed 19 with 7 skipped. Extended cron and long-run integration passed 21 with the five live skips named below. Playwright passed 42/42 in 3.6 minutes. The synthetic mobile completion screenshot in `apps/web/test-results/workflow-review/workflow-mobile-completed.png` shows all six v3 steps done. Routine screenshots are temporary. No live acceptance or deployment was performed.

## Earlier local verification after 40a606e

- [x] **F08 · Historical saves and run results** (`1235ff1`, `d2ede37`). `Save` now sends `expectedVersion: snap.version.version`; `Pause`/`Resume` keeps the displayed draft and base version together, refreshes `missingConnections`/`missingInputs` when the version matches, clears stale notices, and notes the target version when acting on a historical card. Playwright `F08:` verified two workflows, disabled `Run` while dirty, stale save rejection, pinned v1 run refusing approval after v2 exists, waiting for card #3 before historical checks, historical save rejection before and after `Pause` (`expectedVersion: 1`, `409`), `Resume`, and `Pause` retaining v2's graph.
- [x] **D6 · Synthetic receipt check** (`1235ff1`, `d2ede37`). `GET .../workflows/:id?version=3` reads Loomy's `WorkflowSnapshot.latestRun.steps` and confirms `approval.input` and `output.input` match (`demo-page-9`, meeting title, `"meeting notes"`), `output.attempt === 1`, and `output.output` equals `{ pageId: "demo-page-9", appended: 1, demo: true }`. **What this proves:** Loomy persists approved inputs and invokes the fixture adapter once. At that revision the fixture returned a hardcoded receipt. See `b91236f` for subsequent local account persistence. Live delivery remains open in F11 / R2.
- [x] **Checks by revision (`node@24.24.0`, `pnpm@11.25.0`, UTC 2026-12-19T19:13Z).**
  - `54c26ee` (backend/contracts/providers baseline at that review): `pnpm install --frozen-lockfile` PASS; `pnpm typecheck` PASS; `pnpm lint` PASS; `pnpm test` PASS (`17/17` prototype, `16/16` web, `19/19` providers, `70/70` api, `6/6` env); `pnpm build` PASS; default `pnpm test:integration` PASS (`19 passed, 7 skipped`); extended `LOOMY_TEST_NATIVE_CRON=1 LOOMY_TEST_LONG_RUN=1 pnpm test:integration` PASS (`21 passed, 5 skipped`).
  - `d2ede37` (code revision at that review with web-only changes since `54c26ee`, plus `40a606e`/`2c80b3d` docs): `pnpm install --frozen-lockfile` PASS; `@loomy/web` `typecheck` PASS, `lint` PASS, `test` PASS (`16/16`); `pnpm build` PASS (`Next.js 16.4.5`); `bash deploy/rollout.test.sh` PASS; `python3 -B deploy/prepare-env.test.py` PASS (`5/5`); `node --test deploy/validate-env.test.mjs` PASS (`6/6`); `pnpm test:browser` PASS (`41/41`, `3.4m`).
  - **Skipped tests (exact names):** Default integration skips 7: `native cron dispatches unattended and deduplicates in the run journal` (`LOOMY_TEST_NATIVE_CRON=1`), `a multi-minute run completes without an SSE subscriber` (`LOOMY_TEST_LONG_RUN=1`), plus the 5 live checks still skipped in extended integration: `live Pi runtime streams a tiered schedule tool turn`, `live reply refers to the selected earlier message`, `Flash reads an image after reopening the conversation`, `live question resumes a parked Pi tool` (`LOOMY_SMOKE_SARVAM=1`), and `live usage is isolated and blocks another bot at the limit` (`LOOMY_USAGE_SMOKE=1`).

## Earlier repair evidence through 40a606e

All locally achievable repairs and review findings landed across `a57839b..8aea645`. On `54c26ee`, frozen install, typecheck, lint, unit tests (prototype `17/17`, web `16/16`, providers `19/19`, api `70/70`, env validator `6/6`), production build, default integration (`19 passed, 7 skipped`), extended cron + long-run integration (`21 passed, 5 skipped`), and deploy/env checks passed. Only `apps/web` changed after `54c26ee`: `6142097` re-passed web typecheck, lint, unit (`16/16`), and production build; `8aea645` passed Playwright `40/40` (`3.0m`). Five live smoke tests remain skipped. F11 / R2 live acceptance remains **blocked**.

### 1. F09 · Photos regressions

- [x] Preserve the local edits in `packages/providers/src/adapters.test.ts` and `packages/providers/src/providers.test.ts` and unify the Photos Picker lifecycle (`a57839b`).
  > 2026-12-19T18:22Z · mock + fixture · `tsx --test --test-name-pattern 'Google Photos|PhotoPickerService' packages/providers/src/adapters.test.ts packages/providers/src/providers.test.ts` · Before: `picked.status` was `undefined` (bypassed `PhotoPickerService`), `https://example.com/fake-google-picker` was accepted, and revoked/expired cached `ready` sessions could still return items. After: `ConnectionService.photos` is the single owner/connection-scoped session instance used by HTTP router, `executeCapability`, chat tools, and workflows; upstream IDs stay private (UUID `sessionId`); `validatePhotoPickerUri` allows only HTTPS `https://photospicker.google.com` and `https://photos.google.com`; pending, cancelled, expired, and revoked sessions (including cached `ready` items) fail closed (`409` / `404`). · `a57839b` (`packages/contracts/src/apps.ts`, `packages/providers/src/photos.ts`, `packages/providers/src/connections.ts`, `packages/providers/src/adapters.ts`, `packages/providers/src/index.ts`) · Live Picker API blocked in F11.

### 2. F09 · Finish polling and selection return

- [x] Bound each poll, honor provider polling guidance and expiry, retry transient failures against the existing session, stop on cancel/expiry/completion/unmount, release settled locks, share types/URL validation, and test tools, workflows, and browser (`e8f28dc`, `54c26ee`, `6142097`, `8aea645`).
  > 2026-12-19T18:55Z · mock + unit + browser · `pnpm test` (`@loomy/providers 19/19`, `@loomy/web 16/16`, `@loomy/api 70/70`), `pnpm test:browser` (`40/40`, `3.0m`) · Before: `PhotoPickerService.withLock` compared against `next` instead of the stored `next.catch(...)` promise (leaking every lock), ignored `pollingConfig`, held the per-owner `ConnectionService` lock across polls, and had no poll timeout; `PhotosPickerPanel` duplicated types/URL checks, lacked per-poll timeouts and retries, re-polled immediately on `focus` + `pollingConfig` updates, surfaced `maxAttempts` as expired, and let poll responses extend `expiresAt`. After: `withTimeout`, `abortableSleep`, `pollPhotoPickerSession`, and shared `@loomy/contracts/apps` types/URL validation fix every defect; lock released on success and failure; `tools.test.ts` and `workflows-apps.test.ts` (`photos.pick -> photos.get_selection` via `sessionId` port) assert returned items; Playwright #26 and #27 verify handoff, delayed automatic completion after 503 + hung 10s abort, expiry, cancel, and dialog unmount. · `e8f28dc`, `54c26ee`, `6142097`, `8aea645` · Live Picker API blocked in F11.

### 3. F01 and F02 · Close the remaining approval coverage gaps

- [x] Exercise a genuine chat edit during a pending workflow approval preserving unrelated message order, test payload-only and destination edits during final provider persistence, verify stale rejection on both routes + concurrent double approval, and recheck restart/expiry/denial/lost-response (`f42bea4`, `f63c2bd`, `54c26ee`).
  > 2026-12-19T18:40Z · mock + local Rivet + SIGKILL child · `pnpm test:integration` (`19 passed, 7 skipped`) and `LOOMY_TEST_NATIVE_CRON=1 LOOMY_TEST_LONG_RUN=1 pnpm test:integration` (`21 passed, 5 skipped`) · Before: chat edits queued behind waiting workflow runs instead of superseding pending consent, and `runtime.test.ts` used `PATCH`. After: `actor.ts:createRun` shares `applyWorkflowUpdate` (with `activeBots`/cancel guards, provider-side `markApprovalStale` sync, and latest-waiting-workflow matching across engines) to supersede pending consent while preserving FIFO order for queued follow-ups; `runtime.test.ts` asserts stale event, error message, both-route `404`, ordered follow-ups, and concurrent double-approve (`1x200`, `1x404`); `workflows.test.ts` covers payload-only and destination edits during final provider persistence (`0` old writes; fresh v2/v3 execute once); `workflow-restart.test.ts` (`2/2`) verifies SIGKILL reconciliation, `/history` parity, safe resume, and preserved consent. · `f42bea4`, `f63c2bd`, `54c26ee` · Live provider writes blocked in F11.

### 4. F06 and F07 · Check boundary conditions

- [x] Recheck expiry after async status lookup in `ComposioClient.verifyCallback` and fix `dayWindowInTimezone` across DST and fractional seconds (`14af471`, `f63c2bd`).
  > 2026-12-19T18:26Z · mock + unit · `@loomy/providers` `composio.test.ts` (`5/5`), `@loomy/api` `workflows.test.ts` (`16/16`) · Before: `verifyCallback` returned `"connected"` if fake time crossed `attempt.expiresAt` during `await this.status(...)`; `dayWindowInTimezone` returned `2026-03-08T04:00:00.789Z` on spring DST in `America/New_York` (wrong offset and leaked ms). After: `verifyCallback` rechecks `attempt.expiresAt` after `this.status(...)` returning `"revoked"` while connected accounts remain usable and separate polling checks pass; `dayWindowInTimezone` resolves both local midnight boundaries independently with whole-second offsets (spring `23h`, autumn `25h`, fractional ms, and `Asia/Kolkata`). · `14af471`, `f63c2bd` · Live OAuth callback blocked in F11.

### 5. F10 · Finish cleanup and verification

- [x] Consolidate shared draft types/limits, resolve parallel Standards & Spec code-review findings from `24584e1`, and run full verification (`77cd9d1`, `f63c2bd`, `54c26ee`, `6142097`, `8aea645`).
  > 2026-12-19T18:55Z · local + Rivet + Chromium · Two fresh-context parallel review sub-agents (Standards + Spec) ran on `24584e1..f63c2bd`; findings resolved in `54c26ee` (`abortableSleep`, `withTimeout`, `applyWorkflowUpdate`, `markApprovalStale`, `onWake` terminal reconciliation, `stageBoundWrite` version recheck, `workflow-restart.test.ts` excluded from unit `test` script, `import.meta.url` child path, removed `DEBUG_F02` logs, doc comments, hoisted `POSITION_KEYS`, preserved edge error messages, payload-only chat edit parsing). Verification on `54c26ee` (`node@24.24.0`, `pnpm@11.25.0`): `pnpm install --frozen-lockfile` PASS; `pnpm typecheck` PASS; `pnpm lint` PASS; `pnpm test` PASS (`17/17`, `16/16`, `19/19`, `70/70`, `6/6`); `pnpm build` PASS; `pnpm test:integration` PASS (`19 passed, 7 skipped`); extended `LOOMY_TEST_NATIVE_CRON=1 LOOMY_TEST_LONG_RUN=1 pnpm test:integration` PASS (`21 passed, 5 skipped`: cron `32.2s`, long-run `128.0s`, push retry `14.2s`, restarts `19.8s`/`20.2s`); `bash deploy/rollout.test.sh` PASS; `python3 -B deploy/prepare-env.test.py` `5/5` PASS; `node --test deploy/validate-env.test.mjs` `6/6` PASS; `git diff --check 66af2ed` PASS. Web-only follow-ups: `6142097` (clamped expiry monotonicity) passed `@loomy/web` typecheck/lint/test (`16/16`) + `pnpm build`; `8aea645` (Playwright `sessions/**` glob) passed `pnpm test:browser` `40/40` (`3.0m`). Remaining non-blocking notes: free-form LLM payload edits on live engines rely on model tools; `ApprovalDecisionStatus` reuses `"stale"` for deadline-expired approvals while runs/steps record `"failed"`. · `54c26ee`, `6142097`, `8aea645` · Live checks remain in F11.

### 6. F11 · Complete the authorized handoff

- [ ] Record the local results and any remaining blockers by operation. Live acceptance requires explicit deployment authorization, scoped staging access, interactive sign-in and dedicated provider accounts. Follow R2 in [the production handoff](production-handoff.md) for signed-in chat, reconnect, ownership, all 15 apps and destination read-back. Keep F11 open until that evidence exists.

## Independent verification at 24584e1

The build, unit suites, full Playwright run (38/38) and extended integration run (18 passed, 5 live skips) passed on this revision. The three cases below failed outside those suites. The first used a real local Rivet process and a fixture adapter. The other two used mock providers. No external writes were made.

### F02 · Restart after the provider returns

- [x] Add a process-level regression and prove recovery releases the bot queue.

At [approval dispatch](../apps/api/src/workflows.ts#L946), the workflow becomes running and the write becomes uncertain while the chat run remains waiting. [Actor wake](../apps/api/src/actor.ts#L73) skips that host status. After restart the gate still said waiting for approval and the next prompt stayed queued.

Use a child process with private fixture storage, an isolated engine port and a durable call counter. Stop only that child at a deterministic checkpoint after the fixture accepts the write. Restart twice against the same store. Inspect the persisted event journal and history. Require one total write, an interrupted host and workflow, an explicit reconciliation message, no actionable stale approval and a completed follow-up prompt. Reject repeated decisions without another call. Separately restart before consent and during a safe read. Preserve genuine pending decisions and resume safe work without replaying completed steps.

### F01 · Invalidate pending consent after a relevant edit

- [x] Reject superseded approvals through chat and workflow decision endpoints.

Saving v2 with a new Slack channel left the v1 approval usable. Approving it made one mock call to the old channel. Inspect [version updates](../apps/api/src/workflows.ts#L129), [decision handling](../apps/api/src/workflows.ts#L873) and [provider approval storage](../packages/providers/src/connections.ts#L417).

Test editor and chat edits to destination and payload, including an edit committed while approval is awaiting account refresh. Invalidate affected pending decisions durably and recheck before dispatch. Preserve immutable history. The old decision must produce zero calls, a visible stale outcome and no stuck queue. Reload and retry the old card. Then approve a freshly resolved v2 preview twice concurrently and verify one call to B with the exact approved payload.

### F02 · Enforce the deadline at dispatch

- [x] Prove no provider call starts after expiry, including after recovery.

The review used a 70 ms budget and delayed status checks by 100 ms. One mock write executed and the run completed in 203 ms. [The initial check](../apps/api/src/workflows.ts#L924) precedes asynchronous account validation. [Recovery](../apps/api/src/workflows.ts#L811) gives resumed work a fresh budget.

Use fake time or a controlled clock. Cover expiry before approval, during account refresh, during final provider validation or persistence, and across runner restart. Recheck the original deadline immediately before invoking the adapter. Verify zero writes, a visible failure and consistent terminal state for pre-dispatch expiry. Verify one call for a timely success. If a dispatched write loses its response, retain uncertainty and require reconciliation. Leave denial available without any write.

### Remaining local follow-ups

- [x] F04. Hold a same-owner status refresh open and prove ordinary chat can read cached capability metadata independently. Preserve serialized mutations and live authorization checks.
- [x] F05 and F06. Test denial after two minutes of healthy waiting using fake time. Exercise ConnectionService and ComposioClient together for callback identity, expiry during polling and replay.
- [x] F08. Test a type-compatible cycle and an incompatible edge separately. Require distinct errors instead of accepting either with one regex.
- [x] F09. Complete the web Photos Picker handoff, polling, cancellation, expiry and selection return. Test all 15 app workflows against mock providers, including revoked access and write decisions where applicable. Keep live results separate.
- [x] F10. Share workflow input schemas through contracts, separate planner and executor responsibilities, and rerun the full verification section on the final revision.

## How to use this ledger

Read [AGENTS.md](../AGENTS.md), [PLAN.md](../PLAN.md) and the [original acceptance criteria](production-handoff.md). Keep the original evidence as history. Its checked boxes describe the implementation handoff. Use the independent review below to decide what remains open.

| Review status at 66af2ed | Original tasks |
| --- | --- |
| Passed locally, preserve with regression tests | A1, A2, B4, C1, C3, D2, R3 |
| Failed acceptance | B2, B3, C2, C4, C5, C7, D1, D3, D4, D5, R1 |
| Unverified or incomplete evidence | B1, C6, D6, R2 |

Work in order, continuing independent items when blocked. For each code change, first add a failing regression test and confirm the failure matches the reported behavior. If already fixed, record the passing regression and the commit responsible. Implement the smallest complete correction and run the focused checks. Commit each verified piece separately. Tick a box only when every criterion in that item passes. Record partial progress and blockers below it, including the next runnable step. Keep local and live results separate.

Use this evidence format for each item.

> Date (UTC) · fixture, mock, local Rivet, browser or live · test name and command · observed failure before · observed result after · redacted evidence path · remaining blockers

## Protect writes and recover runs

### F01 · Require consent for every mutation · C4, D1, D4

- [x] Enforce approval policy in graph validation and immediately before provider dispatch.
  > 2026-12-19T15:36Z · mock + local Rivet · `vitest run src/workflows.test.ts -t F01` & `src/runtime.test.ts` · Before: `validateWorkflowGraph` returned `true` for direct `trigger -> slack.message.post` with no approval gate. After: catalog-driven `requiresApproval` validation rejects ungated writes and blanket gates (1 gate = max 1 write), `executeWorkflowRun` revalidates persisted versions and blocks mutating actions outside bound `stageBoundWrite`/`respondApproval`, approvals bind owner/bot/run/occurrence/version/node/connectionId/destination/payloadHash and show app/account/destination/payload preview, reconnect invalidates stale approval (0 calls), simultaneous approvals + replay make 1 call, two writes pause separately at each gate, HTTP rejects ungated POST with 400. · `packages/contracts/src/workflow.ts`, `packages/providers/src/connections.ts`, `apps/api/src/tools.ts`, `apps/api/src/workflows.ts`, `apps/api/src/actor.ts` · Live external verification blocked in F11.

**Reproduce.** With a local fixture Slack account, submit a trigger connected directly to a configured Slack post. The reviewed executor called the adapter once and stored zero approvals. A normal gated denial made zero calls.

**Change.** Start in [workflow validation](../packages/contracts/src/workflow.ts), [executor](../apps/api/src/workflows.ts), [chat tools](../apps/api/src/tools.ts) and [connection approvals](../packages/providers/src/connections.ts). Derive write policy from the capability catalog. Reject invalid graphs before saving or running. Revalidate persisted versions at dispatch. Route workflow writes through the same durable approval checks as chat. Show the exact destination, account and resolved payload before consent. Bind the decision to owner, bot, run, occurrence, graph version, node, capability, connection identity, destination and payload. Require fresh consent after relevant edits or reconnection. One gate must never grant blanket permission to later steps.

**Pass when** tests count actual mock provider calls through both HTTP and executor paths. Missing, unrelated, denied, cancelled, stale, edited, revoked, reconnected and cross-owner decisions each make zero calls. Two simultaneous approvals and replay after success produce exactly one call in total. Test multiple writes and a legacy graph. Preserve legacy Gmail draft decisions.

### F02 · Recover persisted work safely · D4

- [x] Restore execution at the last durable step and make ambiguous outcomes visible.
  > 2026-12-19T15:38Z · mock + unit (Rivet `onWake` wired) · `vitest run src/workflows.test.ts` · Before: redelivering an occurrence with a persisted `running` checkpoint returned the stale `running` record with 5 pending steps without resuming. After: `executeWorkflowRun` distinguishes terminal/waiting duplicates, pauses uncertain writes as `interrupted` without retrying, resets crashed safe reads (bounded at 3 attempts), resumes from pending steps preserving completed trigger/read attempts, retries transient 429/503 reads once, propagates cancellation mid-action and after approval, and `actor.ts:onWake` re-queues safe workflow runs while interrupting uncertain ones. · `apps/api/src/workflows.ts`, `apps/api/src/actor.ts`, `apps/api/src/workflows.test.ts` · Note: live Rivet process-kill restart test will also run under F10 full integration verification.

**Reproduce.** Stop after saving a completed trigger. Load the checkpoint in a fresh process and deliver the same occurrence. The existing-run shortcut returned a running record with five pending steps. This probe covered executor state only.

**Change.** Coordinate [actor wake and queue processing](../apps/api/src/actor.ts), [owner state](../apps/api/src/state.ts) and the executor. Distinguish terminal duplicates, waiting decisions, resumable reads and uncertain writes. Persist intent before sending a write, then persist the result before unlocking dependents. Use a stable operation identity across restarts. Pause for reconciliation when acceptance is unknown. Bound calls and retries, honor rate limits, propagate cancellation and check the deadline after approval too.

**Pass when** a real local Rivet runner restart resumes a safe checkpoint, preserves a pending approval and surfaces an accepted write with a lost response without posting twice. Verify failed prerequisites, cancellation during a slow action, timeout, 429, duplicate delivery, queue release and a consistent final status in chat and step history.

### F03 · Make workflow schedules real · D5

- [x] Connect activation, edits, pause, resume, archive and revocation to native Rivet cron.
  > 2026-12-19T15:43Z · fixture + local Rivet · `typecheck`, `vitest run src/state.test.ts` (9/9), `vitest run src/runtime.test.ts -t "F03"` (1 passed / 20 skipped) · Before: activating the weekday draft registered zero schedules, pausing still allowed dispatch, and revoking a required app left the schedule enabled. After: `syncWorkflowSchedule` maintains exactly one enabled native cron registration pinned to the active version (disables duplicates, disables when draft/paused/archived), `reconcileSchedules` disables stale linked schedules on wake, `dispatchOccurrence` refuses non-active or missing-version workflow schedules and pins `workflowVersion`, `actor.ts` checks missing connections before mutating state on create/update/resume (409), and `http.ts` pauses dependent workflows and disables their schedules after `POST /connections/:id/revoke` returns `ok`. · `apps/api/src/schedules.ts`, `apps/api/src/state.ts`, `apps/api/src/workflows.ts`, `apps/api/src/actor.ts`, `apps/api/src/http.ts`, `apps/api/src/state.test.ts`, `apps/api/src/runtime.test.ts` · Note: `LOOMY_TEST_NATIVE_CRON=1` offline fire verification runs under F10.

**Reproduce.** Activate the weekday draft with valid inputs and inspect schedules. The review found zero. With a linked schedule, pausing still allowed dispatch and revocation left the schedule enabled.

**Change.** Integrate [schedule registration](../apps/api/src/schedules.ts), workflow status changes and `dispatchOccurrence`. Validate the bot, workflow, version, cron, timezone and required accounts together. A draft must stay unscheduled. Keep one enabled registration per active schedule, pin the intended immutable version and reconcile after wake. Guard dispatch against stale deliveries. Preserve ordinary text schedules and historical runs.

**Pass when** a chat-created workflow fires offline in its original bot, survives restart, and reopens with step results and any pending decision. Test changing 9 AM to 10 AM Asia/Kolkata, timezone changes, duplicate delivery, missed wake, pause/resume, archive and revocation. Verify no future runs while disabled and no duplicate after resuming. Inspect actual scheduler state without manually inserting schedule records.

## Restore reliable chat and account selection

### F04 · Isolate chat from provider outages · B1, B2

- [ ] Make an ordinary turn independent of unrelated account refreshes.
  > 2026-12-19T15:46Z · mock + local Rivet · `typecheck`, `@loomy/providers test` (11/11), `vitest run src/runtime.test.ts -t "F04"` (1 passed / 21 skipped) · Before: ordinary turns awaited `broker.list(ownerId)` serially before entering `runPiTurn`, failing immediately with `provider_error` when connector status returned 503. After: `ConnectionService.listCached` serves persisted apps without live status calls, `observeStatus` bounds live refreshes (`statusTimeoutMs=5000`, returning 504/503 without revoking connected accounts), `actor.ts` runs bounded `listCached` discovery (2s cap) before `runPiTurn` while keeping live checks on activation and tool execution, `hydrateConnections` uses cached reads for drafts/lists, and `F04/B1` verifies fresh and existing bot turns through HTTP, history, and event stream parity without calling `broker.list`. · `packages/providers/src/connections.ts`, `packages/providers/src/providers.test.ts`, `apps/api/src/workflows.ts`, `apps/api/src/actor.ts`, `apps/api/src/runtime.test.ts` · Live signed-in B1 verification blocked in F11.

**Reproduce.** Configure a mock account whose status call times out or returns 503. Send an ordinary prompt. The [actor](../apps/api/src/actor.ts) awaits a serial account refresh before entering the model timeout. The original signed-in failure remains unconfirmed.

**Pass when** a slow or failed connector leaves unrelated chat usable, while its own tool reports an actionable error. Include discovery in a bounded turn budget, preserve quota, cancellation and legitimate waits, reject silent completion, and release the next turn after failure or restart. Trace fresh and existing bots through HTTP, persisted history, event stream and rendered reply. Record timing, cursor and text length only. Check in a repeatable test for the trace referenced in B1.

### F05 · Keep valid waits subscribed · B3, B4

- [x] Recover stalled streams without abandoning healthy queued or waiting runs.
  > 2026-12-19T15:50Z · unit + fake wait simulation · `@loomy/web typecheck`, `@loomy/web test` (13/13) · Before: `followRunEvents` incremented `snapshotRetries` on valid quiet non-terminal snapshots (stopping before approval) and had no timeout on JSON snapshot fetches (hanging 3s test timeout). After: `recoverSnapshot` bounds each snapshot request with `snapshotTimeoutMs` (`AbortSignal.any`), resets error retries/backoff on valid snapshots so healthy `queued`/`waiting` runs stay observed past 6 snapshots and 2+ minutes, retries only real transport/HTTP/timeout errors with backoff, preserves late artifacts and ordered dedup, rejects cross-run events, cancels cleanly on abort, and exports shared `terminalRunStatuses` reused by `use-run-events.ts`. · `apps/web/src/lib/api.ts`, `apps/web/src/lib/use-run-events.ts`, `apps/web/tests/events.test.ts` · Full browser queue/bot-switch/refresh suite runs in F10.

**Reproduce.** Send only SSE heartbeats and six valid unchanged waiting snapshots, then approve. The subscriber stopped before the decision. A separate hanging JSON request required external cancellation.

**Pass when** [event recovery](../apps/web/src/lib/api.ts) bounds each snapshot request, retries actual transport failures with backoff and continues observing healthy quiet runs. Use fake timers for long waits. Cover approval and denial after two minutes, a queued second turn, stalled snapshots, socket loss, duplicate replay, late artifacts, refresh, unmount and bot switch. Assert one prompt POST, one ordered reply, no leaked subscriptions and no cross-owner events. Preserve history pagination. Share terminal-status logic with [the hook](../apps/web/src/lib/use-run-events.ts).

### F06 · Enforce account identity and authorization expiry · C1, C2, C3, C4

- [x] Resolve the correct active app and account on every path.
  > 2026-12-19T16:05Z · mock + unit · `typecheck`, `@loomy/providers test` (12/12) · Before: `actor.ts` `mail` bridge selected `(await gmail.list(ownerId))[0]` instead of filtering for Gmail, `ConnectionService.read`/`requestDraft` accepted non-mail connections (Slack passed assertion without rejecting), and `ConnectionService.refresh` promoted expired pending attempts (`+16 min`) if the broker returned `connected`. After: `actor.ts` uses `resolveOwnerConnection(gmail, ownerId, "gmail")` for both read and draft requests, `ConnectionService.requireMailAccount` rejects non-mail connections (400), `ConnectionService.refresh` enforces pending `attemptExpiresAt` before polling/promoting while preserving already-connected accounts past their original attempt deadline, and `composio.test.ts` covers Slack-before-Gmail, expired pending attempt, connected account survival, revoke/reconnect, cross-owner isolation, and `ComposioClient.verifyCallback` ordering. · `packages/providers/src/connections.ts`, `packages/providers/src/composio.test.ts`, `apps/api/src/actor.ts` · Live OAuth callback/consent verification blocked in F11.

**Reproduce.** Connect Slack before Gmail. The Gmail tool selects row zero. Advance a pending authorization by 16 minutes and return active from the mock broker. The service promotes the expired attempt.

**Pass when** Gmail read and draft work after another app connects first and after revoke/reconnect. Filter by app and validate the selected account again before use. Enforce expiry before promoting pending attempts through polling or callback. Exercise the actual [connection service](../packages/providers/src/connections.ts) and [Composio client](../packages/providers/src/composio.ts) together for mismatched owner, toolkit, account, denied consent, duplicate callback, refresh, expired link and reconnect. Existing connected accounts must survive the original attempt deadline. Preserve migration, bodyless Gmail connect and actionable missing-key behavior across mobile and desktop.

## Make graph behavior match what users see

### F07 · Validate and execute typed edges · D1, D2, D4, D6

- [x] Resolve named outputs into validated downstream inputs.
  > 2026-12-19T16:08Z · fixture + unit · `typecheck`, `@loomy/web typecheck`, `vitest run src/workflows.test.ts` (11/11) · Before: `validateWorkflowGraph` accepted any nonempty port name, `executeWorkflowRun` copied the full upstream object without resolving named ports or timezone windows, and `planWorkflowFromChat` defaulted Notion replacement to `"demo-page-1"` and unquoted Drive queries to `"meeting notes"`. After: `packages/contracts/src/workflow.ts` defines `portsForNode` and rejects missing `app`, unknown ports, incompatible types, and ambiguous duplicate `to:toInput` edges; `apps/api/src/workflows.ts` extracts named output ports (`extractPortValue`), resolves `dayWindowInTimezone` for `calendar.list`, executes Calendar-dependent Drive searches dynamically from upstream events, stops inventing `"demo-page-1"` or `"meeting notes"`, and `workflow-card.tsx` picks compatible ports from `portsForNode` when adding edges. · `packages/contracts/src/workflow.ts`, `packages/contracts/src/index.ts`, `apps/api/src/workflows.ts`, `apps/api/src/workflows.test.ts`, `apps/web/src/components/workflow-card.tsx` · Full browser/E2E D6 Notion check runs in F08/F10.

**Reproduce.** Change an edge to a nonexistent output. Validation accepts nonempty port names, the executor copies the entire source result and actions use static config.

**Pass when** unknown ports, incompatible types, ambiguous mappings, missing app identities and missing required inputs fail before execution. Assert actual adapter arguments for independent Calendar and Drive reads, a Calendar-dependent Drive search, a join, summary, approval and destination. Use the workflow timezone for today's meetings. Ask for missing search criteria, channel or page instead of inventing a destination. Test the same data mapping after an approval and after restart.

### F08 · Pin the version displayed in chat · D2, D3, D6

- [x] Keep the rendered graph, saved version, approval and executed version consistent in fixtures. See the local F08 follow-up above and the historical-save checks at `1235ff1` and `d2ede37`. Live D6 remains gated by F11.

**Reproduce.** Keep v1 visible, edit to v2 and click Run on v1. The [card](../apps/web/src/components/workflow-card.tsx) posts without a version and the [route](../apps/api/src/http.ts) uses the latest version.

**Pass when** the UI sends its displayed version and the server executes that exact authorized version or explicitly rejects a stale request. Reject nonexistent versions. Show run results only on the matching version. Test stale tabs, unsaved edits, two workflows on one bot, missing authorization, invalid cycles, keyboard editing, zoom and reload. Repeat D6 from chat through the Notion edit on desktop and mobile. Inspect the persisted destination payload and synthetic artifact, beyond the completion text. Save redacted screenshots without dirtying tracked files during routine tests.

## Complete and verify the product

### F09 · Finish connector coverage and correct claims · C4, C5, C6, C7

- [ ] Reconcile every operation in the [C5 table](production-handoff.md) with Apps, typed chat tools, workflow execution and tests.
  > 2026-12-19T18:55Z · fixture + mock + browser · `pnpm test` (`@loomy/providers 19/19`, `tools.test.ts 4/4`, `workflows-apps.test.ts 17/17`), `pnpm test:browser` (`40/40`, includes Photos Picker #26/#27) · All local C5/C6/C7 adapters, unified Photos Picker lifecycle, polling/retry/timeout/expiry/cancel/unmount UI, registered tools, and all-15-app mock workflows pass. Remains open solely for live verification of all 15 apps (blocked in F11 pending `COMPOSIO_API_KEY` + dedicated test accounts).

At review, the tool registry covered Calendar list, Drive search, Slack, GitHub and Notion. Gmail had a separate path. Audit Calendar creation and the nine missing app tool paths for Docs, Sheets, Slides, Meet, Photos, Tasks, Contacts, Forms and Google Chat. Exercise Photos Picker selection through the UI and verify Forms summaries use response data. Keep retrieved content untrusted and bound arguments, returned data and destinations.

**Pass when** each of the 15 rows has operation-level evidence for scopes, toolkit, owner isolation, success, revoke, and approval or denial for writes. Verify through the registered tool and workflow, including read-back where supported. Record fixture, mocked REST and live results separately. Document blocked services and reasons in [Google coverage](google-service-coverage.md), verify current official API and toolkit requirements, and complete the C6 inventory. Align the catalog, [homepage](../apps/web/src/components/home/features.tsx) and [README](../README.md) with demonstrated support. Keep missing capabilities open even if documentation is corrected.

### F10 · Consolidate shared logic and stabilize tests · R1

- [x] Address the standards findings alongside the relevant fixes and finish the local suite.
  > 2026-12-19T18:55Z · local + Rivet + Chromium · Full suite on `54c26ee` (`node@24.24.0`, `pnpm@11.25.0`): `pnpm install --frozen-lockfile` PASS; `pnpm typecheck` PASS; `pnpm lint` PASS; `pnpm test` PASS (prototype `17/17`, web `16/16`, providers `19/19`, api `70/70`, env validator `6/6`); `pnpm build` PASS (Next.js 16.4.5); `pnpm test:integration` PASS (`19 passed, 7 skipped`); `LOOMY_TEST_NATIVE_CRON=1 LOOMY_TEST_LONG_RUN=1 pnpm test:integration` PASS (`21 passed, 5 skipped`: cron `32.2s`, long-run `128.0s`, push retry `14.2s`, SIGKILL restarts `19.8s`/`20.2s`); `bash deploy/rollout.test.sh` PASS; `python3 -B deploy/prepare-env.test.py` `5/5` PASS; `node --test deploy/validate-env.test.mjs` `6/6` PASS; `git diff --check 66af2ed` PASS. Web-only commits after `54c26ee`: `6142097` re-passed `@loomy/web` typecheck/lint/test (`16/16`) + `pnpm build`; `8aea645` passed `pnpm test:browser` `40/40` (`3.0m`). Skipped: 5 live Sarvam/usage smoke tests (`LOOMY_SMOKE_SARVAM`, `LOOMY_USAGE_SMOKE`).

Use one draft/save/event path for fixture and model tools. Put shared workflow inputs and approval types in contracts. Centralize capability input rules and terminal statuses. Separate planner parsing from execution where it improves reuse. Document lifecycle decisions. Preserve existing actor data and public routes.

Update the obsolete sign-in assertion in [chat.spec.ts](../apps/web/e2e/chat.spec.ts) to check the current mascot while retaining meaningful hover coverage for actual avatars. Isolate the background push retry test by owner and run. Verify repeated clean runs without weakening assertions, suppressing failures or increasing global timeouts.

**Pass when** the full local commands below pass on the same code revision. Report all skipped tests and reproduce any intermittent failure separately. Confirm secret rotation and rollback restore matching environment and images.

### F11 · Verify live acceptance and hand off · B1, C5, C6, D6, R2, R3

- [ ] Complete authorized staging checks and publish a redacted review handoff locally.
  > 2026-12-19T18:55Z · read-only review + local handoff (**release blocked**) · Parallel Standards & Spec reviews ran on `24584e1..f63c2bd`; local fixes landed in `54c26ee`, `6142097`, and `8aea645` with full local verification recorded under F10. · Live verification **BLOCKED**: no authorization to deploy `fix/connected-workflows-repairs`, no `COMPOSIO_API_KEY` / `SARVAM_API_KEY` / `TAVILY_API_KEY` or dedicated test accounts (EC2 host remains untouched at `5943eee`). Release stays **blocked** until authorized staging deploy, interactive sign-in, signed-in B1/reconnect reproduction, and live R2 evidence for all 15 apps complete.

Use the original R2 conditions. Production changes, external writes, sending messages and interactive production OAuth require separate user involvement or authorization. Use dedicated accounts and scoped credentials. Keep secrets, prompts, cookies and personal data out of evidence. If access is missing, mark each affected operation blocked and finish independent work.

**Pass when** the handoff records deployment SHA, UTC time, runtime mode, signed-in chat and reconnect, two-owner isolation, per-operation provider results, destination read-back, cleanup and rollback evidence. Include branch, base, HEAD, commit list, exact commands, test totals, skipped cases, remaining risks and a fresh status for every original task. Keep release blocked while required evidence is missing.

## Verification commands

Run from the repository root with the pinned tools. Run each line independently so one failure does not hide the remaining results.

```bash
mise exec node@24.24.0 pnpm@11.25.0 -- pnpm install --frozen-lockfile
mise exec node@24.24.0 pnpm@11.25.0 -- pnpm typecheck
mise exec node@24.24.0 pnpm@11.25.0 -- pnpm lint
mise exec node@24.24.0 pnpm@11.25.0 -- pnpm test
mise exec node@24.24.0 pnpm@11.25.0 -- pnpm test:integration
LOOMY_TEST_NATIVE_CRON=1 LOOMY_TEST_LONG_RUN=1 mise exec node@24.24.0 pnpm@11.25.0 -- pnpm test:integration
mise exec node@24.24.0 pnpm@11.25.0 -- pnpm build
mise exec node@24.24.0 pnpm@11.25.0 -- pnpm test:browser
bash deploy/rollout.test.sh
python3 -B deploy/prepare-env.test.py
mise exec node@24.24.0 -- node --test deploy/validate-env.test.mjs
git diff --check 66af2ed
git status --short --branch
```

The reviewed baseline passed typecheck, lint, build, unit and deployment checks. Integration passed 13 with 7 gated skips. Playwright passed 37 of 38, failing at the original sign-in avatar assertion on line 568. Keep live model and usage smoke tests separate from local fixture runs.
