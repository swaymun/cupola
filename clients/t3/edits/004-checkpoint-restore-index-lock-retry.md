# 004-checkpoint-restore-index-lock-retry

**Who needs it:** the host's rewind. `CheckpointRollbackService.taskFolder.test.ts` ("restores a task
folder storage cleanup removed before rewinding it") failed about 1 in 20 under load with
`VcsProcessExitError … restoreCheckpoint … Git's index is locked` (W18-T3-FLAKE-CHECKPOINT).

**Cause (measured):** `createWorktree` refreshes a new worktree's index in a background fiber and swaps
it in by taking `index.lock` for a moment (`GitVcsDriverCore.ts`, `refreshNewWorktreeIndex`). A rewind
that finds the task folder gone recreates the worktree and restores at once, so its `git` can land in
that window and exit 128. The test's `TestClock` covers only the first `create`, not the recreate, so
the swap really runs. The race is real in production: any git call right after a worktree is created.
Instrumented runs showed `bg start` and `lock taken` for the recreated worktree at the failing moment.

**What it changes** (`apps/server/src/vcs/VcsProcess.ts`, +5/-1): the retry capture already has (two
retries, 75 ms apart, only for the transient "unable to create *.lock" and missing-file exits) now also
covers `GitVcsDriver.checkpoints.restoreCheckpoint`, through a new `CHECKPOINT_RESTORE_OPERATION`.

**Why composition could not do it:** the retry lives inside `VcsProcess.run`'s private operation check.

**When it can be dropped:** when upstream retries restore commands on a held index lock, or the swap
stops taking `index.lock`. Worth offering upstream.
