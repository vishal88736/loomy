# Loomy backend follow-ups

These six local checks cover the changes since `0433586`. Each row can be assigned independently to check for regressions. The tests use synthetic data.

| Task | Expected result | Evidence |
| --- | --- | --- |
| 1. Google callback | A different owner gets 409. The owner returns to /bots and sees Drive connected. Replay gets 409. Exactly one token exchange occurs. | [Google router tests](../packages/providers/src/google.test.ts) |
| 2. Google cancellation | Denial closes only the owner's pending attempt. A retry gets fresh state. A code sent with a denial never activates the account. | [Google router tests](../packages/providers/src/google.test.ts) |
| 3. Calendar parsing | Friday at 15:30 UTC stays Friday when a Drive search includes “Monday notes”. Quoted times and zones stay in the content. Explicit timezone edits still work. | [Schedule tests](../apps/api/src/schedule-regression.test.ts) |
| 4. Concurrent schedules | Two simultaneous enables for one workflow produce one registration and one conflict. A failed registration releases the reservation. Independent schedules still work. | [Schedule tests](../apps/api/src/schedule-regression.test.ts) |
| 5. Approval expiry | When the actor wakes after the approval window, the waiting run fails and queued chat completes. A late approval gets 404 and leaves the fixture destination empty. The test advances the clock and calls the actor pump. | [Runtime tests](../apps/api/src/runtime.test.ts) |
| 6. Architecture | Trace sign-in, app consent, model calls, voice, search, browser and storage separately. Compare the diagram with production Compose, the pilot template and server configuration. | [Data flow](../README.md#data-flow) |

## Reusable worker prompt

```text
Handle only task [NUMBER] from docs/backend-review-tasks.md. Read AGENTS.md,
the relevant implementation and the linked test. Preserve unrelated edits.
Use local fixtures only. Do not access secrets, cloud services or live accounts.
Reproduce the behavior with the smallest relevant test. If already covered
and passing, report the evidence and stop. Otherwise show the failing case,
fix its cause and rerun the test plus affected package typecheck. For docs,
verify claims against source. Run git diff --check. Leave changes for review.
Do not commit, push, merge or deploy.
Reply in at most 120 words with task number, files, failure, checks and gaps.
```

## Live handoff

Follow [Google app setup](../deploy/README.md#direct-google-app-connections). Keep the existing sign-in redirect and register the separate app callback on the Google web client. The account owner must then reconnect Drive in Loomy. Confirm that consent returns to the bots page and a Drive search finds a known test file. Fixture callback tests cannot establish live consent.
