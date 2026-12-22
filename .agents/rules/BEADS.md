---
description: "Beads (bd) is the task tracker for this repository."
alwaysApply: true
---

This project uses Beads for durable task tracking. Load the `beads` skill for task management.

- When starting project work, run `bd prime --memories-only` to load project knowledge if the skill's `bd prime` is not already loading it.
- If your diff changes the pinned Beads version in `.mise.toml`, run `mise run check-bd-prime` before committing. Review any upstream changes and update `.beads/PRIME.md` only if needed.
