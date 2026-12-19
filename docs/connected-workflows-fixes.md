# Loomy connected workflows repair plan

**Release blocked.** Resume with [the implementation prompt](connected-workflows-prompt.md). Use this section as the current priority list. Older review results below describe earlier revisions.

## Remaining work after b9e47e7

The previous implementation landed in eight commits through `77cd9d1`. On that revision, typecheck, lint, build, deployment checks, all 39 browser tests and 21 extended integration tests passed. Five live tests were skipped. The real local Rivet tests exercised the crash after a fixture write, two restarts, queue recovery, safe reads and genuine unanswered consent. Commit `b9e47e7` fixed the final persistence race, reused the original deadline, forwarded the dispatch guard in the restart harness and resumed already queued messages after editor updates. Focused F01 and F02 tests passed. Full verification of the latest code is pending.

### 1. F09 · Start with the two failing Photos regressions

- [ ] Preserve the local edits in `packages/providers/src/adapters.test.ts` and `packages/providers/src/providers.test.ts`. Both tests failed at handoff. If the checkout lacks them, recreate the behavior below. The draft test uses `service.photos` as a proposed interface. Adapt that reference to the chosen public API while keeping the assertions.

```bash
mise exec node@24.24.0 pnpm@11.25.0 -- pnpm --filter @loomy/providers exec tsx --test --test-name-pattern 'Google Photos selection|PhotoPickerService polls' src/adapters.test.ts src/providers.test.ts
```

The first test received an undefined status instead of pending. The second accepted an unrelated HTTPS host. Trace `executeCapability`, `PhotoPickerService` and the HTTP router. Use one owner and connection scoped session lifecycle across Apps, chat and workflow tools. Keep upstream IDs private. Verify a pending selection cannot return items, the owner can retrieve a completed selection, cross-owner requests fail, and cancellation, expiry or revocation blocks retrieval including cached results. Check the destination against verified Google Picker origins before returning or opening a link. Preserve the documented external-tab handoff. See [Google’s session reference](https://developers.google.com/photos/picker/reference/rest/v1/sessions).

### 2. F09 · Finish polling and selection return

- [ ] Bound each poll and honor the session expiry and provider polling guidance. Retry transient failures against the existing session. Stop polling on cancellation, expiry, completion and unmount. Release settled session locks on success and failure. Share the Picker response types through contracts and reuse URL validation. Test delayed automatic completion, a hung request, transient failure, expiry and cancellation in the browser. Exercise opening and retrieving the same selection through registered tools and workflow execution. Assert the actual returned items.

### 3. F01 and F02 · Close the remaining approval coverage gaps

- [ ] The current HTTP test edits with PATCH and sends chat text afterward. Exercise a genuine chat edit during a pending workflow approval. Preserve the order of unrelated messages. Test a payload-only edit and a destination edit during final provider persistence. Verify both decision routes reject stale approvals, no old write occurs, a fresh approval executes once and queued chat proceeds. Recheck restart, expiry, denial and lost-response cases against the final code.

### 4. F06 and F07 · Check boundary conditions

- [ ] Advance fake time across expiry during the awaited status call in `ComposioClient.verifyCallback`. Verify the result is revoked and a previously connected account stays usable. Exercise the production polling path separately.
- [ ] Test `dayWindowInTimezone` across spring and autumn DST transitions and with fractional seconds. Compute both local calendar boundaries independently. Retain Asia/Kolkata coverage.

### 5. F10 · Finish cleanup and verification

- [ ] Reuse shared draft types and graph limits in contracts, API and planner. Review the final diff from `24584e1` against the original acceptance criteria and AGENTS.md. Run every command in the verification section on the same final code revision, including default and extended integration and the full browser suite. Record counts, skips, commit IDs and remaining failures. Update prior checkboxes only when all their criteria pass.

### 6. F11 · Complete the authorized handoff

- [ ] Record the local results and any remaining blockers by operation. Live acceptance requires explicit deployment authorization, scoped staging access, interactive sign-in and dedicated provider accounts. Follow R2 in [the production handoff](production-handoff.md) for signed-in chat, reconnect, ownership, all 15 apps and destination read-back. Keep F11 open until that evidence exists.

## Independent verification at 24584e1

The build, unit suites, full Playwright run (38/38) and extended integration run (18 passed, 5 live skips) passed on this revision. The three cases below failed outside those suites. The first used a real local Rivet process and a fixture adapter. The other two used mock providers. No external writes were made.

### F02 · Restart after the provider returns

- [x] Add a process-level regression and prove recovery releases the bot queue.

At [approval dispatch](../apps/api/src/workflows.ts#L946), the workflow becomes running and the write becomes uncertain while the chat run remains waiting. [Actor wake](../apps/api/src/actor.ts#L73) skips that host status. After restart the gate still said waiting for approval and the next prompt stayed queued.

Use a child process with private fixture storage, an isolated engine port and a durable call counter. Stop only that child at a deterministic checkpoint after the fixture accepts the write. Restart twice against the same store. Inspect the persisted event journal and history. Require one total write, an interrupted host and workflow, an explicit reconciliation message, no actionable stale approval and a completed follow-up prompt. Reject repeated decisions without another call. Separately restart before consent and during a safe read. Preserve genuine pending decisions and resume safe work without replaying completed steps.

### F01 · Invalidate pending consent after a relevant edit

- [ ] Reject superseded approvals through chat and workflow decision endpoints.

Saving v2 with a new Slack channel left the v1 approval usable. Approving it made one mock call to the old channel. Inspect [version updates](../apps/api/src/workflows.ts#L129), [decision handling](../apps/api/src/workflows.ts#L873) and [provider approval storage](../packages/providers/src/connections.ts#L417).

Test editor and chat edits to destination and payload, including an edit committed while approval is awaiting account refresh. Invalidate affected pending decisions durably and recheck before dispatch. Preserve immutable history. The old decision must produce zero calls, a visible stale outcome and no stuck queue. Reload and retry the old card. Then approve a freshly resolved v2 preview twice concurrently and verify one call to B with the exact approved payload.

### F02 · Enforce the deadline at dispatch

- [ ] Prove no provider call starts after expiry, including after recovery.

The review used a 70 ms budget and delayed status checks by 100 ms. One mock write executed and the run completed in 203 ms. [The initial check](../apps/api/src/workflows.ts#L924) precedes asynchronous account validation. [Recovery](../apps/api/src/workflows.ts#L811) gives resumed work a fresh budget.

Use fake time or a controlled clock. Cover expiry before approval, during account refresh, during final provider validation or persistence, and across runner restart. Recheck the original deadline immediately before invoking the adapter. Verify zero writes, a visible failure and consistent terminal state for pre-dispatch expiry. Verify one call for a timely success. If a dispatched write loses its response, retain uncertainty and require reconciliation. Leave denial available without any write.

### Remaining local follow-ups

- [x] F04. Hold a same-owner status refresh open and prove ordinary chat can read cached capability metadata independently. Preserve serialized mutations and live authorization checks.
- [ ] F05 and F06. Test denial after two minutes of healthy waiting using fake time. Exercise ConnectionService and ComposioClient together for callback identity, expiry during polling and replay.
- [x] F08. Test a type-compatible cycle and an incompatible edge separately. Require distinct errors instead of accepting either with one regex.
- [ ] F09. Complete the web Photos Picker handoff, polling, cancellation, expiry and selection return. Test all 15 app workflows against mock providers, including revoked access and write decisions where applicable. Keep live results separate.
- [ ] F10. Share workflow input schemas through contracts, separate planner and executor responsibilities, and rerun the full verification section on the final revision.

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

- [ ] Enforce approval policy in graph validation and immediately before provider dispatch.
  > 2026-12-19T15:36Z · mock + local Rivet · `vitest run src/workflows.test.ts -t F01` & `src/runtime.test.ts` · Before: `validateWorkflowGraph` returned `true` for direct `trigger -> slack.message.post` with no approval gate. After: catalog-driven `requiresApproval` validation rejects ungated writes and blanket gates (1 gate = max 1 write), `executeWorkflowRun` revalidates persisted versions and blocks mutating actions outside bound `stageBoundWrite`/`respondApproval`, approvals bind owner/bot/run/occurrence/version/node/connectionId/destination/payloadHash and show app/account/destination/payload preview, reconnect invalidates stale approval (0 calls), simultaneous approvals + replay make 1 call, two writes pause separately at each gate, HTTP rejects ungated POST with 400. · `packages/contracts/src/workflow.ts`, `packages/providers/src/connections.ts`, `apps/api/src/tools.ts`, `apps/api/src/workflows.ts`, `apps/api/src/actor.ts` · Live external verification blocked in F11.

**Reproduce.** With a local fixture Slack account, submit a trigger connected directly to a configured Slack post. The reviewed executor called the adapter once and stored zero approvals. A normal gated denial made zero calls.

**Change.** Start in [workflow validation](../packages/contracts/src/workflow.ts), [executor](../apps/api/src/workflows.ts), [chat tools](../apps/api/src/tools.ts) and [connection approvals](../packages/providers/src/connections.ts). Derive write policy from the capability catalog. Reject invalid graphs before saving or running. Revalidate persisted versions at dispatch. Route workflow writes through the same durable approval checks as chat. Show the exact destination, account and resolved payload before consent. Bind the decision to owner, bot, run, occurrence, graph version, node, capability, connection identity, destination and payload. Require fresh consent after relevant edits or reconnection. One gate must never grant blanket permission to later steps.

**Pass when** tests count actual mock provider calls through both HTTP and executor paths. Missing, unrelated, denied, cancelled, stale, edited, revoked, reconnected and cross-owner decisions each make zero calls. Two simultaneous approvals and replay after success produce exactly one call in total. Test multiple writes and a legacy graph. Preserve legacy Gmail draft decisions.

### F02 · Recover persisted work safely · D4

- [ ] Restore execution at the last durable step and make ambiguous outcomes visible.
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

- [ ] Recover stalled streams without abandoning healthy queued or waiting runs.
  > 2026-12-19T15:50Z · unit + fake wait simulation · `@loomy/web typecheck`, `@loomy/web test` (13/13) · Before: `followRunEvents` incremented `snapshotRetries` on valid quiet non-terminal snapshots (stopping before approval) and had no timeout on JSON snapshot fetches (hanging 3s test timeout). After: `recoverSnapshot` bounds each snapshot request with `snapshotTimeoutMs` (`AbortSignal.any`), resets error retries/backoff on valid snapshots so healthy `queued`/`waiting` runs stay observed past 6 snapshots and 2+ minutes, retries only real transport/HTTP/timeout errors with backoff, preserves late artifacts and ordered dedup, rejects cross-run events, cancels cleanly on abort, and exports shared `terminalRunStatuses` reused by `use-run-events.ts`. · `apps/web/src/lib/api.ts`, `apps/web/src/lib/use-run-events.ts`, `apps/web/tests/events.test.ts` · Full browser queue/bot-switch/refresh suite runs in F10.

**Reproduce.** Send only SSE heartbeats and six valid unchanged waiting snapshots, then approve. The subscriber stopped before the decision. A separate hanging JSON request required external cancellation.

**Pass when** [event recovery](../apps/web/src/lib/api.ts) bounds each snapshot request, retries actual transport failures with backoff and continues observing healthy quiet runs. Use fake timers for long waits. Cover approval and denial after two minutes, a queued second turn, stalled snapshots, socket loss, duplicate replay, late artifacts, refresh, unmount and bot switch. Assert one prompt POST, one ordered reply, no leaked subscriptions and no cross-owner events. Preserve history pagination. Share terminal-status logic with [the hook](../apps/web/src/lib/use-run-events.ts).

### F06 · Enforce account identity and authorization expiry · C1, C2, C3, C4

- [ ] Resolve the correct active app and account on every path.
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

- [ ] Keep the rendered graph, saved version, approval and executed version consistent.
  > 2026-12-19T16:10Z · fixture + local Rivet · `typecheck`, `vitest run src/workflows.test.ts` (11/11), `vitest run src/runtime.test.ts -t "F08"` (1 passed / 22 skipped) · Before: `workflow-card.tsx` posted to `/run` with no version, `http.ts` ignored any version body, `workflows.ts:snapshotFor` silently fell back to the latest version when passed a nonexistent version, `workflow-card.tsx` overlaid mismatched `latestRun` step badges, and `chat.spec.ts` wrote routine screenshots into tracked `docs/workflow-review/`. After: `POST /workflows/:id/run` accepts strict optional `{ version }`, `GET /workflows/:id?version=N` validates the requested version, `snapshotFor`/`getWorkflow` return 404 for nonexistent versions and scope `latestRun` to the displayed version, `workflow-card.tsx` sends `{ version: snap.version.version }` and only overlays matching run steps, and `chat.spec.ts` defaults routine screenshots to `test-results/workflow-review` (honoring `LOOMY_SCREENSHOT_DIR`), supplies quoted `"meeting notes"`, checks `/compatible|cycle/i` on invalid edge, asserts `{ version: 3 }` request payload, and verifies `"demo-page-9"` in Approval preview. · `apps/api/src/workflows.ts`, `apps/api/src/http.ts`, `apps/api/src/runtime.test.ts`, `apps/web/src/components/workflow-card.tsx`, `apps/web/e2e/chat.spec.ts` · Full browser E2E run executes in F10.

**Reproduce.** Keep v1 visible, edit to v2 and click Run on v1. The [card](../apps/web/src/components/workflow-card.tsx) posts without a version and the [route](../apps/api/src/http.ts) uses the latest version.

**Pass when** the UI sends its displayed version and the server executes that exact authorized version or explicitly rejects a stale request. Reject nonexistent versions. Show run results only on the matching version. Test stale tabs, unsaved edits, two workflows on one bot, missing authorization, invalid cycles, keyboard editing, zoom and reload. Repeat D6 from chat through the Notion edit on desktop and mobile. Inspect the persisted destination payload and synthetic artifact, beyond the completion text. Save redacted screenshots without dirtying tracked files during routine tests.

## Complete and verify the product

### F09 · Finish connector coverage and correct claims · C4, C5, C6, C7

- [ ] Reconcile every operation in the [C5 table](production-handoff.md) with Apps, typed chat tools, workflow execution and tests.
  > 2026-12-19T16:13Z · fixture + mock · `typecheck`, `@loomy/providers test` (13/13), `vitest run src/tools.test.ts src/workflows.test.ts` (14/14) · Before: `installCapabilityTools` only registered 5 apps (8 tools), `forms.summarize` ignored `responses[].answers` returning only a count, and `workflows.ts:resolveWriteRequest` had no explicit mappings for `docs.create`, `slides.create`, `meet.create`, `sheets.append`, `tasks.create`, or `calendar.create`. After: all 14 non-Gmail apps (25 typed tools; Gmail remains in `loomy-gmail`) are registered in `apps/api/src/tools.ts` with untrusted framing on reads and bound approvals on writes; `validateDestination` allows `@default` for Tasks and `new` for Docs/Slides/Meet; `forms.summarize` aggregates bounded response answer text (`answeredQuestions` + summary); `resolveWriteRequest` maps every write capability explicitly; `docs/google-service-coverage.md`, `features.tsx`, and `README.md` align with demonstrated support. · `apps/api/src/tools.ts`, `apps/api/src/tools.test.ts`, `packages/providers/src/adapters.ts`, `packages/providers/src/adapters.test.ts`, `apps/api/src/workflows.ts`, `docs/google-service-coverage.md`, `apps/web/src/components/home/features.tsx`, `README.md` · Remaining open: embedded Google Photos Picker modal/polling UI in web app, and live external verification for all 15 apps (blocked in F11 pending `COMPOSIO_API_KEY` + dedicated test accounts).

At review, the tool registry covered Calendar list, Drive search, Slack, GitHub and Notion. Gmail had a separate path. Audit Calendar creation and the nine missing app tool paths for Docs, Sheets, Slides, Meet, Photos, Tasks, Contacts, Forms and Google Chat. Exercise Photos Picker selection through the UI and verify Forms summaries use response data. Keep retrieved content untrusted and bound arguments, returned data and destinations.

**Pass when** each of the 15 rows has operation-level evidence for scopes, toolkit, owner isolation, success, revoke, and approval or denial for writes. Verify through the registered tool and workflow, including read-back where supported. Record fixture, mocked REST and live results separately. Document blocked services and reasons in [Google coverage](google-service-coverage.md), verify current official API and toolkit requirements, and complete the C6 inventory. Align the catalog, [homepage](../apps/web/src/components/home/features.tsx) and [README](../README.md) with demonstrated support. Keep missing capabilities open even if documentation is corrected.

### F10 · Consolidate shared logic and stabilize tests · R1

- [ ] Address the standards findings alongside the relevant fixes and finish the local suite.
  > 2026-12-19T16:28Z · local + Rivet + Chromium · `pnpm typecheck` PASS; `pnpm lint` PASS; `pnpm test` PASS (prototype 17/17, web 13/13, providers 14/14, api unit 47/47, env validator 6/6); `pnpm build` PASS (Next.js 16.4.5); `pnpm test:integration` PASS (16 passed / 7 skipped: `LOOMY_TEST_NATIVE_CRON`, `LOOMY_TEST_LONG_RUN`, 5 paid Sarvam smoke tests); `LOOMY_TEST_NATIVE_CRON=1 LOOMY_TEST_LONG_RUN=1 pnpm test:integration` PASS at `0c875b2` (18 passed / 5 skipped, cron 50.1s, long-run 128.0s, push retry 15.6s); `pnpm test:browser` passed 36/38 then fixed `signInAvatars` ref & apostrophe quote bug (`4d7a39e`, `0c875b2`) and re-ran both passing 2/2 (38/38 total; zero dirty tracked screenshots); `bash deploy/rollout.test.sh` PASS; `python3 -B deploy/prepare-env.test.py` 5/5 PASS; `node --test deploy/validate-env.test.mjs` 6/6 PASS. · `apps/api/src/workflows.ts`, `apps/api/src/actor.ts`, `apps/api/src/state.ts`, `apps/web/src/lib/api.ts`, `apps/api/src/runtime.test.ts`, `apps/web/e2e/chat.spec.ts`, `packages/contracts/src/apps.ts`, `packages/contracts/src/index.ts` · Follow-up cleanup noted: split `workflows.ts` (988 lines), move `workflowDraftInput` into contracts, re-run `test:browser` after `features.tsx` copy edit at `6d5d973`.

Use one draft/save/event path for fixture and model tools. Put shared workflow inputs and approval types in contracts. Centralize capability input rules and terminal statuses. Separate planner parsing from execution where it improves reuse. Document lifecycle decisions. Preserve existing actor data and public routes.

Update the obsolete sign-in assertion in [chat.spec.ts](../apps/web/e2e/chat.spec.ts) to check the current mascot while retaining meaningful hover coverage for actual avatars. Isolate the background push retry test by owner and run. Verify repeated clean runs without weakening assertions, suppressing failures or increasing global timeouts.

**Pass when** the full local commands below pass on the same code revision. Report all skipped tests and reproduce any intermittent failure separately. Confirm secret rotation and rollback restore matching environment and images.

### F11 · Verify live acceptance and hand off · B1, C5, C6, D6, R2, R3

- [ ] Complete authorized staging checks and publish a redacted review handoff locally.
  > 2026-12-19T16:28Z · read-only review + local handoff (**release blocked**) · Parallel Standards & Spec code-review sub-agents ran against `66af2ed..0c875b2`; high-priority findings fixed in `c2ec3cb` and `6d5d973` (`ApprovalBinding`/`ExpectedApprovalBinding` in `@loomy/contracts`, `respondApproval` binding check, chat `actionApprovals` `expected` binding, concurrent `targetStep.output` preservation, run deadline check after approval, `hostRun` status parity on `cancelled`/`failed`/`interrupted`, `cron` validation before state mutation, schedule sync on chat draft, `pauseWorkflowsForApp` multi-account guard, `calendar.create` `calendarId` honoring, `invokeAdapter` app-match guard, post-poll pending expiry check, pre-refresh mail account check, `sheets.append`/`calendar.create` required inputs, honest `features.tsx`/`apps.ts` copy). · Live verification **BLOCKED**: no authorization to deploy `fix/connected-workflows-repairs`, no `COMPOSIO_API_KEY` or dedicated test accounts in Secrets Manager `loomy/prod/app` (contains only `LOOMY_VAPID_PRIVATE_KEY` and `RIVET_TOKEN`; EC2 `i-0b3328a098d3c4993` remains untouched at `5943eee`). · Rollback: EC2 host remains at `5943eee`; post-deploy `deploy/rollout.sh` retains `loomy-api:previous`/`loomy-web:previous` and `/run/loomy/deploy.env` snapshot. · Branch `fix/connected-workflows-repairs` (base `66af2ed`, repair start `10090b3`). Release stays **blocked** until live R2 evidence, Photos Picker web modal UI, and remaining review follow-ups are completed.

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
