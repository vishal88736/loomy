# Continue Loomy release verification

Paste the block below into a coding agent at the repository root.

```text
Continue Loomy on fix/connected-workflows-repairs. Determine which release criteria have evidence for the candidate revision. Fix reproducible local defects and leave a redacted decision in docs/connected-workflows-fixes.md.

1. Read AGENTS.md, PLAN.md and the current checklist at the top of docs/connected-workflows-fixes.md. Inspect git status --short --branch, git log -12 --oneline and git diff. Preserve existing changes. Treat the older repair entries as history. Reopen completed work only with fresh evidence.

2. Check F08 with the pinned build and Playwright F08 and D3/D6 tests. Confirm a historical save cannot overwrite a newer graph, unsaved edits disable Run and a stale run cannot authorize a write. Check the saved synthetic Notion result against its approved input. Record what the fixture actually proves. For any failure use Matt Pocock’s diagnosing-bugs and tdd skills. Reproduce one behavior through a public interface, demonstrate the failing regression, make the smallest correction, rerun it and refactor only while green. Commit each verified change separately.

3. For F11/R2 read B1, C5, C6, D6 and R2 in docs/production-handoff.md and docs/google-service-coverage.md. Build a checklist by operation with the required account, evidence and blocker. Check configuration names against .env.example without printing values. Keep work local unless the user explicitly authorizes the specific external action. Do not push, merge, deploy, change cloud resources, run paid tests or write to external accounts on the strength of this prompt. Leave interactive production OAuth to the user.

4. Only within granted scope, verify the staging SHA and runtime mode, fresh and existing bot chat, reconnect, two-owner isolation, OAuth expiry and revocation. Exercise all 15 integrations with dedicated accounts, including Workspace for Meet and Chat. Verify Photos selection, cancellation and expiry. For D6 follow the chat example through the Notion edit, approve once and compare the destination artifact with the approved content. Verify denial causes zero writes. Record cleanup and rollback evidence. Mark unavailable checks blocked and continue independent checks.

5. Apply the code-review skill to new changes against AGENTS.md and the acceptance criteria. Run the ledger’s verification commands on the final code revision. Report branch, HEAD, changes, exact results by revision, skipped checks, blockers and release decision. Distinguish local fixtures, mocks and live evidence. Keep release blocked until the required live checks pass. If no local defect remains and access is missing, return the precise prerequisites without repeating completed repairs.
```
