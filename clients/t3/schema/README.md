# T3's protocol for the phone: JSON Schema, fixtures and the Swift port

The phone speaks T3's orchestration protocol. This directory turns the fork's own contracts
(`upstream/packages/contracts`) into what the phone needs, and proves the phone decodes what the server sends.

| Path | What it is |
| --- | --- |
| `generate.ts` | Writes `t3-contracts.schema.json` and the Swift port `apps/native/Sources/WonderPairing/T3Contracts/T3Contracts.generated.swift`. `--check` fails on drift. |
| `record.ts` | Replays T3's test-provider fixtures and writes `fixtures/`. `--check` fails when the committed fixtures are no longer valid for the contracts. |
| `wire-diff.py`, `rpc-shapes.ts` | After a T3 pull: what changed on the phone's wire. `wire-diff.py <old schema> [new]` compares two versions of `t3-contracts.schema.json` (or two `rpc-shapes.ts` dumps of every request tag in the phone's allow-list) and labels each change `BREAKS-READ`, `BREAKS-SEND`, `swift-rename` or `additive`. |
| `lib/roots.ts` | The roots: what the phone reads and sends, and over which RPC method. Add a root here. |
| `lib/jsonSchema.ts`, `lib/swift.ts` | The JSON Schema document and the Swift emitter. |
| `t3-contracts.schema.json` | Generated. JSON Schema (draft 2020-12) of every root. |
| `fixtures/recorded/` | Generated. Wire JSON from T3's provider replays; `INDEX.json` says which variant covers what. |
| `fixtures/generated/` | Generated. Seeded samples of every turn item, event, command and shell stream item, and of every root. |

## Run it

With the fork's pinned Node, after `pnpm install` in `clients/t3` (see `clients/t3/README.md`):

    source clients/t3/scripts/toolchain.sh && t3_use_toolchain clients/t3/toolchain.json
    node clients/t3/schema/generate.ts          # JSON Schema + Swift (a second)
    node clients/t3/schema/record.ts            # fixtures (about a minute and a half: 160 replays)
    (cd apps/native && swift test --filter T3Contracts)

After pulling a newer T3, run all three. `generate.ts --check` and `record.ts --check` change nothing and exit 1
when a file is stale; the Swift tests fail with a message that names these commands.

## What the generator does

`generate.ts` asks Effect Schema for the JSON Schema of each root (`Schema.toJsonSchemaDocument`). Effect
inlines everything, so every nested schema that equals an exported contract (or a member of an exported tagged
union, named `<Union><Tag>`, such as `TurnItemUserMessage`) moves to `$defs` under that name. Nothing else is
changed. The Swift port is generated from that document:

| JSON Schema | Swift |
| --- | --- |
| object | `struct`, `Codable, Sendable, Equatable`. Required fields are non-optional; optional or nullable ones are `T?`. Unknown keys are ignored, so a newer server's added fields still decode. |
| choice of strings | `enum` with a case per value and `unknown(String)` (`runtimeMode`, `interactionMode`, statuses, kinds). |
| union tagged by a literal (`type`, `kind`, `_tag`, ...) | `indirect enum` with a case per member and `unknown(<tag>:json:)`. A known tag with a broken shape is a decode error; an unknown tag is `unknown`, kept as `T3JSON`. Members sharing a tag are tried in order. A member T3 declares for any other tag with fields of its own (`ChatUnknownAttachment`) is the case `other`; one that only names the tag stays `unknown`. |
| other union | `indirect enum` tried in order, then `unknown(T3JSON)`. |
| `Schema.Unknown`, maps | `T3JSON`, `[String: T]`. |

Dates stay ISO strings. `T3ContractRoots.types` maps each root name to its Swift type; `T3ContractsInfo`
names the T3 version and the schema's SHA-256, which every fixture records too.

The roots (`lib/roots.ts`) are the shell and thread subscriptions and their snapshot, history and turn item
reads, launchThread, the ~56 orchestration commands and their inputs, and `server.getConfig` /
`subscribeServerConfig` (the harnesses, models and their status, for the new-chat agent picker).

Every turn item type (26 at v0.1.12: `feedback_request` is new; 25 through v0.1.11), every domain event, all 56 command
types and both permission settings (`runtimeMode`: approval-required, auto-accept-edits, auto, full-access;
`interactionMode`: default, plan) are in the port. Harness identity is an open string (`ProviderDriverKind`,
`providerInstanceId`), so any ACP agent T3 runs is representable.

## Where the fixtures come from

T3's test provider is its deterministic provider replay: recorded provider sessions under
`upstream/apps/server/src/orchestration-v2/testkit/fixtures/`, one per harness (Claude, Codex, Cursor, Fx, Grok,
Kiro, Muse, OpenCode, Pi, ACP registry). `record.ts` runs every one (160 variants at v0.1.10) through T3's real
OrchestratorV2, exactly as T3's own `*ReplayFixtures.integration.test.ts` do, with no model calls, and encodes the
results with the contract schemas the RPC layer uses:

- `Command`: every command the fixture dispatched;
- `ThreadStreamItem`: every stored event as a `subscribeThread` event item, a `snapshot` per thread, `synchronized`;
- `ShellStreamItem`: a `subscribeShell` snapshot and a `thread.updated` per thread (no project rows: the replay
  creates none);
- `read-methods.<variant>.json`: getThreadProjection, launchThread, the HTTP snapshot and history fallbacks and
  getTurnItem for one variant's main thread, encoded from its final projection.

All 160 come to 41 MB, so a covering subset is kept: the fewest bytes that still include every harness, turn
item type, event type, command type, stream item kind, runtime request kind, run status and permission mode
any replay produces (`INDEX.json`). The variants the phone's tests read by name are pinned (`PINNED` in
`record.ts`) and kept ahead of that choice, so a pull cannot drop one. Replays produce 20 of the 26 turn item types and 8 command types; the
generated samples cover the rest. IDs, the temporary workspace path and run times are normalized. A few
replays order concurrent events differently from run to run, so a committed recorded file stays while it is
still valid for the current contracts (decodes and re-encodes unchanged with T3's schema).

## Limits

- The phone does not send `acceptCompactIds`, so the port documents the plain form of
  `subscribeThread` items and snapshots, not the ID-table form.
- Arbitrary samples are schema-valid noise: they test decoding, they are not product data.
- RPC framing (requests, `Chunk`, `Exit`, `Ack`) is T3-IOS-RPC's; this directory is the payloads.
