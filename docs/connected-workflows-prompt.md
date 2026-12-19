# Implementation prompt

Copy the following into the coding agent from the Loomy repository root.

```text
Implement the repairs in docs/connected-workflows-fixes.md. Start coding in this session and continue through every independently achievable item.

Read AGENTS.md, PLAN.md, docs/production-handoff.md and the repair ledger first. Check git status and verify that the current branch contains the reviewed commit 66af2ed. Preserve unrelated work. Use a dedicated fix branch based on feat/connected-workflows, or resume the existing repair branch. Keep the original implementation history intact.

Start with F01. Reproduce the unapproved Slack write using a fixture and a failing test that counts provider calls. Fix validation and execution before moving on. Use the same test-first process for each remaining defect. Implement the underlying behavior across contracts, API, persistence, UI and tests wherever applicable. Follow the acceptance criteria in the repair ledger. Use Matt Pocock’s diagnosing-bugs, tdd and code-review skills where available.

Keep the ledger current. Record evidence and commit each verified piece using AGENTS.md conventions. Resume from the first unfinished item after any interruption. When blocked, document the exact dependency and continue independent work. Preserve existing tests and add coverage for each failure. Keep mock, browser, local restart and live evidence separate.

Run the complete verification section, then review the full repair diff against 66af2ed. Report each F01–F11 item and original planner task as passed, failed or unverified, with commands, results, commits, evidence paths, remaining risks and rollback instructions. State whether release is blocked.

Keep changes local. Do not merge, push, deploy, change cloud resources, perform production OAuth or send external messages or writes without explicit authorization. Never expose credentials. Do not claim live success from fixtures or public health checks.
```
