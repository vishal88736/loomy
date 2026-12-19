# Loomy repair prompt after independent verification

Paste this block into the coding agent from the Loomy repository root.

```text
Fix the three workflow failures independently reproduced at 24584e1. Implement and verify the repairs in this session. Keep the 16 existing repair commits. Read AGENTS.md, PLAN.md and the “Independent verification at 24584e1” section of docs/connected-workflows-fixes.md first. Use docs/production-handoff.md for the original requirements.

Check git status and git merge-base --is-ancestor 24584e1 HEAD. Work on fix/connected-workflows-repairs or a descendant containing this prompt. Preserve unrelated changes. If the current checkout lacks the fixes, locate the repair branch before editing. Use Matt Pocock’s diagnosing-bugs and tdd skills. Start with the first unfinished case below. Add a permanent failing regression, capture the observed failure, fix the underlying behavior, then run the focused checks and commit each verified change. If a case already passes, prove it with the same regression.

1. F02 restart. Stop a dedicated local Rivet child immediately after the fixture write returns and before success is saved. Restart on the same storage. Reconcile the waiting chat and uncertain workflow, prevent a second write and prove a follow-up message completes. Also prove that a genuine unanswered approval survives restart. A serialized unit fixture alone cannot close this case.

2. F01 edited approvals. Stage a Slack post to channel A, save an edit targeting B, then approve the old card. Assert zero calls to either channel. Require a fresh preview and decision for B. Cover both edit paths, both decision routes and an edit during a delayed account lookup.

3. F02 deadlines. Advance a controlled clock across the deadline during each asynchronous pre-dispatch check. Prevent late writes at the actual provider boundary and preserve the deadline across restart. Distinguish expiry before dispatch from an unknown outcome after dispatch. Verify call counts, persisted approvals, step status, chat history and queue release.

Use the ledger’s detailed acceptance criteria for all three. Count actual fixture adapter calls across processes. Keep failure injection in the test harness. Do not weaken assertions, extend timeouts to hide failures or discard persisted state. Update the ledger with red and green evidence. Close F02 only when both F02 cases pass.

Then finish the remaining local follow-ups listed in the ledger. Continue independent work if a dependency is unavailable. Run every command in the verification section on the same final code revision, including a full Playwright run and extended local integration. Use Matt Pocock’s code-review skill to review the complete repair diff against 24584e1. Fix any regressions and repeat affected checks before handing off.

Report branch, HEAD, commits, changed files, before/after results per case, exact commands, counts, skips, redacted evidence paths, remaining blockers and release decision. Separate local fixture, real local restart and live-provider evidence. Keep F11 open until authorized live acceptance succeeds.

Keep work local. Do not push, merge, deploy, change cloud resources, perform production OAuth, send messages or make live external writes without explicit authorization. Use synthetic data and isolated temporary storage. Keep credentials out of logs and artifacts.
```
