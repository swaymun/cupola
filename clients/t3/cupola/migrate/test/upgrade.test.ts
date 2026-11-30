// @effect-diagnostics nodeBuiltinImport:off
/**
 * The whole upgrade: the runner with the chat half as its `UpgradeHistory` (src/Upgrade.ts), so one
 * start moves the tables and then the chats.
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { afterAll, assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectStore from "t3/src/orchestration-v2/ProjectStore.ts";
import * as ProjectionReplay from "t3/src/orchestration-v2/testkit/ProjectionReplay.ts";

import type { RuntimeLaunches } from "../src/ProviderHistory.ts";
import { estimateNeed, gigabytes, PROVIDER_FACTOR, RESERVE_BYTES } from "../src/DiskSpace.ts";
import { LOCK_FILE, runUpgrade } from "../src/runner.ts";
import { claudeHistoryRuntime, discoverLaunches } from "../src/RuntimeDiscovery.ts";
import { layerHistoryT3 } from "../src/Upgrade.ts";
import { childEnv, rowsOf, removeScratch, scratch } from "./runnerFixture.ts";
import { PROGRESS_PREFIX, REPORT_PREFIX } from "./runnerReport.ts";
import { compareItems, launchesFor, layerStores, readMigratedItems, runtimeScript } from "./support/harness.ts";
import { buildOldStore, oldStoreDigest } from "./support/oldStoreFixture.ts";

const CHILD = NodePath.join(import.meta.dirname, "runnerChild.ts");

/** One start of the new host's upgrade, in a process of its own (test/runnerChild.ts). */
const start = (oldDataDir: string, dataDir: string, launches: RuntimeLaunches, killAfterChats?: number) => {
  const run = NodeChild.spawnSync(
    process.execPath,
    [
      CHILD,
      oldDataDir,
      dataDir,
      "--launches",
      JSON.stringify(launches),
      ...(killAfterChats === undefined ? [] : ["--kill-after-chats", String(killAfterChats)]),
    ],
    { encoding: "utf8", timeout: 100_000, env: childEnv() },
  );
  const lines = run.stdout.split("\n");
  const report = lines.find((line) => line.startsWith(REPORT_PREFIX))?.slice(REPORT_PREFIX.length);
  return {
    run,
    report: report === undefined ? undefined : (JSON.parse(report) as { state: string; ran: Array<string> }),
    /** `[done, total]` of each "Moving your chats… n of m". */
    chats: lines
      .filter((line) => line.startsWith(`${PROGRESS_PREFIX}history `))
      .map((line) => line.split(" ").slice(2).map(Number)),
  };
};

/** A start like `start`, left running. */
const startInBackground = (oldDataDir: string, dataDir: string, launches: RuntimeLaunches) =>
  NodeChild.spawn(process.execPath, [CHILD, oldDataDir, dataDir, "--launches", JSON.stringify(launches)], {
    env: childEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });

const reportOf = (stdout: string) => {
  const line = stdout.split("\n").find((entry) => entry.startsWith(REPORT_PREFIX));
  return line === undefined ? undefined : (JSON.parse(line.slice(REPORT_PREFIX.length)) as { state: string; ran: Array<string> });
};

/** The history half's report as the runner stored it. */
const storedHistory = (dbPath: string): unknown => {
  const row = rowsOf(dbPath, "cupola_upgrade", ["half", "report_json"]).find(([half]) => half === "history");
  return JSON.parse(String(row?.[1] ?? "null"));
};

const count = Effect.fn("test.count")(function* (table: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql.unsafe<{ readonly count: number }>(`SELECT COUNT(*) AS count FROM ${table}`);
  return rows[0]?.count ?? 0;
});

afterAll(removeScratch);

/**
 * A computer as a default install sees it: the service starts the host with a bare PATH and no
 * provider settings. Codex is installed where only the owner's login shell puts it on PATH (as
 * Homebrew or npm do), and Claude's chats are the Rust host's Claude journal plus Claude Code's own
 * transcripts under `~/.claude`.
 */
function defaultInstall(dir: string, fixture: ReturnType<typeof buildOldStore>, codexDelaySeconds = 0) {
  const loginBin = NodePath.join(dir, "login-bin");
  NodeFS.mkdirSync(loginBin, { recursive: true });
  // A fake `codex app-server`: the fixture runtime on the Codex wire.
  const codex = NodePath.join(loginBin, "codex");
  NodeFS.writeFileSync(
    codex,
    `#!/bin/sh\nsleep ${codexDelaySeconds}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(runtimeScript)} --family codex --data ${JSON.stringify(fixture.runtimeData.codex)}\n`,
    { mode: 0o755 },
  );
  // The owner's login shell, which T3 asks for PATH (`shell -ilc <command>`).
  const shell = NodePath.join(dir, "login-shell");
  NodeFS.writeFileSync(shell, `#!/bin/sh\nPATH=${loginBin}:/usr/bin:/bin\nexport PATH\nexec /bin/sh -c "$2"\n`, { mode: 0o755 });
  const home = NodePath.join(dir, "home");
  NodeFS.mkdirSync(home, { recursive: true });
  const env = { HOME: home, USER: "cupola", SHELL: shell, PATH: "/usr/bin:/bin", LANG: "C.UTF-8", WONDER_DATA_DIR: fixture.dir };
  return { env, codex, home };
}

const claudeSession = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const claudeRow = (n: number, k: number) => `aaaaaaaa-0000-4000-8000-${String(n * 10 + k).padStart(12, "0")}`;

/**
 * Every Claude thread of the fixture as the Rust host left it: the bridge's journal
 * (`<old data dir>/claude-runtime/sessions/<thread>.json`) and Claude Code's transcript
 * (`~/.claude/projects/<folder>/<session>.jsonl`): a prompt, one command and a reply. Claude Code
 * names the folder after the realpath of the chat's folder (`cwd`, the fixture's workspace unless
 * given), so on a Mac a temp folder's transcripts sit under `-private-var-folders-…`.
 */
function writeClaudeChats(fixture: ReturnType<typeof buildOldStore>, home: string, cwd = fixture.workspace): ReadonlyArray<string> {
  const threads = Object.keys(JSON.parse(NodeFS.readFileSync(fixture.runtimeData.claude, "utf8")) as object);
  const journals = NodePath.join(fixture.dir, "claude-runtime", "sessions");
  const transcripts = NodePath.join(home, ".claude", "projects", NodeFS.realpathSync(cwd).replace(/[^a-zA-Z0-9]/gu, "-"));
  NodeFS.mkdirSync(journals, { recursive: true });
  NodeFS.mkdirSync(transcripts, { recursive: true });
  for (const [index, threadId] of threads.entries()) {
    const n = index + 1;
    const sessionId = claudeSession(n);
    NodeFS.writeFileSync(
      NodePath.join(journals, `${threadId}.json`),
      JSON.stringify({ schemaVersion: 1, id: threadId, sdkSessionId: sessionId, sdkStarted: true, createdAt: 1_780_000_000, options: { wonderProject: { cwd } }, turns: [], receipts: {} }),
    );
    const at = (second: number) => `2026-05-10T12:${String(n).padStart(2, "0")}:${String(second).padStart(2, "0")}.000Z`;
    const rows = [
      { type: "user", message: { role: "user", content: `Claude transcript prompt ${n}` } },
      { type: "assistant", message: { id: `msg-${n}-1`, role: "assistant", content: [{ type: "tool_use", id: `toolu_${n}`, name: "Bash", input: { command: `echo ${n}` } }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${n}`, content: `${n}` }] } },
      { type: "assistant", message: { id: `msg-${n}-2`, role: "assistant", content: [{ type: "text", text: `Claude transcript reply ${n}` }] } },
    ].map((row, k) => ({
      ...row,
      sessionId,
      uuid: claudeRow(n, k + 1),
      parentUuid: k === 0 ? null : claudeRow(n, k),
      cwd,
      version: "2.1.0",
      timestamp: at(k),
    }));
    NodeFS.writeFileSync(NodePath.join(transcripts, `${sessionId}.jsonl`), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  }
  return threads;
}

/** The fixture runtime's Claude threads: what the provider holds for each thread id. */
function claudeRuntimeThreads(fixture: ReturnType<typeof buildOldStore>) {
  return JSON.parse(NodeFS.readFileSync(fixture.runtimeData.claude, "utf8")) as Record<
    string,
    { turns: Array<{ id: string }>; items: Array<{ turnId: string; item: Record<string, unknown> }> }
  >;
}

/** Replaces a thread's journal turns (see `writeClaudeChats`), and deletes its transcript unless told to keep it. */
function rewriteClaudeJournal(
  fixture: ReturnType<typeof buildOldStore>,
  home: string,
  threadId: string,
  turns: ReadonlyArray<Record<string, unknown>>,
  keepTranscript: boolean,
): void {
  const path = NodePath.join(fixture.dir, "claude-runtime", "sessions", `${threadId}.json`);
  const journal = JSON.parse(NodeFS.readFileSync(path, "utf8")) as Record<string, unknown>;
  NodeFS.writeFileSync(path, JSON.stringify({ ...journal, turns }));
  if (keepTranscript) return;
  const folder = NodePath.join(home, ".claude", "projects", NodeFS.realpathSync(fixture.workspace).replace(/[^a-zA-Z0-9]/gu, "-"));
  NodeFS.rmSync(NodePath.join(folder, `${String(journal["sdkSessionId"])}.jsonl`));
}

const discover = (env: Record<string, string>, oldDataDir: string) =>
  discoverLaunches({ env, oldDataDir }).pipe(
    Effect.provide(NodeServices.layer),
  );

/** One start moves every chat, and each chat read from its provider has that provider's items. */
const upgradeGetsProviderItems = Effect.fn("upgradeGetsProviderItems")(
  function* (fixture: ReturnType<typeof buildOldStore>, dataDir: string, launches: RuntimeLaunches) {
    const dbPath = NodePath.join(dataDir, "t3", "userdata", "statev2.sqlite");
    const run = start(fixture.dir, dataDir, launches);
    assert.strictEqual(run.run.status, 0, run.run.stderr);
    assert.deepInclude(run.report, { state: "done", ran: ["tables", "history"] });

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sources = new Map(
        (yield* sql<{ readonly conversation_id: string; readonly history_source: string }>`
          SELECT conversation_id, history_source FROM cupola_migrate_chats
        `).map((row) => [row.conversation_id, row.history_source] as const),
      );
      const fromProvider = fixture.chats.filter((chat) => chat.historySource === "provider");
      assert.isAbove(fromProvider.filter((chat) => chat.provider === "codex").length, 0);
      assert.isAbove(fromProvider.filter((chat) => chat.provider === "claude").length, 0);
      for (const chat of fromProvider) {
        assert.strictEqual(sources.get(chat.conversationId), "provider", chat.title);
        const { items } = yield* readMigratedItems(ThreadId.make(chat.conversationId));
        if (chat.provider === "codex") {
          assert.deepStrictEqual(compareItems(chat.conversationId, chat.items, items), [], chat.title);
        } else {
          // Claude's own transcript, through the SDK and the bridge's projection.
          assert.isTrue(items.some((item) => item.type === "assistant_message" && item.text.startsWith("Claude transcript reply ")), chat.title);
          assert.isTrue(items.some((item) => item.type === "command_execution" && item.text.startsWith("echo ")), chat.title);
        }
      }
    }).pipe(Effect.provide(layerStores(dbPath)));
  },
);

describe("a default install", () => {
  it.effect("finds Codex and Claude as T3 does, and both families' chats get their provider items", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const fixture = buildOldStore(NodePath.join(dir, "old"), { chats: 6 });
      const dataDir = NodePath.join(dir, "new");
      const { env, codex, home } = defaultInstall(dir, fixture);
      writeClaudeChats(fixture, home);

      const { launches, found } = yield* discover(env, fixture.dir);
      // Codex is not on the service's PATH; T3's login-shell PATH finds it.
      assert.strictEqual(found.codex, codex);
      assert.deepInclude(launches.codex, { command: codex, args: ["app-server", "--stdio"] });
      assert.include(launches.codex?.env?.["PATH"] ?? "", NodePath.dirname(codex));
      assert.deepInclude(launches.claude, {
        command: process.execPath,
        args: [claudeHistoryRuntime(), "--state-dir", NodePath.join(fixture.dir, "claude-runtime")],
      });

      yield* upgradeGetsProviderItems(fixture, dataDir, launches);
    }),
  );

  it.effect("a Claude chat whose folder was a symlink since removed still gets Claude's transcript", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const fixture = buildOldStore(NodePath.join(dir, "old"), { chats: 6 });
      const dataDir = NodePath.join(dir, "new");
      const { env, home } = defaultInstall(dir, fixture);
      // The chats ran in a linked folder; Claude Code filed them under the link's target.
      const linked = NodePath.join(dir, "linked-workspace");
      NodeFS.symlinkSync(fixture.workspace, linked, "dir");
      writeClaudeChats(fixture, home, linked);
      // The link is gone by the upgrade, so the journal's folder names no folder Claude wrote.
      NodeFS.unlinkSync(linked);

      const { launches } = yield* discover(env, fixture.dir);
      yield* upgradeGetsProviderItems(fixture, dataDir, launches);
    }),
  );

  // Rehearsal 2026-11-17: two Claude chats whose session files Claude Code had deleted arrived empty,
  // though the bridge's journal and the old store had their items.
  it.effect("a Claude chat whose session file is gone keeps the journal's items, then the store's; a session file still wins", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const fixture = buildOldStore(NodePath.join(dir, "old"), { chats: 8 });
      const dataDir = NodePath.join(dir, "new");
      const dbPath = NodePath.join(dataDir, "t3", "userdata", "statev2.sqlite");
      const { env, home } = defaultInstall(dir, fixture);
      writeClaudeChats(fixture, home);
      const runtime = claudeRuntimeThreads(fixture);
      const threadOf = new Map(
        rowsOf(fixture.databasePath, "runtime_bindings", ["conversation_id", "runtime_thread_id"]).map(
          ([conversation, thread]) => [String(conversation), String(thread)] as const,
        ),
      );
      const rewrite = (threadId: string, turns: ReadonlyArray<Record<string, unknown>>, keepTranscript: boolean) =>
        rewriteClaudeJournal(fixture, home, threadId, turns, keepTranscript);
      const claudeChats = fixture.chats.filter((chat) => chat.listed && chat.provider === "claude");
      const [fromJournal, fromSession, fromStore] = [claudeChats[0]!, claudeChats[1]!, claudeChats[3]!];

      // No session file: the journal has the chat's turns with their items, as the bridge keeps them.
      const journalThread = threadOf.get(fromJournal.conversationId)!;
      const history = runtime[journalThread]!;
      const order = [...new Set(history.items.map((entry) => entry.turnId))];
      rewrite(
        journalThread,
        order.map((turnId) => ({
          ...history.turns.find((turn) => turn.id === turnId),
          id: turnId,
          items: history.items.filter((entry) => entry.turnId === turnId).map((entry) => entry.item),
        })),
        false,
      );
      // A session file and a journal that disagree: the session file is read.
      rewrite(
        threadOf.get(fromSession.conversationId)!,
        [{ id: "journal-turn", status: "completed", items: [{ type: "agentMessage", id: "journal-reply", text: "Journal-only reply" }] }],
        true,
      );
      // Neither: the old store's copy.
      rewrite(threadOf.get(fromStore.conversationId)!, [], false);

      const { launches } = yield* discover(env, fixture.dir);
      const run = start(fixture.dir, dataDir, launches);
      assert.strictEqual(run.run.status, 0, run.run.stderr);
      assert.deepInclude(run.report, { state: "done", ran: ["tables", "history"] });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sourceOf = (conversationId: string) =>
          sql<{ readonly history_source: string }>`
            SELECT history_source FROM cupola_migrate_chats WHERE conversation_id = ${conversationId}
          `.pipe(Effect.map((rows) => rows[0]?.history_source));

        const journalItems = (yield* readMigratedItems(ThreadId.make(fromJournal.conversationId))).items;
        assert.strictEqual(yield* sourceOf(fromJournal.conversationId), "provider");
        assert.isAbove(journalItems.length, 0);
        assert.deepStrictEqual(compareItems(fromJournal.conversationId, fromJournal.items, journalItems), []);

        const sessionItems = (yield* readMigratedItems(ThreadId.make(fromSession.conversationId))).items;
        assert.isTrue(sessionItems.some((item) => item.type === "assistant_message" && item.text.startsWith("Claude transcript reply ")));
        assert.isFalse(sessionItems.some((item) => item.text === "Journal-only reply"));

        const storeItems = (yield* readMigratedItems(ThreadId.make(fromStore.conversationId))).items;
        assert.strictEqual(yield* sourceOf(fromStore.conversationId), "store");
        assert.isAbove(storeItems.length, 0);
      }).pipe(Effect.provide(layerStores(dbPath)));

      // Each chat's source is logged, with counts.
      const logs = `${run.run.stdout}\n${run.run.stderr}`;
      const logged = (conversationId: string, source: string) =>
        new RegExp(`conversationId: '${conversationId}',\\s+source: '${source}',\\s+items: [1-9]`);
      assert.match(logs, logged(fromJournal.conversationId, "claude:journal"));
      assert.match(logs, logged(fromSession.conversationId, "claude:session"));
      assert.match(logs, logged(fromStore.conversationId, "store"));
    }),
  );

  it.effect("Codex is only the one on PATH: a Codex inside a ChatGPT app is not used", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const fixture = buildOldStore(NodePath.join(dir, "old"), { chats: 1 });
      const { env, codex } = defaultInstall(dir, fixture);
      // A ChatGPT app with its bundled Codex installed beside the PATH's Codex.
      const app = NodePath.join(dir, "ChatGPT.app");
      const bundled = NodePath.join(app, "Contents", "Resources", "codex-cli", "bin", "codex");
      NodeFS.mkdirSync(NodePath.dirname(bundled), { recursive: true });
      NodeFS.writeFileSync(bundled, "#!/bin/sh\n", { mode: 0o755 });
      const { found, launches } = yield* discover(env, fixture.dir);
      assert.strictEqual(found.codex, codex);
      assert.notInclude(launches.codex?.command ?? "", "ChatGPT.app");
      // No Claude journal: no Claude chats to read.
      assert.isUndefined(found.claude);
    }),
  );
});

describe("two upgrades on one data folder", () => {
  it.effect("the second stops with the reason while the first moves the chats; a lock left by a killed run is taken over", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const fixture = buildOldStore(NodePath.join(dir, "old"), { chats: 4 });
      const dataDir = NodePath.join(dir, "new");
      // The first upgrade's Codex takes 4 seconds to answer, so it is among the chats for that long.
      const { env } = defaultInstall(dir, fixture, 4);
      const { launches } = yield* discover(env, fixture.dir);

      // A lock from a start that was killed: its process is gone.
      const gone = NodeChild.spawnSync(process.execPath, ["-e", ""]);
      NodeFS.mkdirSync(dataDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dataDir, LOCK_FILE), `${gone.pid}\nleft-over\n`);

      const first = startInBackground(fixture.dir, dataDir, launches);
      let stdout = "";
      let stderr = "";
      first.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      const exited = new Promise<number | null>((resolve) => first.once("exit", (code) => resolve(code)));
      // Once its tables are copied, it is moving the chats and holds the lock.
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            first.stdout.on("data", (chunk: Buffer) => {
              stdout += chunk.toString("utf8");
              const tablesDone = stdout
                .split("\n")
                .some((line) => line.startsWith(PROGRESS_PREFIX) && /^tables (\d+) \1$/u.test(line.slice(PROGRESS_PREFIX.length)));
              if (tablesDone) resolve();
            });
          }),
      );

      const second = start(fixture.dir, dataDir, launches);
      assert.notStrictEqual(second.run.status, 0);
      assert.include(second.run.stderr, `Another Cupola (process ${first.pid}) is already moving the previous host's data`);
      assert.strictEqual(second.report, undefined);
      assert.notInclude(second.run.stdout, PROGRESS_PREFIX, "the second wrote nothing");

      const code = yield* Effect.promise(() => exited);
      assert.strictEqual(code, 0, stderr);
      assert.deepInclude(reportOf(stdout), { state: "done", ran: ["tables", "history"] });
      assert.isFalse(NodeFS.existsSync(NodePath.join(dataDir, LOCK_FILE)), "the lock goes with the upgrade");

      const third = start(fixture.dir, dataDir, launches);
      assert.strictEqual(third.run.status, 0, third.run.stderr);
      assert.deepInclude(third.report, { state: "done", ran: [] });
    }),
  );
});

describe("the whole upgrade", () => {
  it.effect("one start moves the tables and the chats; killed among the chats, the next start finishes; a third does nothing", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const fixture = buildOldStore(NodePath.join(dir, "old"));
      const dataDir = NodePath.join(dir, "new");
      const dbPath = NodePath.join(dataDir, "t3", "userdata", "statev2.sqlite");
      const launches = launchesFor(fixture);
      const before = oldStoreDigest(fixture.databasePath);
      const listed = fixture.chats.filter((chat) => chat.listed);
      const itemTotal = fixture.chats.reduce((total, chat) => total + chat.items.length, 0);
      const halves = () => rowsOf(dbPath, "cupola_upgrade", ["half"]).map(([half]) => half);

      // A crash (SIGKILL) once a third of the chats moved: the tables are recorded, the chats are not.
      const killAt = Math.floor(listed.length / 3);
      const killed = start(fixture.dir, dataDir, launches, killAt);
      assert.strictEqual(killed.run.signal, "SIGKILL", killed.run.stderr);
      assert.strictEqual(killed.report, undefined);
      assert.deepStrictEqual(killed.chats.at(-1), [killAt, listed.length]);
      assert.deepStrictEqual(halves(), ["tables"]);

      const resumed = start(fixture.dir, dataDir, launches);
      assert.strictEqual(resumed.run.status, 0, resumed.run.stderr);
      assert.deepInclude(resumed.report, { state: "done", ran: ["history"] });
      // It continues from the chats already moved, and ends at m of m.
      assert.isAtLeast(resumed.chats[0]?.[0] ?? 0, killAt);
      assert.isTrue(resumed.chats.every(([, total]) => total === listed.length));
      assert.deepStrictEqual(resumed.chats.at(-1), [listed.length, listed.length]);
      assert.deepStrictEqual(halves(), ["history", "tables"]);

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(storedHistory(dbPath), {
          projects: fixture.projects.length,
          chats: listed.length,
          items: itemTotal,
          passes: 1,
        });
        assert.lengthOf(yield* (yield* ProjectStore.ProjectStoreV2).list(), fixture.projects.length);
        assert.strictEqual(yield* count("orchestration_v2_projection_threads"), fixture.chats.length);
        assert.strictEqual(yield* count("orchestration_v2_projection_turn_items"), itemTotal);
        const duplicates = yield* sql<{ readonly event_id: string }>`
          SELECT event_id FROM orchestration_events GROUP BY event_id HAVING COUNT(*) > 1
        `;
        assert.deepStrictEqual(duplicates, []);
        for (const chat of fixture.chats) {
          const { items } = yield* readMigratedItems(ThreadId.make(chat.conversationId));
          assert.deepStrictEqual(compareItems(chat.conversationId, chat.items, items), [], chat.title);
        }
        // The owner's files came from `<old data dir>/project-media` into T3's attachment folder.
        assert.isAbove(NodeFS.readdirSync(NodePath.join(dataDir, "t3", "userdata", "attachments")).length, 0);
        assert.isTrue((yield* (yield* ProjectionReplay.ProjectionReplay).verify).valid);

        const events = yield* count("orchestration_events");
        const again = start(fixture.dir, dataDir, launches);
        assert.strictEqual(again.run.status, 0, again.run.stderr);
        assert.deepInclude(again.report, { state: "done", ran: [] });
        assert.deepStrictEqual(again.chats, []);
        assert.strictEqual(yield* count("orchestration_events"), events);
      }).pipe(Effect.provide(layerStores(dbPath)));

      assert.strictEqual(oldStoreDigest(fixture.databasePath), before, "the old database is unchanged");
    }),
  );

  // Rehearsal 2026-11-17: the new store reached 10.4 GiB (old 625 MB) with 11.5 GB of extra disk at
  // the peak, and nothing checked for it first.
  it.effect("a disk without room for the chats: nothing moves, the reason names the space needed, the next start moves them", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const fixture = buildOldStore(NodePath.join(dir, "old"), { chats: 4 });
      const codexChat = fixture.chats.find((chat) => chat.listed && chat.provider === "codex")!;
      const codexThread = rowsOf(fixture.databasePath, "runtime_bindings", ["conversation_id", "runtime_thread_id"]).find(
        ([conversation]) => conversation === codexChat.conversationId,
      )?.[1];
      // That chat's Codex rollout: 200 MB (sparse; its size is what counts).
      const homes = { codex: NodePath.join(dir, "codex-home"), claude: NodePath.join(dir, "claude-home") };
      const rollout = NodePath.join(homes.codex, "sessions", "2026", "06", "01", `rollout-2026-06-01T09-00-00-${String(codexThread)}.jsonl`);
      NodeFS.mkdirSync(NodePath.dirname(rollout), { recursive: true });
      NodeFS.writeFileSync(rollout, "");
      NodeFS.truncateSync(rollout, 200_000_000);
      const estimate = estimateNeed({ pending: [], total: 0, oldStorePath: fixture.databasePath, homes });
      assert.strictEqual(estimate.neededBytes, RESERVE_BYTES, "nothing to move needs only the reserve");

      const dbPath = NodePath.join(dir, "t3.sqlite");
      const stores = layerStores(dbPath);
      const historyWith = (freeBytes: number) =>
        layerHistoryT3({
          launches: launchesFor(fixture),
          attachmentsDir: NodePath.join(dir, "attachments"),
          diskSpace: { homes, freeBytes: () => freeBytes },
        }).pipe(Layer.provide(stores));
      const before = oldStoreDigest(fixture.databasePath);

      // Room for the old store and the reserve, but not for three times the rollout.
      const small = RESERVE_BYTES + 400_000_000;
      const refused = yield* runUpgrade({ oldDataDir: fixture.dir, dataDir: fixture.dir }).pipe(
        Effect.flip,
        Effect.provide(Layer.mergeAll(stores, historyWith(small))),
      );
      assert.strictEqual(refused._tag, "UpgradeHistoryError");
      const needed = PROVIDER_FACTOR * 200_000_000 + RESERVE_BYTES;
      const neededGb = Number(/needs about (\d+\.\d) GB/u.exec(refused.message)?.[1]);
      assert.isAtLeast(neededGb * 1e9, needed);
      assert.include(refused.message, `this disk has ${gigabytes(small)} free`);
      assert.include(refused.message, "the next time Cupola starts");

      yield* Effect.gen(function* () {
        // The tables moved; no chat, Project or event of the history half did, and the half is not recorded.
        assert.strictEqual(yield* count("cupola_migrate_chats"), 0);
        assert.strictEqual(yield* count("cupola_migrate_projects"), 0);
        assert.strictEqual(yield* count("orchestration_events"), 0);
        assert.deepStrictEqual(
          rowsOf(dbPath, "cupola_upgrade", ["half"]).map(([half]) => half),
          ["tables"],
        );
      }).pipe(Effect.provide(stores));
      assert.strictEqual(oldStoreDigest(fixture.databasePath), before, "the old database is unchanged");

      // The next start, with the space freed: every chat moves.
      const report = yield* runUpgrade({ oldDataDir: fixture.dir, dataDir: fixture.dir }).pipe(
        Effect.provide(Layer.mergeAll(stores, historyWith(needed * 2))),
      );
      assert.deepInclude(report, { state: "done", ran: ["history"] });
      assert.deepInclude(storedHistory(dbPath), { chats: 4 });
    }),
  );

  it.effect("a provider that cannot be read does not hold the start: that chat moves from the old database", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const fixture = buildOldStore(NodePath.join(dir, "old"), { chats: 4, failing: [2] });
      const failing = fixture.chats.filter((chat) => chat.listed)[2]!;
      const dbPath = NodePath.join(dir, "t3.sqlite");
      const stores = layerStores(dbPath);
      const history = layerHistoryT3({
        launches: launchesFor(fixture),
        attachmentsDir: NodePath.join(dir, "attachments"),
      }).pipe(Layer.provide(stores));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const progress: Array<string> = [];
        const report = yield* runUpgrade({
          oldDataDir: fixture.dir,
          dataDir: fixture.dir,
          progress: (half, done, total) =>
            Effect.sync(() => {
              if (half === "history") progress.push(`${done}/${total}`);
            }),
        });
        assert.deepInclude(report, { state: "done", ran: ["tables", "history"] });
        assert.strictEqual(progress.at(-1), "4/4");
        assert.deepInclude(storedHistory(dbPath), { chats: 4, passes: 3 });
        const row = yield* sql<{ readonly state: string; readonly history_source: string }>`
          SELECT state, history_source FROM cupola_migrate_chats WHERE conversation_id = ${failing.conversationId}
        `;
        assert.deepStrictEqual(row, [{ state: "completed", history_source: "store" }]);
        const { items } = yield* readMigratedItems(ThreadId.make(failing.conversationId));
        assert.isAbove(items.length, 0);
      }).pipe(Effect.provide(Layer.mergeAll(stores, history)));
    }),
  );
});
