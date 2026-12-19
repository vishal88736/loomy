# Continue Loomy live acceptance

Paste this prompt into a coding agent at the repository root.

```text
Assess F11/R2 on fix/connected-workflows-repairs. Use the existing operation checklist in docs/connected-workflows-fixes.md. Preserve completed work and keep release blocked until live acceptance is evidenced.

1. Read AGENTS.md, PLAN.md and the current checklist. Inspect git status --short --branch, git log -12 --oneline and git diff. Identify the requested target and candidate SHA. Compare the candidate with the last verified code. Preserve unrelated changes. Treat earlier repair reports as history.

2. Check authorization before external work. This prompt grants no permission to push, merge, deploy, change cloud resources, spend money, send messages or write to external accounts. Verify scoped staging access, configuration names against .env.example and dedicated test accounts without displaying secrets. Leave interactive production OAuth to the user. If prerequisites are missing, mark affected rows blocked and continue independent checks. If no new local work remains, return the specific missing prerequisites.

3. For authorized rows follow B1, C5, C6, D6 and R2 in docs/production-handoff.md and the limitations in docs/google-service-coverage.md. Verify the actual deployed SHA, tool and model modes and rollback readiness. Check fresh and existing bot chat, reconnect, connector outages, two-owner isolation and OAuth expiry and revocation. Exercise each of the 15 integrations with dedicated accounts, including Workspace for Meet and Chat. Record Picker selection, cancellation and expiry.

4. For authorized D6 writes, use a dedicated Notion page. Capture its initial state. Run the weekday brief from chat on desktop and mobile, edit the schedule and destination, reload and check the version. Verify denial causes no change. Compare the approved content against a fresh read from Notion. Verify one append per approval and record authorized cleanup. A local fixture account, workflow journal or receipt cannot establish delivery.

5. For new defects use Matt Pocock’s diagnosing-bugs and tdd skills. Reproduce one failure at a time through a public interface, write a failing regression, fix it and rerun. Apply the code-review skill to new changes. Commit verified changes separately and run the ledger’s verification commands on the final code revision. For workflow changes include Playwright F08 and D3/D6 plus runtime F01 and F08. Keep paid checks separately gated.

6. Update the same ledger with redacted evidence by operation, UTC time, revision, test totals, skipped checks, cleanup, blockers and release decision. Distinguish local fixtures, mocks and live verification.
```
