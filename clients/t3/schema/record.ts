// Records wire fixtures for the phone's decode tests from T3's own test provider.
//
//   node clients/t3/schema/record.ts            replay every fixture, write fixtures/recorded/ and fixtures/generated/
//   node clients/t3/schema/record.ts --check    replay and fail (exit 1) when the committed fixtures differ
//   node clients/t3/schema/record.ts --skip-replay   rewrite only fixtures/generated/ (contract experiments)
//
// T3's test provider is its deterministic provider replay: each fixture under
// upstream/apps/server/src/orchestration-v2/testkit/fixtures/ is a recorded provider session per harness
// (Claude, Codex, Cursor, Grok, Kiro, Muse, OpenCode, Pi, Fx, ACP registry agents). The replay drives
// T3's real OrchestratorV2 with no model calls, exactly as T3's own `*ReplayFixtures.integration.test.ts`
// do. Its results are encoded with the same contract schemas the RPC layer uses, so each file holds the
// JSON the server would put on the socket:
//   Command           every command the fixture dispatched (orchestration.dispatchCommand input)
//   ThreadStreamItem  every stored event as a subscribeThread `event` item, then a `snapshot` of each
//                     thread's final projection and `synchronized`
//   ShellStreamItem   a subscribeShell `snapshot` of the final shell, then a `thread.updated` per thread
//                     (`projects` is empty: the replay creates threads without project rows)
//
// Every variant is replayed, but only a covering subset is committed (all 161 are about 41 MB): variants are
// chosen greedily until every harness, turn item type, event type, command type, stream item kind, runtime
// request kind, run status and permission mode (runtimeMode, interactionMode) that any variant produces is
// in at least one file. fixtures/recorded/INDEX.json lists each file and what it was chosen for. One file,
// read-methods.<variant>.json, holds the other read methods' results for that variant's main thread.
//
// What no replay produces is covered by fixtures/generated/: seeded samples of every member of the phone's
// unions (turn items, events, commands, shell stream items) and of every root, drawn from the same contract
// schemas with Effect's Arbitrary and encoded the same way. They test decoding; they are not product data.
//
// Run-specific values are normalized: random UUIDs are renumbered in order of appearance, the replay's
// temporary workspace becomes /tmp/t3-replay/<fixture>, and times the run made (test clock or wall clock)
// become 2030-01-01 plus their chronological rank. Most variants then rerun byte-identical, but a few replays
// run work concurrently and emit or order events differently from run to run. So a committed recorded file
// is kept (and passes --check) while it is still valid for the current contracts: it names the current
// schema digest and every value decodes with T3's own schema and encodes back unchanged. The committed
// selection (and its INDEX.json) stays while it still covers every feature. Generated samples are seeded and
// compared byte for byte.
import * as FS from "node:fs";
import { createRequire } from "node:module";
import * as OS from "node:os";
import * as Path from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

import { Contracts as C, REPO_DIR, Schema, SCHEMA_DIR, serverEffect, UPSTREAM, upstreamModule } from "./lib/contracts.ts";
import { ROOTS } from "./lib/roots.ts";
import { schemaDigest } from "./generate.ts";

const FIXTURE_DIR = Path.join(SCHEMA_DIR, "fixtures/recorded");
const GENERATED_DIR = Path.join(SCHEMA_DIR, "fixtures/generated");
const TESTKIT = "apps/server/src/orchestration-v2/testkit";
/**
 * A replay takes about a second (three under a fully loaded CPU); one still running after this is stuck. A
 * contract change a replay cannot satisfy can leave it spinning synchronously, so replays run in a worker
 * thread that is replaced when one overruns (the stuck variant is reported as failed). The first start also
 * loads T3's testkit, slower on a cold box.
 */
const REPLAY_TIMEOUT_MS = Number(process.env.T3_SCHEMA_REPLAY_TIMEOUT_MS ?? 60_000);
const ADAPTERS = "apps/server/src/orchestration-v2/Adapters";
/**
 * Variants the phone's tests read by name (apps/native/Tests/WonderPairingTests): always kept, ahead of the
 * covering choice, so a pull that changes which variants cover the features cannot drop one. The first also
 * carries read-methods.<variant>.json. A test that names another recorded file adds it here.
 */
const PINNED = [
  "turn_interrupt.codex.json",
  "grok_auto_blocked_command.grok.json",
  "kiro_supervised_write.kiro.json",
  "opencode2_subagent.opencode.json",
  "proposed_plan.codex.json",
  "simple.pi.json",
  "stop_background_work_after_failed_turn.acpRegistry.json",
  "todo_list.codex.json",
  "web_search.claudeAgent.json",
];

const Effect = await serverEffect("Effect");
const Arbitrary = await serverEffect("Arbitrary");
/** T3's replay testkit: loaded only where replays run (the replay worker). */
async function loadReplay() {
  const [fixtures, replay, shared, runtime, IdAllocator, transcript] = await Promise.all([
    upstreamModule(`${TESTKIT}/fixtures/index.ts`),
    upstreamModule(`${TESTKIT}/ProviderReplayFixtures.ts`),
    upstreamModule(`${TESTKIT}/fixtures/shared.ts`),
    upstreamModule(`${TESTKIT}/DeterministicRuntime.ts`),
    upstreamModule("packages/provider-core/src/server/IdAllocator.ts"),
    upstreamModule("packages/provider-testing/src/replayTranscript.ts"),
  ]);
  return {
    fixtures: fixtures.ORCHESTRATOR_REPLAY_FIXTURES as any[],
    runReplayFixture: replay.runReplayFixture,
    readReplayFixtureTranscript: replay.readReplayFixtureTranscript,
    materializeFixtureInput: shared.materializeFixtureInput,
    provideDeterministicTestRuntime: runtime.provideDeterministicTestRuntime,
    IdAllocator,
    materializeReplayTranscriptWorkspace: transcript.materializeReplayTranscriptWorkspace,
  };
}
type Replay = Awaited<ReturnType<typeof loadReplay>>;

/** As `renameRecordedThread` in T3's CodexReplayFixtures.integration.test.ts (not exported there). */
const renameRecordedThread = (recordedScenario: string, scenario: string) => (transcript: any) => ({
  ...transcript,
  entries: transcript.entries.map((entry: any) =>
    entry.type === "expect_outbound" &&
    entry.frame?.method === "thread/name/set" &&
    entry.frame.params?.name === `Replay fixture: ${recordedScenario}`
      ? { ...entry, frame: { ...entry.frame, params: { ...entry.frame.params, name: `Replay fixture: ${scenario}` } } }
      : entry,
  ),
});

/** How each harness's own ReplayFixtures test file runs a fixture. */
async function harnessFor(replay: Replay, fixture: any, provider: any): Promise<Record<string, unknown>> {
  const adapter = (name: string) => upstreamModule(`${ADAPTERS}/${name}.testkit.ts`);
  const driver: string = provider.driver;
  const transcriptFile: URL = provider.transcriptFile;
  switch (driver) {
    case "claudeAgent":
      return { harness: (await adapter("ClaudeAdapterV2")).ClaudeOrchestratorReplayHarness };
    case "codex":
      return {
        harness: (await adapter("CodexAdapterV2")).CodexOrchestratorReplayHarness,
        materializeWorkspace: (transcript: unknown, workspace: string) =>
          Effect.succeed(replay.materializeReplayTranscriptWorkspace(transcript, workspace)),
        // A transcript borrowed from another scenario names the thread after that scenario's title
        // (CodexReplayFixtures.integration.test.ts, `renameRecordedThread`).
        ...(provider.recordedScenario === undefined
          ? {}
          : { transformTranscript: renameRecordedThread(provider.recordedScenario, fixture.name) }),
      };
    case "cursor":
      return { harness: (await adapter("CursorAdapterV2")).CursorOrchestratorReplayHarness };
    case "fx": {
      // Recorded where fx's snapshot offers no Full access, so a thread set to it runs as T3's
      // RuntimePolicy resolves it there (FxReplayFixtures.integration.test.ts).
      const [policy, fx] = await Promise.all([
        upstreamModule("apps/server/src/orchestration-v2/RuntimePolicy.ts"),
        upstreamModule("packages/provider-fx/src/testing.ts"),
      ]);
      return {
        harness: (await adapter("FxAdapterV2")).FxOrchestratorReplayHarness,
        buildInput: () => {
          const input = fixture.buildInput();
          return {
            ...input,
            runtimeMode: policy.providerRuntimeMode(input.runtimeMode ?? "full-access", fx.FX_SUPPORTED_RUNTIME_MODES),
          };
        },
      };
    }
    case "grok":
      return { harness: (await adapter("GrokAdapterV2")).GrokOrchestratorReplayHarness };
    case "kiro":
      return { harness: (await adapter("KiroAdapterV2")).KiroOrchestratorReplayHarness };
    case "pi":
      return { harness: (await adapter("PiAdapterV2")).PiOrchestratorReplayHarness };
    case "acpRegistry":
      return { harness: (await adapter("AcpRegistryAdapterV2")).AcpRegistryOrchestratorReplayHarness };
    case "muse": {
      const muse = await adapter("MuseAdapterV2");
      return { harness: muse.MuseOrchestratorReplayHarness, materializeWorkspace: muse.materializeMuseReplayWorkspace };
    }
    case "opencode": {
      const v2 = await adapter("OpenCode2AdapterV2");
      const transcript = await Effect.runPromise(replay.readReplayFixtureTranscript(transcriptFile));
      return transcript.protocol === v2.OPENCODE2_HTTP_PROTOCOL
        ? { harness: v2.OpenCode2OrchestratorReplayHarness }
        : { harness: (await adapter("OpenCodeAdapterV2")).OpenCodeOrchestratorReplayHarness };
    }
    default:
      throw new Error(`no replay harness known for driver ${driver}; add it to harnessFor in record.ts`);
  }
}

const encoder = (schema: unknown) => Schema.encodeUnknownSync(Schema.toCodecJson(schema));
const encode = {
  command: encoder(C.OrchestrationV2Command),
  threadItem: encoder(C.OrchestrationV2ThreadStreamItem),
  shellItem: encoder(C.OrchestrationV2ShellStreamItem),
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO_TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z/g;
const RUN_STARTED = Date.now();

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** This machine's temporary directory in the spellings a recorded value can carry. */
function temporaryPrefixes(): string[] {
  const tmp = OS.tmpdir().replace(/\/+$/, "");
  const real = FS.realpathSync(tmp);
  const prefixes = new Set([real, tmp, `/private${tmp}`]);
  return [...prefixes].sort((a, b) => b.length - a.length);
}

/** Makes one variant's JSON independent of this run: IDs, temporary paths and wall-clock times. */
function normalize(text: string, fixture: string): string {
  let out = text;
  for (const prefix of temporaryPrefixes()) {
    const escaped = escapeRegExp(prefix);
    out = out.replace(new RegExp(`${escaped}/t3-orchestrator-v2-[A-Za-z0-9_]+-[A-Za-z0-9]{6}`, "g"), `/tmp/t3-replay/${fixture}`);
    out = out.replace(new RegExp(`${escaped}/`, "g"), "/tmp/");
    // Harnesses that slug the workspace path (Cursor's project directories).
    const slug = prefix.replace(/^\//, "").replace(/[/_.]/g, "-");
    out = out.replace(
      new RegExp(`${escapeRegExp(slug)}-t3-orchestrator-v2-[A-Za-z0-9_-]+?-[A-Za-z0-9]{6}(?=[^A-Za-z0-9]|$)`, "g"),
      `tmp-t3-replay-${fixture}`,
    );
  }
  const ids = new Map<string, string>();
  out = out.replace(UUID, (uuid) => {
    const key = uuid.toLowerCase();
    let replacement = ids.get(key);
    if (replacement === undefined) {
      replacement = `00000000-0000-4000-8000-${String(ids.size + 1).padStart(12, "0")}`;
      ids.set(key, replacement);
    }
    return replacement;
  });
  // Times the run made (the replay's test clock near 1970, or this machine's clock) jitter by a few
  // milliseconds between runs. Each becomes its rank among them: order is kept, the jitter is not.
  const now = Date.now();
  const isRunTime = (at: number) => at < Date.UTC(2000, 0, 1) || (at >= RUN_STARTED - 3_600_000 && at <= now + 3_600_000);
  const runTimes = [...new Set(out.match(ISO_TIME) ?? [])].filter((time) => isRunTime(Date.parse(time)));
  runTimes.sort((a, b) => Date.parse(a) - Date.parse(b) || a.localeCompare(b));
  const rank = new Map(runTimes.map((time, index) => [time, new Date(Date.UTC(2030, 0, 1) + (index + 1) * 1000).toISOString()]));
  out = out.replace(ISO_TIME, (time) => rank.get(time) ?? time);
  return out;
}

async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  const silent = () => {};
  Object.assign(console, { log: silent, info: silent, warn: silent, error: silent, debug: silent });
  try {
    return await run();
  } finally {
    Object.assign(console, saved);
  }
}

interface Recorded {
  /** The variant's file. */
  readonly content: string;
  /** Read-method results for the variant's main thread, kept for one variant only (they repeat it). */
  readonly derived: string;
}

async function recordVariant(replay: Replay, fixture: any, provider: any): Promise<Recorded> {
  const extra = await harnessFor(replay, fixture, provider);
  const result: any = await quietly(() =>
    Effect.runPromise(
      replay.runReplayFixture({ fixtureName: fixture.name, buildInput: fixture.buildInput, driver: provider, ...extra }),
    ),
  );
  const materialized: any = await Effect.runPromise(
    replay
      .materializeFixtureInput({
        scenario: fixture.name,
        fixtureInput: ((extra.buildInput as (() => unknown) | undefined) ?? fixture.buildInput)(),
        driver: provider.driver,
        modelSelection: provider.modelSelection,
      })
      .pipe(Effect.provide(replay.IdAllocator.layer), replay.provideDeterministicTestRuntime),
  );
  const commands = [
    ...materialized.commands,
    ...materialized.steps.filter((step: any) => step.type === "dispatch").map((step: any) => step.command),
  ];
  const threadItems: unknown[] = result.storedEvents.map((stored: any) =>
    encode.threadItem({ kind: "event", sequence: stored.sequence, event: stored.event }),
  );
  const lastSequence = result.storedEvents.at(-1)?.sequence ?? 0;
  for (const projection of result.projections.values()) {
    threadItems.push(encode.threadItem({ kind: "snapshot", snapshotSequence: lastSequence, projection }));
  }
  threadItems.push(encode.threadItem({ kind: "synchronized" }));
  const shell = result.shellSnapshot;
  const shellItems: unknown[] = [
    encode.shellItem({ kind: "snapshot", snapshot: { ...shell, projects: [] } }),
    ...shell.threads.map((thread: any) =>
      encode.shellItem({ kind: "thread.updated", sequence: shell.snapshotSequence, location: "active", thread }),
    ),
    ...shell.archivedThreads.map((thread: any) =>
      encode.shellItem({ kind: "thread.updated", sequence: shell.snapshotSequence, location: "archive", thread }),
    ),
  ];
  const file = {
    fixture: fixture.name,
    driver: provider.driver,
    source: `T3 provider replay ${fixture.name}/${provider.driver} through OrchestratorV2 (clients/t3/schema/record.ts)`,
    schemaDigest: schemaDigest(),
    roots: {
      Command: commands.map((command) => encode.command(command)),
      ThreadStreamItem: threadItems,
      ShellStreamItem: shellItems,
    },
  };
  // What the other read methods return for the same thread, built by the server's own schemas from the
  // final projection: getThreadProjection, launchThread, the HTTP snapshot and history fallbacks, getTurnItem.
  const threadId = materialized.projectionThreadIds[0];
  const projection = result.projections.get(threadId);
  const derived = {
    fixture: fixture.name,
    driver: provider.driver,
    source: `Read-method results for the main thread of ${fixture.name}/${provider.driver}, encoded from its final projection (clients/t3/schema/record.ts)`,
    schemaDigest: schemaDigest(),
    roots: {
      ThreadProjection: [encoder(C.OrchestrationV2ThreadProjection)(projection)],
      ThreadLaunchResult: [
        encoder(C.OrchestrationV2ThreadLaunchResult)({ threadId, projection, resumed: false, sequence: lastSequence }),
      ],
      ThreadBoundedSnapshot: [
        encoder(C.OrchestrationV2ThreadBoundedSnapshot)({
          snapshotSequence: lastSequence,
          projection,
          historyCursor: null,
          hasMoreHistory: false,
          latestLocalTurnOrdinal: null,
        }),
      ],
      ThreadHistoryPage: [
        encoder(C.OrchestrationV2ThreadHistoryPage)({
          snapshotSequence: lastSequence,
          items: projection.visibleTurnItems,
          nextCursor: null,
          hasMoreHistory: false,
        }),
      ],
      GetTurnItemResult: [
        ...projection.turnItems.map((item: unknown) => encoder(C.OrchestrationV2GetTurnItemResult)({ item })),
        encoder(C.OrchestrationV2GetTurnItemResult)({ item: null }),
      ],
    },
  };
  return {
    content: `${normalize(JSON.stringify(file), fixture.name)}\n`,
    derived: `${normalize(JSON.stringify(derived), fixture.name)}\n`,
  };
}

/** What a variant shows the decoder: the selection keeps at least one file per feature. */
function features(file: any): Set<string> {
  const found = new Set<string>([`harness:${file.driver}`]);
  for (const command of file.roots.Command) found.add(`command:${command.type}`);
  for (const item of file.roots.ThreadStreamItem) {
    found.add(`thread-stream:${item.kind}`);
    if (item.kind === "event") found.add(`event:${item.event.type}`);
  }
  for (const item of file.roots.ShellStreamItem) found.add(`shell-stream:${item.kind}`);
  const walk = (value: unknown, key: string): void => {
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry, key);
      return;
    }
    if (value === null || typeof value !== "object") {
      if ((key === "runtimeMode" || key === "interactionMode") && typeof value === "string") found.add(`${key}:${value}`);
      return;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.type === "string" && "ordinal" in record && "status" in record && "threadId" in record) {
      found.add(`turn-item:${record.type}`);
    }
    if ((key === "runtimeRequests" || key === "pendingRuntimeRequest") && typeof record.kind === "string") {
      found.add(`runtime-request:${record.kind}`);
    }
    if (key === "runs" && typeof record.status === "string") found.add(`run-status:${record.status}`);
    for (const [child, entry] of Object.entries(record)) walk(entry, child);
  };
  walk(file.roots, "");
  return found;
}

/**
 * The pinned variants, then a greedy cover: variants that keep every feature any variant has, picking the most
 * new features per byte.
 */
function selectCovering(variants: Map<string, { content: string; features: Set<string> }>) {
  const missing = new Set<string>();
  for (const variant of variants.values()) for (const feature of variant.features) missing.add(feature);
  const all = [...missing].sort();
  const chosen: Array<{ file: string; adds: string[] }> = [];
  for (const file of PINNED) {
    const adds = [...(variants.get(file)?.features ?? [])].filter((feature) => missing.has(feature));
    for (const feature of adds) missing.delete(feature);
    if (variants.has(file)) chosen.push({ file, adds: adds.sort() });
  }
  const names = [...variants.keys()].sort();
  while (missing.size > 0) {
    let best: string | undefined;
    let bestRatio = -1;
    let bestAdds: string[] = [];
    for (const name of names) {
      const adds = [...variants.get(name)!.features].filter((feature) => missing.has(feature));
      if (adds.length === 0) continue;
      const ratio = adds.length / variants.get(name)!.content.length;
      if (ratio > bestRatio) {
        best = name;
        bestRatio = ratio;
        bestAdds = adds;
      }
    }
    for (const feature of bestAdds) missing.delete(feature);
    chosen.push({ file: best!, adds: bestAdds.sort() });
  }
  return { chosen, features: all };
}

/** JSON text cannot carry the lone UTF-16 surrogates Arbitrary draws; make every string well formed. */
function wellFormed(value: unknown): unknown {
  if (typeof value === "string") return value.toWellFormed();
  if (Array.isArray(value)) return value.map(wellFormed);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key.toWellFormed(), wellFormed(entry)]));
  }
  return value;
}

/**
 * `count` values of `schema` from a fixed seed, each encoded for the wire by `encodeValue`.
 *
 * Every filtered field can reject a draw, so a struct with many of them (ServerConfig holds all of
 * ServerSettings) is drawn less often the larger its values are: at v0.1.11 no draw of it passes at
 * size 3 or 4 and one in twenty at size 2. The sizes step down (4, 2, 1, then 0, which always passes)
 * until `count` values exist; the first two steps are the ones every other root has always used.
 */
async function samples(
  schema: any,
  encodeValue: (value: unknown) => unknown,
  count: number,
  seed: number,
  /** False stops after the first two steps, for the roots another fixture covers. */
  stepDown = true,
): Promise<unknown[]> {
  const out: unknown[] = [];
  const sizeAt = (attempt: number) => (attempt < count * 4 ? 4 : attempt < count * 8 ? 2 : attempt < count * 16 ? 1 : 0);
  for (let attempt = 0; out.length < count && attempt < count * (stepDown ? 20 : 8); attempt++) {
    try {
      const [value] = await Effect.runPromise(
        Arbitrary.sampleEffect(Arbitrary.schema(schema), {
          count: 1,
          size: sizeAt(attempt),
          seed: seed * 1000 + attempt,
        }),
      );
      out.push(wellFormed(encodeValue(value)));
    } catch {
      // Filters rejected every draw, or a value only the decode side can hold (an unknown member): draw again.
    }
  }
  return out;
}

/**
 * The unions whose members the phone switches on, sampled member by member and sent the way they cross
 * the wire: a turn item as a getTurnItem result, an event as a subscribeThread event item.
 */
const SAMPLED_UNIONS: ReadonlyArray<{ name: string; union: any; root: string; encode: (value: unknown) => unknown }> = [
  { name: "TurnItem", union: C.OrchestrationV2TurnItem, root: "GetTurnItemResult", encode: (item) => encoder(C.OrchestrationV2GetTurnItemResult)({ item }) },
  {
    name: "DomainEvent",
    union: C.OrchestrationV2DomainEvent,
    root: "ThreadStreamItem",
    encode: (event) => encoder(C.OrchestrationV2ThreadStreamItem)({ kind: "event", sequence: 1, event }),
  },
  { name: "Command", union: C.OrchestrationV2Command, root: "Command", encode: encoder(C.OrchestrationV2Command) },
  { name: "ShellStreamItem", union: C.OrchestrationV2ShellStreamItem, root: "ShellStreamItem", encode: encoder(C.OrchestrationV2ShellStreamItem) },
];

/** Projection wrappers defeat Arbitrary's filters; the recorded read-methods file covers them. */
const COVERED_BY_READ_METHODS = new Set([
  "ThreadProjection",
  "ThreadLaunchResult",
  "ThreadBoundedSnapshot",
  "ThreadHistoryPage",
  "GetTurnItemResult",
]);

/** Members and roots Arbitrary could not draw a value for (the run fails on them). */
const unsampled: string[] = [];

async function generatedFixtures(): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const digest = schemaDigest();
  let seed = 1;
  for (const { name, union, root, encode: encodeMember } of SAMPLED_UNIONS) {
    const values: unknown[] = [];
    for (const [index, member] of union.members.entries()) {
      const drawn = await samples(member, encodeMember, 2, seed++);
      if (drawn.length === 0) unsampled.push(`${name} member ${index + 1}`);
      values.push(...drawn);
    }
    const source = `Effect Arbitrary samples of every ${name} member from T3's contracts, as ${root} values (clients/t3/schema/record.ts)`;
    files.set(`${name}.members.json`, `${JSON.stringify({ source, schemaDigest: digest, roots: { [root]: values } })}\n`);
  }
  const roots: Record<string, unknown[]> = {};
  for (const root of ROOTS) {
    const covered = COVERED_BY_READ_METHODS.has(root.name);
    roots[root.name] = await samples(root.schema, encoder(root.schema), 3, seed++, !covered);
    if (roots[root.name]!.length === 0 && !covered) unsampled.push(`root ${root.name}`);
  }
  const source = "Effect Arbitrary samples of every root from T3's contracts (clients/t3/schema/record.ts)";
  files.set("roots.json", `${JSON.stringify({ source, schemaDigest: digest, roots })}\n`);
  return files;
}

const rootCodecs = new Map(ROOTS.map((root) => [root.name, Schema.toCodecJson(root.schema)]));

/** Canonical JSON (sorted keys), to compare a value with its re-encoding. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Whether a fixture file is still valid wire JSON for the current contracts: it names the current schema
 * digest, and every value decodes with its root's contract schema and encodes back to the same JSON.
 * Returns the first problem, or undefined.
 */
function staleness(content: string): string | undefined {
  const file = JSON.parse(content);
  if (file.schemaDigest !== schemaDigest()) return "recorded against another schema digest";
  for (const [root, values] of Object.entries(file.roots as Record<string, unknown[]>)) {
    const codec = rootCodecs.get(root);
    if (codec === undefined) return `root ${root} is no longer documented`;
    for (const [index, value] of values.entries()) {
      try {
        const again = Schema.encodeUnknownSync(codec)(Schema.decodeUnknownSync(codec)(structuredClone(value)));
        if (canonicalJson(again) !== canonicalJson(value)) return `${root}[${index}] does not survive the current contracts unchanged`;
      } catch (error) {
        return `${root}[${index}] no longer decodes: ${String((error as Error).message).split("\n")[0]}`;
      }
    }
  }
  return undefined;
}

interface Outcome {
  drift: number;
}

function report(check: boolean, outcome: Outcome, kind: string, path: string) {
  if (!check) return;
  outcome.drift++;
  console.error(`${kind} ${Path.relative(REPO_DIR, path)}`);
}

/** Judges a committed file instead of comparing it byte for byte: the problem with it, or undefined. */
type Validator = (current: string) => string | undefined;

/**
 * Writes `files` into `directory`, or with --check reports where they differ, then removes (reports) files no
 * longer produced. Files with a validator are not compared byte for byte: a committed one stays while its
 * validator accepts it (a few replays order concurrent events differently run to run, so a recorded file and
 * the index built from this run's replays can differ from the committed ones without anything being stale).
 */
function sync(
  directory: string,
  files: Map<string, string>,
  check: boolean,
  outcome: Outcome,
  validators: Map<string, Validator>,
) {
  for (const [name, content] of files) {
    const path = Path.join(directory, name);
    const current = FS.existsSync(path) ? FS.readFileSync(path, "utf8") : undefined;
    if (current === content) continue;
    const validate = validators.get(name);
    if (current !== undefined && validate !== undefined) {
      const problem = validate(current);
      if (problem === undefined) continue;
      if (check) console.error(`  ${name}: ${problem}`);
    }
    report(check, outcome, current === undefined ? "MISSING" : "DRIFT", path);
    if (!check) {
      FS.mkdirSync(directory, { recursive: true });
      FS.writeFileSync(path, content);
    }
  }
  for (const name of FS.existsSync(directory) ? FS.readdirSync(directory) : []) {
    if (files.has(name)) continue;
    report(check, outcome, "STALE", Path.join(directory, name));
    if (!check) FS.rmSync(Path.join(directory, name));
  }
}

/** A committed recorded file's features while it is still valid for the current contracts, else none. */
function committedFeatures(file: string): Set<string> {
  const path = Path.join(FIXTURE_DIR, file);
  if (!FS.existsSync(path)) return new Set();
  const content = FS.readFileSync(path, "utf8");
  return staleness(content) === undefined ? features(JSON.parse(content)) : new Set();
}

/**
 * The committed selection, while every file still replays, every pinned variant is in it and together they
 * still cover every feature. A
 * kept file is credited with what this run's replay of it shows and what its committed copy shows.
 */
function keptSelection(variants: Map<string, { features: Set<string> }>, all: string[]): string[] | undefined {
  const path = Path.join(FIXTURE_DIR, "INDEX.json");
  if (!FS.existsSync(path)) return undefined;
  const files: string[] = (JSON.parse(FS.readFileSync(path, "utf8")).files ?? []).map((entry: { file: string }) => entry.file);
  if (files.length === 0 || !files.every((file) => variants.has(file))) return undefined;
  if (!PINNED.every((file) => files.includes(file))) return undefined;
  const covered = new Set(files.flatMap((file) => [...variants.get(file)!.features, ...committedFeatures(file)]));
  return all.every((feature) => covered.has(feature)) ? files : undefined;
}

type WorkerMessage =
  | { readonly type: "start"; readonly index: number; readonly name: string }
  | { readonly type: "recorded"; readonly index: number; readonly name: string; readonly content: string; readonly derived: string }
  | { readonly type: "failed"; readonly index: number; readonly name: string; readonly error: string }
  | { readonly type: "done" };

// The replay worker: replays variants from `workerData.from` on and posts each result.
if (!isMainThread && workerData?.role === "replay") {
  const replay = await loadReplay();
  const all = replay.fixtures.flatMap((fixture) => fixture.providers.map((provider: any) => ({ fixture, provider })));
  const post = (message: WorkerMessage) => parentPort!.postMessage(message);
  for (let index = workerData.from as number; index < all.length; index++) {
    const { fixture, provider } = all[index]!;
    const name = `${fixture.name}.${provider.driver}.json`;
    post({ type: "start", index, name });
    try {
      const { content, derived } = await recordVariant(replay, fixture, provider);
      post({ type: "recorded", index, name, content, derived });
    } catch (error) {
      post({ type: "failed", index, name, error: String((error as Error)?.message ?? error).split("\n")[0]! });
    }
  }
  post({ type: "done" });
}

/**
 * Loads, in the main thread, the native add-on T3's testkit loads in the replay worker. Importing the testkit
 * pulls in WorkspaceSearchIndex.ts, which requires @ff-labs/fff-node at module load, which loads ffi-rs (a Rust
 * napi add-on). When a worker ends, Node dlcloses the add-ons it loaded; on Linux that unmaps ffi-rs while a
 * thread-specific-data destructor it registered is still pending, and the worker thread then exits through
 * that destructor into unmapped memory (SIGSEGV, exit 139, in __nptl_deallocate_tsd). macOS does not unmap
 * the image, so it never showed there. Held open here, the worker's dlclose only drops a reference.
 */
function pinWorkerAddons(): void {
  createRequire(Path.join(UPSTREAM, "apps/server/src/workspace/WorkspaceSearchIndex.ts"))("@ff-labs/fff-node");
}

/** Replays every variant in a worker; a variant that overruns REPLAY_TIMEOUT_MS fails and the rest go on. */
async function replayAll(): Promise<{ variants: Map<string, { content: string; derived: string }>; failures: string[] }> {
  pinWorkerAddons();
  const variants = new Map<string, { content: string; derived: string }>();
  const failures: string[] = [];
  let from = 0;
  for (;;) {
    const outcome = await new Promise<{ next: number } | "done">((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { role: "replay", from } });
      let current = { index: from, name: "(loading T3's replay testkit)" };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          failures.push(`${current.name}: still running after ${REPLAY_TIMEOUT_MS} ms; stopped`);
          void worker.terminate();
          resolve({ next: current.index + 1 });
        }, REPLAY_TIMEOUT_MS);
      };
      arm();
      worker.on("message", (message: WorkerMessage) => {
        if (message.type === "start") {
          current = message;
          if (process.env.T3_SCHEMA_RECORD_VERBOSE) process.stderr.write(`replaying ${message.name}\n`);
          arm();
        } else if (message.type === "recorded") {
          variants.set(message.name, { content: message.content, derived: message.derived });
        } else if (message.type === "failed") {
          failures.push(`${message.name}: ${message.error}`);
        } else {
          clearTimeout(timer);
          void worker.terminate();
          resolve("done");
        }
      });
      worker.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    if (outcome === "done") return { variants, failures };
    from = outcome.next;
  }
}

if (isMainThread && import.meta.main && process.argv.includes("--skip-replay")) {
  // For contract experiments: rewrite only the seeded samples (seconds), leaving recorded fixtures alone.
  const outcome: Outcome = { drift: 0 };
  sync(GENERATED_DIR, await generatedFixtures(), process.argv.includes("--check"), outcome, new Map());
  for (const missing of unsampled) console.error(`UNSAMPLED ${missing}: Effect's Arbitrary drew no value`);
  console.log(`generated samples ${outcome.drift > 0 ? "stale" : "written"}; recorded fixtures not replayed`);
  process.exit(outcome.drift > 0 || unsampled.length > 0 ? 1 : 0);
}

if (isMainThread && import.meta.main && !process.argv.includes("--skip-replay")) {
  const check = process.argv.includes("--check");
  const started = Date.now();
  const replayed = await replayAll();
  const failures = replayed.failures;
  const variants = new Map<string, { content: string; derived: string; features: Set<string> }>();
  for (const [name, { content, derived }] of replayed.variants) {
    variants.set(name, { content, derived, features: features(JSON.parse(content)) });
  }
  const selected = selectCovering(variants);
  const kept = keptSelection(variants, selected.features);
  // Each kept file is credited with the features it adds, in order.
  const chosen = (kept ?? selected.chosen.map((entry) => entry.file)).reduce<Array<{ file: string; adds: string[] }>>(
    (list, file) => {
      const before = new Set(list.flatMap((entry) => entry.adds));
      list.push({ file, adds: [...variants.get(file)!.features].filter((feature) => !before.has(feature)).sort() });
      return list;
    },
    [],
  );
  const recorded = new Map<string, string>();
  for (const { file } of chosen) recorded.set(file, variants.get(file)!.content);
  const carrier = chosen[0]!.file;
  recorded.set(`read-methods.${carrier}`, variants.get(carrier)!.derived);
  const index = {
    comment:
      "GENERATED by clients/t3/schema/record.ts: the replayed variants kept as fixtures, and what each was chosen " +
      "for. A feature is a harness, turn item type, event type, command type, stream item kind, runtime request " +
      "kind, run status or permission mode that some replay produced.",
    replayed: variants.size,
    kept: chosen.length,
    readMethods: `read-methods.${carrier}`,
    features: selected.features,
    files: chosen,
  };
  recorded.set("INDEX.json", `${JSON.stringify(index, null, 2)}\n`);
  const outcome: Outcome = { drift: 0 };
  const validators = new Map<string, Validator>(
    [...recorded.keys()].filter((name) => name !== "INDEX.json").map((name) => [name, staleness]),
  );
  // The index names the selection; its counts and per-file credits come from this run's replays. While the
  // committed selection still stands (kept) the committed index stays.
  validators.set("INDEX.json", () =>
    kept === undefined ? "the committed selection no longer replays or no longer covers every feature" : undefined,
  );
  sync(FIXTURE_DIR, recorded, check, outcome, validators);
  sync(GENERATED_DIR, await generatedFixtures(), check, outcome, new Map());
  const bytes = [...recorded.values()].reduce((sum, content) => sum + content.length, 0);
  console.log(
    `replayed ${variants.size} variants in ${Math.round((Date.now() - started) / 1000)}s; kept ${chosen.length} ` +
      `covering ${selected.features.length} features (${Math.round(bytes / 1024)} KiB)`,
  );
  for (const failure of failures) console.error(`FAILED ${failure}`);
  const unpinned = PINNED.filter((file) => !variants.has(file));
  for (const file of unpinned) {
    console.error(
      `PINNED ${file}: T3 no longer replays it. Point the phone test that reads it ` +
        "(apps/native/Tests/WonderPairingTests) at a variant that does, then update PINNED in record.ts.",
    );
  }
  for (const missing of unsampled) console.error(`UNSAMPLED ${missing}: Effect's Arbitrary drew no value`);
  if (outcome.drift > 0) {
    console.error(
      "clients/t3/schema: fixtures are stale. Run `node clients/t3/schema/record.ts`, then `swift test --filter T3Contracts`.",
    );
  }
  process.exit(outcome.drift > 0 || failures.length > 0 || unsampled.length > 0 || unpinned.length > 0 ? 1 : 0);
}
