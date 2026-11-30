# Notes on patches to upstream

One file per patch in `../patches/`, same name with `.md`: what the patch changes, why composing upstream's
exports from `cupola/` could not do it, and how to tell when the patch can be dropped.

| Note | Patch |
| --- | --- |
| [001-right-panel-extra-surfaces.md](001-right-panel-extra-surfaces.md) | The web app's right panel accepts registered extra surfaces (Cupola for Chrome's "Computer") |
| [002-welcome-projects-rows.md](002-welcome-projects-rows.md) | The welcome page's Projects step shows registered rows (Cupola for Chrome's "Import your T3 Code chats") |
| [003-claude-chrome-default.md](003-claude-chrome-default.md) | Claude sessions get `--chrome` unless opted out |
| [004-checkpoint-restore-index-lock-retry.md](004-checkpoint-restore-index-lock-retry.md) | Checkpoint restore retries on a briefly held index lock |
