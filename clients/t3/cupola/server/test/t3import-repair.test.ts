// @effect-diagnostics nodeBuiltinImport:off -- plain Node: the test starts the server as a person's computer does.
// @effect-diagnostics globalTimers:off
/**
 * On start, Cupola corrects chats an earlier "Import chats from T3 Code" left "Working": T3 Code
 * prunes its event log after a day, and that import read the log alone, so runs T3 Code had
 * finished stayed "running" in Cupola (cupola/migrate/src/t3import.ts, `repair`).
 *
 * The T3 Code home is made by upstream T3 (recorded sessions, no model calls) and pruned by T3's
 * own `pruneEventStore`; Cupola's store is what the earlier import wrote
 * (cupola/migrate/test/support/t3home-cli.ts). The server is the real entry on those files.
 */
import * as ChildProcess from "node:child_process";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import * as Sqlite from "node:sqlite";

import { describe, expect, it } from "vite-plus/test";

import { HERMETIC_PATH, startServer, type StartedServer } from "./harness.ts";

const MIGRATE = Path.resolve(import.meta.dirname, "../../migrate");
const T3HOME_CLI = Path.join(MIGRATE, "test/support/t3home-cli.ts");
const CORRECTED = "Corrected chats imported from T3 Code";
const CORRECTED_TIMEOUT_MS = 60_000;

/** Runs the fixture maker with this Node; fails with its output. */
function fixture(home: string, args: ReadonlyArray<string>): string {
  const run = ChildProcess.spawnSync(process.execPath, [T3HOME_CLI, ...args], {
    cwd: MIGRATE,
    encoding: "utf8",
    timeout: 120_000,
    env: { PATH: HERMETIC_PATH, HOME: home, T3CODE_TELEMETRY_ENABLED: "false", T3CODE_OTEL_SDK_DISABLED: "true" },
  });
  if (run.status !== 0) throw new Error(`t3home-cli ${args.join(" ")} exited ${run.status}:\n${run.stdout}\n${run.stderr}`);
  return run.stdout;
}

/** Every run of a store as `thread run-ordinal status`, and how many events the correction wrote there. */
function readRuns(databasePath: string) {
  const database = new Sqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    const runs = database
      .prepare("SELECT thread_id, ordinal, status FROM orchestration_v2_projection_runs ORDER BY thread_id, ordinal")
      .all() as Array<{ thread_id: string; ordinal: number; status: string }>;
    const count = (sql: string) => (database.prepare(sql).get() as { count: number }).count;
    return {
      runs: runs.map((run) => `${run.thread_id} ${run.ordinal} ${run.status}`),
      statuses: runs.map((run) => run.status),
      threads: count("SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads"),
      items: count("SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items"),
      corrections: count("SELECT COUNT(*) AS count FROM orchestration_events WHERE event_id LIKE 't3import:state:%'"),
    };
  } finally {
    database.close();
  }
}

/** Resolves once the server has printed `text`; rejects with its output after `timeoutMs`. */
function printed(server: StartedServer, text: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const streams = [server.child.stdout!, server.child.stderr!];
    const timer = setTimeout(() => {
      done();
      reject(new Error(`the server did not print "${text}" in ${timeoutMs} ms; output:\n${server.output()}`));
    }, timeoutMs);
    // The harness appends each chunk to `output()` first: its listeners were added before this one.
    const check = () => {
      if (!server.output().includes(text)) return;
      done();
      resolve();
    };
    const done = () => {
      clearTimeout(timer);
      for (const stream of streams) stream.off("data", check);
    };
    for (const stream of streams) stream.on("data", check);
    check();
  });
}

describe("Chats imported from a T3 Code home whose event log T3 Code pruned", () => {
  it("are corrected to what T3 Code records when Cupola starts, once", async () => {
    const scratch = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-t3-test-"));
    const home = Path.join(scratch, "home");
    const t3Home = Path.join(home, ".t3");
    const t3Store = Path.join(t3Home, "userdata", "statev2.sqlite");
    const cupolaStore = Path.join(scratch, "base", "userdata", "statev2.sqlite");
    FS.mkdirSync(home, { recursive: true });
    // Cupola's host beside T3's server (server.ts `layerCupolaHost`): it serves and corrects the import.
    const host = {
      WONDER_DATA_DIR: Path.join(scratch, "data"),
      WONDER_LOOPBACK_CAPABILITY: "t3import-repair-test",
      WONDER_LISTEN_ADDR: "127.0.0.1:0",
      T3CODE_TELEMETRY_ENABLED: "false",
      T3CODE_OTEL_SDK_DISABLED: "true",
    };
    let server: StartedServer | undefined;
    try {
      fixture(home, ["build", t3Home, "multi_turn/codex", "multi_turn/claudeAgent"]);
      expect(fixture(home, ["compact", t3Home])).toMatch(/"deletedEvents":[1-9]/);
      fixture(home, ["old-import", t3Home, cupolaStore]);

      // What the person saw: T3 Code has every run finished, Cupola shows them "running". Since T3 Code
      // v0.1.12 the pruned log still holds the end of the Codex chat's last run (a run now finishes when
      // its provider turn ends, before the checkpoint), so that one run was imported finished.
      const inT3Code = readRuns(t3Store);
      const before = readRuns(cupolaStore);
      expect(inT3Code.statuses).toEqual(["completed", "completed", "completed", "completed"]);
      expect(before.statuses).toEqual(["running", "running", "running", "completed"]);
      expect(before.threads).toBe(inT3Code.threads);
      expect(before.items).toBeLessThan(inT3Code.items);

      server = await startServer({ scratch, env: host });
      await printed(server, CORRECTED, CORRECTED_TIMEOUT_MS);
      await server.terminate();
      const after = readRuns(cupolaStore);
      expect(after.runs).toEqual(inT3Code.runs);
      expect(after.items).toBe(inT3Code.items);
      expect(after.threads).toBe(before.threads);
      expect(before.corrections).toBe(0);
      expect(after.corrections).toBeGreaterThan(0);

      // The next start finds every chat already checked: it corrects nothing and writes nothing.
      server = await startServer({ scratch, env: host });
      await server.terminate();
      expect(server.output()).not.toContain(CORRECTED);
      const restarted = readRuns(cupolaStore);
      expect(restarted.runs).toEqual(inT3Code.runs);
      expect(restarted.corrections).toBe(after.corrections);
      expect(restarted.items).toBe(after.items);
      expect(restarted.threads).toBe(after.threads);
    } finally {
      await server?.terminate();
      FS.rmSync(scratch, { recursive: true, force: true });
    }
  }, 240_000);
});
