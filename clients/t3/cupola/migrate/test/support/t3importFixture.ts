/**
 * A T3 Code home made by upstream T3 itself: its OrchestratorV2 runs recorded provider sessions
 * (T3's test provider, `orchestration-v2/testkit`, no model calls) against a file-backed
 * `<home>/userdata/statev2.sqlite`, and T3's own project planner (`planProjectCommand`) creates the
 * Projects those threads name. Nothing here writes T3 events by hand, so the importer reads what a
 * real T3 Code would have left on disk.
 *
 * `T3_HOME_VARIANTS` are the recorded sessions: several harnesses, a fork and a helper thread.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  ProjectId,
  type ProviderReplayTranscript,
  type ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import * as EventSink from "t3/src/orchestration-v2/EventSink.ts";
import * as EventStore from "t3/src/orchestration-v2/EventStore.ts";
import { planProjectCommand } from "t3/src/orchestration-v2/ProjectCommands.ts";
import * as ProjectionMaintenance from "t3/src/orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "t3/src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "t3/src/orchestration-v2/ProjectStore.ts";
import { provideDeterministicTestRuntime } from "t3/src/orchestration-v2/testkit/DeterministicRuntime.ts";
import { ORCHESTRATOR_REPLAY_FIXTURES } from "t3/src/orchestration-v2/testkit/fixtures/index.ts";
import { materializeFixtureInput } from "t3/src/orchestration-v2/testkit/fixtures/shared.ts";
import { readReplayFixtureTranscript } from "t3/src/orchestration-v2/testkit/ProviderReplayFixtures.ts";
import {
  type OrchestratorV2ProviderReplayHarness,
  runOrchestratorV2ProviderReplayScenario,
} from "t3/src/orchestration-v2/testkit/ProviderReplayHarness.ts";
import { materializeReplayTranscriptRuntimeInstructions } from "t3/src/orchestration-v2/testkit/ReplayRuntimeInstructions.ts";
import * as ProviderSessionRuntime from "t3/src/persistence/ProviderSessionRuntime.ts";
import * as Sqlite from "t3/src/persistence/Sqlite.ts";
import { ClaudeOrchestratorReplayHarness } from "t3/src/orchestration-v2/Adapters/ClaudeAdapterV2.testkit.ts";
import { CodexOrchestratorReplayHarness } from "t3/src/orchestration-v2/Adapters/CodexAdapterV2.testkit.ts";
import { KiroOrchestratorReplayHarness } from "t3/src/orchestration-v2/Adapters/KiroAdapterV2.testkit.ts";
import { GrokOrchestratorReplayHarness } from "t3/src/orchestration-v2/Adapters/GrokAdapterV2.testkit.ts";
import { AcpRegistryOrchestratorReplayHarness } from "t3/src/orchestration-v2/Adapters/AcpRegistryAdapterV2.testkit.ts";

import * as T3Import from "../../src/t3import.ts";

// provider-testing is not a dependency of this package; its source sits beside T3's server.
import { checkpointWorkspace } from "../../../../upstream/packages/provider-testing/src/replayWorkspace.ts";
import { materializeReplayTranscriptWorkspace } from "../../../../upstream/packages/provider-testing/src/replayTranscript.ts";

export interface T3HomeVariant {
  readonly fixture: string;
  readonly driver: string;
  /** Tells two replays of one recorded session apart (ids and the scenario name). */
  readonly label?: string;
  /**
   * An image the variant's first message carries; its bytes are in the home's attachment folder.
   * The recorded session never saw it, so the replay rejects that frame and T3 records the run
   * as failed: the message and its image are stored as T3 stores any send. Only that message is
   * sent: the recorded session ends at the rejected frame, and since T3 Code v0.1.12 a later
   * message's run is not failed with it but stays `running` (the replay's clock never reaches the
   * point where T3 gives up on the agent), so the scenario would never go idle.
   */
  readonly attachment?: { readonly id: string; readonly name: string; readonly bytes: Uint8Array };
  /** The Project the variant's threads are filed under in the T3 Code home. */
  readonly project: { readonly title: string; readonly workspaceRoot: string };
}

export const FIXTURE_ROOT = "/tmp/cupola-t3import-fixture";

export const T3_HOME_VARIANTS: ReadonlyArray<T3HomeVariant> = [
  {
    fixture: "multi_turn",
    driver: "codex",
    project: { title: "Garden planner", workspaceRoot: `${FIXTURE_ROOT}/garden` },
  },
  {
    fixture: "multi_turn",
    driver: "claudeAgent",
    project: { title: "Recipe box", workspaceRoot: `${FIXTURE_ROOT}/recipes` },
  },
  {
    fixture: "subagent_v2",
    driver: "codex",
    project: { title: "Field notes", workspaceRoot: `${FIXTURE_ROOT}/notes` },
  },
  {
    fixture: "kiro_fork_from_turn",
    driver: "kiro",
    project: { title: "Trail map", workspaceRoot: `${FIXTURE_ROOT}/trails` },
  },
  {
    fixture: "grok_subagent_lineage",
    driver: "grok",
    project: { title: "Bird log", workspaceRoot: `${FIXTURE_ROOT}/birds` },
  },
  {
    fixture: "multi_turn",
    driver: "acpRegistry",
    label: "sketchbook",
    project: { title: "Sketchbook", workspaceRoot: `${FIXTURE_ROOT}/sketchbook` },
    attachment: {
      id: "fixture-garden-sketch",
      name: "garden-sketch.png",
      // The 8-byte PNG signature and an empty IHDR: enough for T3's MIME and size checks.
      bytes: Uint8Array.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
      ]),
    },
  },
];

/** Each driver's harness, as its own `<Driver>ReplayFixtures.integration.test.ts` runs it. */
type ReplayHarness = OrchestratorV2ProviderReplayHarness<ProviderReplayTranscript, Error>;
const asHarness = (harness: object) => harness as unknown as ReplayHarness;

/**
 * Since T3 Code v0.1.11 Codex is told the thread's name, so a recorded Codex session expects the
 * title its own scenario gave the thread ("Replay fixture: <fixture>"). A home's threads are titled
 * after the variant instead; the expected frame is renamed to match, as T3's own
 * CodexReplayFixtures.integration.test.ts does for a transcript borrowed from another scenario.
 */
const renameRecordedThread = (
  transcript: ProviderReplayTranscript,
  recordedScenario: string,
  scenario: string,
): ProviderReplayTranscript => ({
  ...transcript,
  entries: transcript.entries.map((entry) =>
    entry.type === "expect_outbound" &&
    Predicate.isObject(entry.frame) &&
    entry.frame["method"] === "thread/name/set" &&
    Predicate.isObject(entry.frame["params"]) &&
    entry.frame["params"]["name"] === `Replay fixture: ${recordedScenario}`
      ? {
          ...entry,
          frame: { ...entry.frame, params: { ...entry.frame["params"], name: `Replay fixture: ${scenario}` } },
        }
      : entry,
  ),
});

const harnessFor = (
  driver: string,
  transcript: ProviderReplayTranscript,
  workspace: string,
  recordedScenario: string,
  scenario: string,
): { readonly harness: ReplayHarness; readonly transcript: ProviderReplayTranscript } => {
  switch (driver) {
    case "codex":
      return {
        harness: asHarness(CodexOrchestratorReplayHarness),
        transcript: renameRecordedThread(
          materializeReplayTranscriptWorkspace(transcript, workspace),
          recordedScenario,
          scenario,
        ),
      };
    case "claudeAgent":
      return { harness: asHarness(ClaudeOrchestratorReplayHarness), transcript };
    case "kiro":
      return { harness: asHarness(KiroOrchestratorReplayHarness), transcript };
    case "grok":
      return { harness: asHarness(GrokOrchestratorReplayHarness), transcript };
    case "acpRegistry":
      return { harness: asHarness(AcpRegistryOrchestratorReplayHarness), transcript };
    default:
      throw new Error(`no replay harness for ${driver} in t3importFixture.ts`);
  }
};

export interface T3HomeThread {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly variant: string;
}

export interface T3Home {
  readonly home: string;
  /** `<home>/userdata/attachments`: what T3 Code serves attachments from. */
  readonly attachmentsDir: string;
  readonly databasePath: string;
  readonly projects: ReadonlyArray<{
    readonly projectId: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
  }>;
  readonly threads: ReadonlyArray<T3HomeThread>;
}

/** Replays one variant through T3's orchestrator into the home's database. */
const replayVariant = Effect.fn("test.t3home.replayVariant")(function* (
  variant: T3HomeVariant,
  databasePath: string,
  seed: number,
  known: ReadonlySet<ThreadId>,
) {
  const fixture = ORCHESTRATOR_REPLAY_FIXTURES.find((entry) => entry.name === variant.fixture);
  const provider = fixture?.providers.find((entry) => entry.driver === variant.driver);
  if (fixture === undefined || provider === undefined) {
    return yield* Effect.die(`T3 has no replay fixture ${variant.fixture}/${variant.driver}`);
  }
  const recorded = yield* readReplayFixtureTranscript(provider.transcriptFile);
  const runtimeTranscript = materializeReplayTranscriptRuntimeInstructions(recorded, {
    driver: provider.driver,
    model: provider.modelSelection.model,
  });
  const built = fixture.buildInput();
  const attachment = variant.attachment;
  // With an attachment: the steps up to the first message, which carries it (see `attachment`).
  const firstMessage = built.steps.findIndex((step) => step.type === "message");
  const fixtureInput =
    attachment === undefined || firstMessage === -1
      ? built
      : {
          ...built,
          steps: built.steps.slice(0, firstMessage + 1).map((step) =>
            step.type !== "message"
              ? step
              : {
                  ...step,
                  attachments: [
                    {
                      type: "image" as const,
                      id: attachment.id,
                      name: attachment.name,
                      mimeType: "image/png",
                      sizeBytes: attachment.bytes.length,
                    },
                  ],
                },
          ),
        };
  const workspace = yield* checkpointWorkspace(variant.fixture, fixtureInput.workspaceFiles);
  // Each variant draws its ids from its own seed, so two variants never share a thread id.
  const scenarioName = `${variant.label ?? variant.fixture}-${variant.driver}`;
  const { harness, transcript: raw } = harnessFor(
    variant.driver,
    runtimeTranscript,
    workspace,
    variant.fixture,
    scenarioName,
  );
  const transcript = yield* harness.decodeTranscript(raw);
  const materialized = yield* provideDeterministicTestRuntime(
    materializeFixtureInput({
      scenario: scenarioName,
      fixtureInput,
      driver: provider.driver,
      modelSelection: provider.modelSelection,
    }).pipe(Effect.provide(IdAllocator.layer)),
    { randomSeed: seed },
  );
  const result = yield* provideDeterministicTestRuntime(
    runOrchestratorV2ProviderReplayScenario(
      {
        name: `${scenarioName}/${provider.driver}`,
        transcript,
        commands: materialized.commands,
        steps: materialized.steps,
        projectionThreadIds: materialized.projectionThreadIds,
        runtimePolicyOverride: { ...provider.runtimePolicyOverride, cwd: workspace },
      },
      harness,
      {
        databaseLayer: Sqlite.layerFromPath(databasePath).pipe(Layer.provide(NodeServices.layer)),
        ...(provider.runContinuationWorker === true ? { runContinuationWorker: true } : {}),
      },
    ),
    { randomSeed: seed },
  );
  // The replay reads back the whole database; this variant's threads are the ones it created.
  const created = result.domainEvents.flatMap((event) =>
    event.type === "thread.created" && !known.has(event.threadId)
      ? [{ threadId: event.threadId, projectId: event.payload.projectId }]
      : [],
  );
  return created;
}, Effect.scoped);

/** T3's stores on one database file. */
export const t3StoresLayer = (databasePath: string) => {
  const database = Sqlite.layerFromPath(databasePath).pipe(Layer.provide(NodeServices.layer));
  const stores = Layer.mergeAll(
    database,
    EventStore.layer.pipe(Layer.provideMerge(database)),
    ProjectionStore.layer.pipe(Layer.provideMerge(database)),
    ProjectStore.layer.pipe(Layer.provideMerge(database)),
  );
  return Layer.mergeAll(stores, EventSink.layer.pipe(Layer.provide(stores)));
};

/** Creates a Project the way T3's ProjectService does: T3's planner, then the event sink. */
export const createProject = Effect.fn("test.t3home.createProject")(function* (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly at: number;
}) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const commandId = CommandId.make(`fixture:project-create:${input.projectId}`);
  const project = Option.getOrUndefined(yield* projects.get(input.projectId, { includeDeleted: true }));
  const workspaceOwner = Option.getOrUndefined(
    yield* projects.findActiveByWorkspaceRoot(input.workspaceRoot),
  );
  const now = DateTime.makeUnsafe(input.at);
  const planned = planProjectCommand({
    command: {
      type: "project.create",
      commandId,
      projectId: input.projectId,
      title: input.title,
      workspaceRoot: input.workspaceRoot,
    },
    state: { project, workspaceOwner },
    eventId: EventId.make(`fixture:event:${input.projectId}`),
    now,
  });
  if (Result.isFailure(planned)) return yield* Effect.die(planned.failure);
  yield* eventSink.commitProjectCommand({
    commandId,
    projectId: input.projectId,
    commandType: "project.create",
    acceptedAt: now,
    event: planned.success,
  });
});

/** Replays `variants` into the home's database and files the Projects their threads name. */
const replayInto = Effect.fn("test.t3home.replayInto")(function* (
  home: string,
  variants: ReadonlyArray<T3HomeVariant>,
  firstSeed: number,
  known: Set<ThreadId>,
  firstProjectAt: number,
) {
  const databasePath = NodePath.join(home, "userdata", "statev2.sqlite");
  NodeFs.mkdirSync(NodePath.dirname(databasePath), { recursive: true });
  const attachmentsDir = NodePath.join(home, "userdata", "attachments");
  for (const variant of variants) {
    if (variant.attachment === undefined) continue;
    NodeFs.mkdirSync(attachmentsDir, { recursive: true });
    NodeFs.writeFileSync(
      NodePath.join(attachmentsDir, `${variant.attachment.id}.png`),
      variant.attachment.bytes,
    );
  }
  const projects: Array<T3Home["projects"][number]> = [];
  const threads: Array<T3HomeThread> = [];
  let seed = firstSeed;
  for (const variant of variants) {
    const created = yield* replayVariant(variant, databasePath, seed, known);
    seed += 1;
    for (const projectId of new Set(created.map((thread) => thread.projectId))) {
      projects.push({ projectId, ...variant.project });
    }
    for (const thread of created) {
      known.add(thread.threadId);
      threads.push({
        ...thread,
        variant: `${variant.label ?? variant.fixture}/${variant.driver}`,
      });
    }
  }
  yield* Effect.forEach(projects, (project, index) =>
    createProject({ ...project, at: firstProjectAt + index }),
  ).pipe(Effect.provide(t3StoresLayer(databasePath)), Effect.scoped);
  return { home, attachmentsDir, databasePath, projects, threads } satisfies T3Home;
});

const FIRST_SEED = 0x5eed_0001;

/**
 * Builds a T3 Code home (`<home>/userdata/statev2.sqlite`), by default at `<dir>/t3-home` with
 * every variant.
 */
export const buildT3Home = Effect.fn("test.buildT3Home")(function* (
  dir: string,
  options: { readonly home?: string; readonly variants?: ReadonlyArray<T3HomeVariant> } = {},
) {
  const home = options.home ?? NodePath.join(dir, "t3-home");
  return yield* replayInto(home, options.variants ?? T3_HOME_VARIANTS, FIRST_SEED, new Set(), 1_000);
});

/** A chat started in T3 Code after the first import: the second import offers only this one. */
export const LATER_VARIANT: T3HomeVariant = {
  // Its own recorded session: a replay of multi_turn/codex would be the same Codex thread again.
  fixture: "simple",
  driver: "codex",
  label: "later",
  project: { title: "Kitchen garden", workspaceRoot: `${FIXTURE_ROOT}/kitchen` },
};

/**
 * Adds `variants` to a home `buildT3Home` made with `existing` (their threads are already there),
 * as if the person kept using T3 Code. Seeds follow the build's, so no id repeats.
 */
export const extendT3Home = Effect.fn("test.extendT3Home")(function* (
  previous: T3Home,
  variants: ReadonlyArray<T3HomeVariant>,
  existing: number,
) {
  const known = new Set(previous.threads.map((thread) => thread.threadId));
  return yield* replayInto(previous.home, variants, FIRST_SEED + existing, known, 1_000 + existing);
});

/**
 * Prunes the home's event log the way a running T3 Code does (its `DatabaseStorage` calls
 * `ProjectionMaintenanceV2.pruneEventStore` every six hours):
 * the first pass marks the log's head, and a pass at least a day later deletes the events at or
 * below that mark that the projections cover. The day passes on the test clock. Returns what
 * T3 Code deleted.
 */
export const compactT3Home = Effect.fn("test.compactT3Home")(function* (home: T3Home) {
  const maintenance = ProjectionMaintenance.layer.pipe(
    Layer.provide(Sqlite.layerFromPath(home.databasePath).pipe(Layer.provide(NodeServices.layer))),
  );
  const prune = ProjectionMaintenance.ProjectionMaintenanceV2.use((service) => service.pruneEventStore()).pipe(
    Effect.provide(maintenance),
    Effect.scoped,
  );
  const marked = yield* prune;
  yield* TestClock.adjust("25 hours");
  const pruned = yield* prune;
  return { marked, pruned };
});

/** Cupola's store: T3's stores on one file, and the import. */
export const cupolaLayer = (databasePath: string) => {
  const database = Sqlite.layerFromPath(databasePath).pipe(Layer.provide(NodeServices.layer));
  const stores = Layer.mergeAll(
    database,
    EventStore.layer.pipe(Layer.provideMerge(database)),
    ProjectionStore.layer.pipe(Layer.provideMerge(database)),
    ProjectStore.layer.pipe(Layer.provideMerge(database)),
    ProviderSessionRuntime.layer.pipe(Layer.provideMerge(database)),
  );
  const sink = EventSink.layer.pipe(Layer.provide(stores));
  const importer = T3Import.layer.pipe(Layer.provide(Layer.mergeAll(stores, sink, NodeServices.layer)));
  return Layer.mergeAll(stores, sink, importer);
};

/**
 * Makes Cupola's store (a `cupolaLayer`) what the import left before it read T3 Code's
 * projections: the home's Projects and their import records, each thread's surviving events
 * written as they are, and a completed import record per thread. On a pruned home that is finished runs left "running".
 */
export const seedOldImport = Effect.fn("test.seedOldImport")(function* (
  home: Pick<T3Home, "home" | "databasePath">,
) {
  // A memo map of its own: the shared one would hand back Cupola's stores for T3's store layers.
  const t3Code = yield* Layer.buildWithMemoMap(
    t3StoresLayer(home.databasePath),
    yield* Layer.makeMemoMap,
    yield* Scope.Scope,
  );
  const source = yield* Effect.gen(function* () {
    const projects = yield* (yield* ProjectStore.ProjectStoreV2).list();
    const sql = yield* SqlClient.SqlClient;
    const eventStore = yield* EventStore.EventStoreV2;
    const rows = yield* sql<{ readonly thread_id: string; readonly project_id: string }>`
      SELECT thread.thread_id, thread.project_id
      FROM orchestration_v2_projection_threads AS thread
      ORDER BY (
        SELECT MIN(event.sequence) FROM orchestration_events AS event
        WHERE event.aggregate_kind = 'thread' AND event.stream_id = thread.thread_id
      ), thread.thread_id
    `;
    const threads = yield* Effect.forEach(rows, (row) =>
      Stream.runCollect(eventStore.read({ threadId: row.thread_id as ThreadId })).pipe(
        Effect.map((stored) => ({ ...row, events: stored.map((entry) => entry.event) })),
      ),
    );
    return { projects, threads };
  }).pipe(Effect.provide(t3Code));

  const importer = yield* T3Import.T3Import;
  const eventSink = yield* EventSink.EventSinkV2;
  const sql = yield* SqlClient.SqlClient;
  // A run on no home at all: it only creates the import's own tables.
  yield* importer.run({ t3Home: NodePath.join(home.home, "no-such-home") });
  yield* Effect.forEach(source.projects, (project, index) =>
    createProject({
      projectId: project.projectId,
      title: project.title,
      workspaceRoot: project.workspaceRoot,
      at: 2_000 + index,
    }),
  );
  for (const project of source.projects) {
    yield* sql`
      INSERT INTO cupola_t3import_projects (source_project_id, project_id, joined, imported_at)
      VALUES (${project.projectId}, ${project.projectId}, 0, '2026-11-16T00:00:00Z')
    `;
  }
  for (const thread of source.threads) {
    yield* eventSink.write({ events: thread.events });
    yield* sql`
      INSERT INTO cupola_t3import_threads (thread_id, project_id, state, events_written, updated_at)
      VALUES (${thread.thread_id}, ${thread.project_id}, 'completed', ${thread.events.length}, '2026-11-16T00:00:00Z')
    `;
  }
  return { projects: source.projects.length, threads: source.threads.length };
}, Effect.scoped);
