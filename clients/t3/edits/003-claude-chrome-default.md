# 003 Claude in Chrome on by default

**Patch:** `../patches/003-claude-chrome-default.patch`

**Changes:** `makeClaudeQueryOptions` (`ClaudeAdapterV2.ts`) adds `--chrome` to the SDK `extraArgs` unless the Claude
instance's launch arguments already contain `--chrome` or `--no-chrome` (the person's own arguments are kept; `--no-chrome` wins).
The Launch arguments help text and placeholder (`contracts/src/settings.ts`) say Chrome is on and `--no-chrome` turns it off.
A test row set in `ClaudeAdapterV2.test.ts` pins empty, `--chrome --foo` and `--no-chrome`.

**Why not `cupola/`:** the flag has to enter the argv the adapter builds for every Claude session (threads, subagents,
delegate_task children); no export lets a host wrapper change it, and rewriting the saved setting would show the person
arguments they never typed. Setup-token and API-key sign-in disable Chrome inside Claude Code, so passing the flag is harmless.

**Drop when:** upstream defaults `--chrome` itself or exposes a hook for default extra args.
