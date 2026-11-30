# Patches to upstream

A patch here is a last resort. Each one is a `git diff` with paths relative to `upstream/`, named
`NNN-short-name.patch` (applied in name order), with a note of the same name in `../edits/`. How to add one,
and how the integrity check treats them, is in [../UPSTREAM.md](../UPSTREAM.md#changing-an-upstream-file).

| Patch | What |
| --- | --- |
| `001-right-panel-extra-surfaces.patch` | The web app's right panel accepts surfaces an embedding app registers (Cupola for Chrome's "Computer"). [Note](../edits/001-right-panel-extra-surfaces.md) |
| `002-welcome-projects-rows.patch` | The welcome page's Projects step shows rows an embedding app registers (Cupola for Chrome's "Import your T3 Code chats"). [Note](../edits/002-welcome-projects-rows.md) |
| `003-claude-chrome-default.patch` | Claude sessions get `--chrome` unless the launch arguments opt out; help text says so. [Note](../edits/003-claude-chrome-default.md) |
| `004-checkpoint-restore-index-lock-retry.patch` | Checkpoint restore retries a Git command that hits the index lock a new worktree's background index swap briefly holds. [Note](../edits/004-checkpoint-restore-index-lock-retry.md) |
