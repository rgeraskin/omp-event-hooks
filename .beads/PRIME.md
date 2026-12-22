# Beads workflow

- Use Beads for durable project tasks, dependencies, and handoffs. Use the harness's `todo` for the current turn's checklist. Do not create a second tracker in Markdown.
- Before implementation, inspect the issue with `bd show <id>` and claim it with `bd update <id> --claim` if you own the whole issue. Create a task for new implementation work if no issue covers it. If you were delegated a slice, do not claim the shared issue or create a duplicate.
- Use `bd remember` for durable project facts and Hindsight for operator preferences. Ask before syncing Dolt to a remote.

## Before handing off

- Run the checks for your changes. Close only the issues assigned to you whose work is complete and verified. Update or report remaining work and blockers.
- If you were delegated a slice of a shared issue, report your changes and checks to the parent. The parent verifies the integrated result and closes the shared issue.
