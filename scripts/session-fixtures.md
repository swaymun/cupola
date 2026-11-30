# Synthetic Project thread fixtures

`generate-session-fixtures.py` measures local session **shapes**, then replaces
all content with deterministic todo-project text. It never imports a real thread,
writes a database, starts a runtime, sends a message, executes a tool, or accesses
a model. This is the offline fixture producer; it does not install fixtures into
the app or implement the live nightly runner.

Use Python with `jsonschema` installed and Node (on the owner Mac, `python3.12`):

```sh
python3.12 scripts/test-session-fixtures.py
python3.12 scripts/generate-session-fixtures.py
```

The default writes `.local/session-fixtures/codex.json` and `claude.json`, each
with 320 turns. `--turns 600 --seed 47` creates a longer repeatable history.
`--chunk-chars 0` disables modeled text chunking. Identical profile, options and
runtime projection source produce identical output. Generated bundles stay
private under `.local/`; commit the compact shape profile, not large replay JSON.

To remeasure this Mac's logs:

```sh
python3.12 scripts/generate-session-fixtures.py --sample
```

Sampling reads `~/.codex/sessions` and `~/.claude/projects`; override with
`--codex-root` and `--claude-root` for a wholly synthetic source. It selects up to
24 files per provider: recent files, large files, and a spread of sorted paths.
Each read stops at 4 MiB; the partial final record and final incomplete turn are
discarded. The profile retains up to 48 complete turn templates, each capped at
96 items. Text/result lengths cap at 65,536 characters and individual gaps/call
durations at one hour. `--sessions` (3–60) and `--bytes-per-session` (1 KiB–8 MiB)
change the sampling bounds. These are bounded convenience samples, **not** an
unbiased population measurement. Active logs may change between samples.

The checked-in profile records 23 Codex and 22 Claude sampled files. No token
stream records were observed. It contains only fixed item-kind/phase enums,
integer counts and measurements, and a result-error flag. Each shape row is:

```text
[kind, textOrArgumentChars, resultChars, gapFromPreviousItemMs,
 callDurationMs, resultFailed, phase]
```

`resultFailed: null` means no paired result was present in the bounded source;
the generated tool is a settled failure, never a fabricated observed success.
Late results are paired with their original call even after a newer user turn.
Unknown tool names map to the reviewed generic tool category; no source name,
argument, text, session ID, timestamp, directory or filename enters the profile.
Reasoning contributes an empty Codex marker; private reasoning is never copied.
Claude thinking is not sampled yet, although the runtime now projects each
finished thinking block as a reasoning row like Codex's.

## Integration boundary

Each bundle contains:

- `threadRead`: the actual `thread/read` result shape, with hundreds of turns.
  Codex uses the checked-in `0.162.0-alpha.17.2` experimental schema. Claude uses
  its own `thread/read` shape and `source: "sdk"`
  envelope; Codex-only required fields are not invented for Claude.
- `replay`: `{atMs, direction, message}` records in timestamp order. `message`
  is the normal App Server notification, server request, or client response.
  Feed server records into the existing runtime event boundary and client
  records into the pending-request response path. No retired conversation
  adapters or database fixture rows are produced.
- `project`: synthetic Project metadata. `/fixture/todo` is a placeholder;
  the Diagnostics adapter must bind it to its owned workspace.
- `assets`: generated PNG/text bytes with MIME type, size and SHA-256. Decode
  and verify them through the ordinary attachment admission path before display;
  localImage/mention inputs alone do not establish host-authenticated previews.
- `provenance`: sampled shape, authored coverage and modeled timing distinctions.

`project-claude-fixtures.mjs` constructs only synthetic SDK blocks and passes
them through the real `TurnProjection`
(`services/claude-runtime/projection.mjs`). It does not import the SDK, create a
session or start a runtime. Its referenced subagent child is an inert identifier, with no
child transcript or session created. The replay host below supplies authored
child details if a scenario opens them. Codex subagent calls likewise contain a
synthetic child reference. This script does not invent a paging protocol.

The sampled item starts and paired tool durations retain their relative timing,
including overlapping calls. Text records in these logs are completed messages,
not token traces. Modeled chunks fit inside the preceding observed gap, at most
35 ms apart; a zero gap yields simultaneous chunks. `--chunk-chars 0` retains
whole-message delivery. This data cannot establish actual token latency. The
future live fixture runner is responsible for that measurement.

Every 32nd turn adds **authored** rare coverage: plans, commands, edits, tools,
subagents, a long Markdown/code/table reply, image/file inputs, and approvals.
Failed/interrupted turns and Codex retry notifications are authored, too. These
additions are identified in provenance and are not claimed as sampled frequencies.
The fixture covers the runtime-supported types for each provider; for example,
Claude exposes ordinary non-shell tools as MCP items, not Codex web-search items.

## Verification and privacy

Before publishing either bundle, the generator checks both bundles in full:

- Codex history and notification payloads against the owning pinned JSON schema.
  That schema does not define server approval parameters; those are checked for
  active-item ownership and matched responses, and use the existing supported
  command/file approval shapes. This is not an independent full approval schema.
- Stable item IDs, ordered time, paired approvals, settled turn/item lifecycles,
  exact streaming-text reconstruction and identical replay/history items.
- Sensitive values and output filenames: credentials, tokens, API keys, email,
  phone numbers, home paths, IP/host names and Tailscale addresses. Asset encodings
  and hashes are exempt only when they match the exact generated fixture assets.
  The scanner is a pattern guard; the stronger privacy boundary is that sampling
  retains only reviewed enums and bounded numbers, and generation synthesizes all
  strings. Tests use entirely fictional sensitive sentinels.

The default output is not an app resource and cannot enter a Release binary.
A future Diagnostics integration must maintain the existing Release exclusion
guards. No simulator, paired-host or real-model behavior is established here.

## Replay through the runtime transport

`scripts/replay-session-fixture.py`
accepts only a privacy-scanned, schema-validated generated bundle. It never reads
raw provider sessions, writes Cupola rows, executes recorded commands, starts a
model, or touches the owner's provider home. Each preparation requires a new
private directory under `.local/`; a prepared launcher can be reused. Preparation
runs the full schema/privacy/lifecycle checks and records the exact bundle SHA-256.
Runtime startup verifies that digest before parsing. Repeating the full schema
walk during startup exceeded the provider handshake deadline on large Claude
fixtures; the digest keeps modified bytes from entering a previously validated run.

### Prepare a replay runtime

```sh
python3.12 scripts/replay-session-fixture.py \
  --bundle .local/session-fixtures/codex.json \
  --output .local/session-replay/codex-original --history-turns 256
```

The printed launcher speaks JSONL over stdin/stdout: start it as
`replay-runtime app-server --stdio`. For
Claude, prepare `claude.json` the same way and start it as
`replay-runtime --state-dir DIR`
(`clients/t3/cupola/migrate/test/fixtures/build-session-fixtures.py` starts both this way). This is a
**synthetic runtime**, including its version/schema and code-mode test handshake;
it establishes no installed-provider availability or model behavior.

The host serves the real `thread/list`, `thread/read`, `thread/resume`,
`thread/turns/list`, and `thread/items/list` methods. Codex paging supports
ascending and descending pages, `notLoaded` turns, item anchors, and reverse cursors. Codex
cursors are scoped to their thread/turn/filter and kept in a bounded process-local
cache. Claude pages newest turns first, items ordered within each
turn, opaque cursors invalidated by changed content, and no reverse/item anchors.
Unknown threads, unsupported operations and arbitrary sends fail closed.

`--history-turns 256` exposes the first 256 turns and reserves the remainder for
replay. Omit it for a read-only history with all turns. Each `turn/start` must
use the `threadId` written in `config.json` and exactly this fixture-only input:

```json
[{"type":"text","text":"Replay the next recorded turn."}]
```

The host maps authored thread/session placeholders to deterministic UUIDs and
Claude runtime IDs to `claude-<uuid>`, preserving the separate native session ID.
A sent
`clientUserMessageId` is retained on the replayed user item for receipt correlation.

A start returns the next recorded turn ID and sends its events through the usual
notification/server-request transport. Its relative event offsets are unchanged
at the default `--speed 1`; inter-turn human idle time is excluded because the
caller explicitly starts each turn. Completed-message chunk timing remains
modeled as described above. Approval records are sent to the client and the host
waits for its actual matching response. It never answers for the client. A
missing answer times out after 30 seconds; a different decision or exact-turn
interrupt settles the replay as interrupted, never as the recorded success.
Delays from late approval answers extend subsequent delivery. No output command
or patch is executed.

An authored child transcript supplies the generator's `fixture-child` reference
with an exact parent/cwd and native spawn metadata. Claude additionally exposes
its `thread/backgroundTasks/list` and `thread/backgroundTask/read`
shapes. This small child is authored coverage, not a measured child transcript.
PNG/text assets are decoded to the prepared workspace only after the producer's
MIME/byte-size/SHA-256 checks. Exact `/fixture/todo` paths are rebound to that
workspace. The replay process does not invent `wonderArtifact` records.

`--speed 10000` prepares an accelerated fixture; the default replay keeps original
offsets, and accelerated results are never a latency baseline. The replay host's own tests:

```sh
python3.12 scripts/test-replay-session-fixture.py
```

## Provider replay goldens

`scripts/provider-replay-goldens.py` replays scrubbed recordings of real Claude
Code, Codex, OpenCode and Cursor sessions and diffs each timeline against a
committed `*.golden.json` (`tests/fixtures/provider-replay/<provider>/`). No
model, recorded command or provider home is touched.

```sh
scripts/provider-replay-goldens.py            # replay all; exit 1 on drift or a leaked pattern
scripts/provider-replay-goldens.py --update   # after reviewing an intended change
scripts/provider-replay-goldens.py scrub codex ~/.codex/sessions/.../rollout-*.jsonl \
  tests/fixtures/provider-replay/codex/new.fixture.jsonl
```

`scrub` rebuilds the log from allowlisted fields: every string becomes a
numbered placeholder, ids and times are renumbered (offsets from a fixed epoch),
unknown/MCP tool names become `tool-N`, tool input keeps only short key names
with placeholder values, and paths become `/fixture/work/file-N`. It refuses to
write if any source string with spaces, digits, capitals or punctuation (8+
chars) survives or a private pattern (home paths, email, tokens, IPs, hostnames)
matches; replay re-scans the committed fixtures. OpenCode's source is
`opencode.db:<session id>`; Cursor's is a chat's `store.db`.

Claude replays through the host's own `nativeTurns` projection
(`scripts/claude-native-turns.mjs`). Codex, OpenCode and Cursor use this
script's normalizer: the host receives those through their runtimes, so the
goldens pin the recorded shapes (message, reasoning, tool, abort) rather than
host code. A provider with no fixture prints `MISSING` with its reason.
