# Basic rules

- Keep related helpers together. Use the existing file when a helper already has a home. Extract a helper when it has multiple callers or a clear reuse case. Create a file when it gives a group of related helpers a clear responsibility.
- Keep shared types in the relevant common types module. Prefer maintained components and libraries such as AI Elements, shadcn/ui, and the AI SDK. Customize them lightly.
- Write file and method doc comments around purpose. Use inline comments for important behavior or decisions that the code does not already explain.
- Verify each change with the applicable type checks, unit tests, integration tests, browser tests, or evals. For changes to live providers, also run the relevant live smoke test when credentials and resources are available. Record which checks ran.
- For planned product or infrastructure work, read [PLAN.md](PLAN.md). For configuration, use [.env.example](.env.example) as the variable checklist and put actual values in the appropriate environment or secret store.

## Signing in

Use the development email/password form with the pre-created user from `LOOMY_DEV_EMAIL` and `LOOMY_DEV_PASS`. The app uses `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`. Keep credential values out of logs, screenshots, and PRs. Leave interactive production OAuth to the user. Production uses OAuth. Development has no public registration.

## Commits, branches, and PRs

- Commit each suitable, verified piece of work. Use a single imperative subject in sentence case after the type prefix, for example `feat: Add schedule pause and resume` or `fix: Preserve chat events on reconnect`.
- Use a branch for a reviewable change and separate worktrees for subagents whose work overlaps in time. Use PRs when a change needs review or integration. Keep unrelated edits out of the commit and PR.
- Write PR titles in the same format as commit subjects. Start with a lowercase type prefix such as `feat:`, `fix:`, or `docs:`, followed by one short imperative phrase in sentence case that summarizes the overall change. For example, `feat: Add PWA and notifications support`.
- Write the PR description for someone who has never seen the project or the discussion. Open with who it helps, what problem it solves, and what they can do now.
- Summarize the full branch against its base in plain language. Skip the iteration history, internal design names, and diff-style diagrams. When updating a PR, reread the full change before rewriting the title and body.
- Use short bullets for distinct changes. Include the checks you ran and their results. Add media when it helps review the affected behavior.
- Attach screenshots or recordings with `gh pr create --body-file <file> --attach <media>` or `gh pr edit <number> --attach <media>`. Use descriptive alt text for screenshots. Verify that the uploaded media renders in the PR. See [GitHub CLI attachment documentation](https://docs.github.com/en/github-cli/github-cli/attaching-files-with-github-cli).
