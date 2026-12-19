# Resume Loomy repairs

Paste this block into the coding agent at the repository root.

```text
Continue the interrupted Loomy implementation on fix/connected-workflows-repairs. Read AGENTS.md, PLAN.md and “Remaining work after b9e47e7” in docs/connected-workflows-fixes.md. Use docs/production-handoff.md for the original acceptance criteria. Inspect git status, git diff and git log first. Preserve the existing commits and any local test edits.

Begin with the two failing Google Photos tests. Run the focused command in the ledger before editing. If working from a clean checkout, recreate the two tests from the documented behavior. The test’s service.photos reference is provisional. Choose an interface consistent with the repository and preserve the behavioral checks.

Use Matt Pocock’s diagnosing-bugs and tdd skills. Work through items 1–6 in order. For each defect, reproduce it through a public interface, add a regression, implement the correction and verify it. Keep the existing Picker panel and connect it to the same session lifecycle used by chat and workflows. Count actual mock provider calls for approval races. Keep crash injection confined to isolated test processes. Commit each verified piece and record evidence in the ledger.

Continue through all locally achievable items. When an external dependency is missing, record the blocker and continue independent work. Use the code-review skill on the full diff from 24584e1. Resolve findings, then run the complete verification section on the final code revision. Report branch, HEAD, commits, test totals, skipped checks, remaining blockers and release decision.

Keep changes local. Require explicit authorization for pushes, merges, deployment, cloud changes and external writes. Leave interactive production OAuth to the user. Use synthetic data and protect credentials. Keep F11 open until authorized live checks pass.
```
