// @effect-diagnostics nodeBuiltinImport:off -- the runner is checked through files and a child process.
/**
 * The upgrade runner: detection, a rerun, a killed run, the read-only old store, the identity files
 * the history half's interface and the settings half (t3Settings.ts).
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { layerFile } from "@cupola/store/testing";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerSettingsService } from "t3/src/serverSettings.ts";

import { runUpgrade, UPGRADE_TABLE, UpgradeHistory, UpgradeHistoryError } from "../src/runner.ts";
import { keepWorkingPatch } from "../src/t3Settings.ts";
import { childEnv, copiedPairs, fingerprint, HOST_KEY, INSTALLATION_ID, rowsOf, removeScratch, scratch, writeOldDataDir } from "./runnerFixture.ts";
import { REPORT_PREFIX } from "./runnerReport.ts";

const CHILD = NodePath.join(import.meta.dirname, "runnerChild.ts");
const NOW = () => "2026-11-17T00:00:00.000Z";

/** The runner in a process of its own on T3's database setup (test/runnerChild.ts). */
const runChild = (oldDataDir: string, dataDir: string, killAfterTables?: number) =>
  NodeChild.spawnSync(
    process.execPath,
    [CHILD, oldDataDir, dataDir, ...(killAfterTables === undefined ? [] : ["--kill-after-tables", String(killAfterTables)])],
    { encoding: "utf8", timeout: 50_000, env: childEnv() },
  );

/** The report line runnerChild.ts prints after T3's own log lines. */
const reportOf = (stdout: string): { readonly ran: ReadonlyArray<string> } =>
  JSON.parse(stdout.split("\n").find((line) => line.startsWith(REPORT_PREFIX))?.slice(REPORT_PREFIX.length) ?? "{}");

const upgradeRecords = (dbPath: string) => rowsOf(dbPath, UPGRADE_TABLE, ["half", "finished_at"]);

/** One in-memory T3 settings service (T3's own `layerTest`), kept across runs like a host's. */
const t3Settings = Effect.service(ServerSettingsService).pipe(Effect.provide(ServerSettingsService.layerTest()));

/** The four keys the settings half writes, as T3 holds them. */
const keepWorking = (service: ServerSettingsService["Service"]) =>
  service.getSettings.pipe(
    Effect.map((settings) => ({
      autoResumeLimitedThreads: settings.autoResumeLimitedThreads,
      continueThreadsAfterServerUpdate: settings.continueThreadsAfterServerUpdate,
      sidebarAutoSettleAfterDays: settings.sidebarAutoSettleAfterDays,
      sidebarAutoSettleOnMerge: settings.sidebarAutoSettleOnMerge,
    })),
  );

afterAll(removeScratch);

describe("runner", () => {
  it.effect("no old store: nothing is done or recorded", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const dbPath = NodePath.join(dir, "statev2.sqlite");
      const report = yield* runUpgrade({ oldDataDir: dir, dataDir: dir }).pipe(Effect.provide(layerFile(dbPath)));
      assert.strictEqual(report.state, "none");
      assert.deepStrictEqual(report.ran, []);
      assert.deepStrictEqual(rowsOf(dbPath, "sqlite_schema", ["name"]).filter(([name]) => name === UPGRADE_TABLE), []);
    }),
  );

  it.effect("a rerun is a no-op that returns the stored report", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const old = writeOldDataDir(NodePath.join(dir, "old"));
      const dbPath = NodePath.join(dir, "statev2.sqlite");
      const run = runUpgrade({ oldDataDir: old, dataDir: old, now: NOW }).pipe(Effect.provide(layerFile(dbPath)));
      const first = yield* run;
      const copied = copiedPairs(NodePath.join(old, "wonder.sqlite3"), dbPath);
      const second = yield* run;
      assert.deepStrictEqual(second.ran, []);
      assert.deepStrictEqual(second.tables, first.tables);
      assert.deepStrictEqual(copiedPairs(NodePath.join(old, "wonder.sqlite3"), dbPath), copied);
      assert.deepStrictEqual(upgradeRecords(dbPath), [["tables", NOW()]]);
    }),
  );

  it("a run killed inside the table copy leaves nothing, and the next start finishes it", () => {
    const dir = scratch();
    const old = writeOldDataDir(NodePath.join(dir, "old"));
    const dbPath = NodePath.join(old, "t3", "userdata", "statev2.sqlite");
    const killed = runChild(old, old, 5);
    assert.strictEqual(killed.signal, "SIGKILL", killed.stderr);
    // T3's and Cupola's migrations committed before the copy began; the copy and its record did not.
    assert.deepStrictEqual(rowsOf(dbPath, "cupola_devices", ["id"]), []);
    assert.deepStrictEqual(upgradeRecords(dbPath), []);
    const resumed = runChild(old, old);
    assert.strictEqual(resumed.status, 0, resumed.stderr);
    const report = reportOf(resumed.stdout);
    // The child provides the history half too (test/upgrade.test.ts moves real chats through it).
    assert.deepStrictEqual(report.ran, ["tables", "history"]);
    for (const pair of copiedPairs(NodePath.join(old, "wonder.sqlite3"), dbPath)) {
      assert.deepStrictEqual(pair.copied, pair.old, pair.table);
    }
    const again = runChild(old, old);
    assert.strictEqual(again.status, 0, again.stderr);
    assert.deepStrictEqual(reportOf(again.stdout).ran, []);
  });

  it("the old store is never written: its files, modes and directory are unchanged, even when read-only", () => {
    const dir = scratch();
    const old = writeOldDataDir(NodePath.join(dir, "old"));
    const store = NodePath.join(old, "wonder.sqlite3");
    NodeFS.chmodSync(store, 0o444);
    const target = NodePath.join(dir, "new");
    const before = fingerprint(old);
    const run = runChild(old, target);
    assert.strictEqual(run.status, 0, run.stderr);
    assert.deepStrictEqual(fingerprint(old), before);
    assert.deepStrictEqual(NodeFS.readdirSync(old).sort(), ["host-installation-id", "host-key", "wonder.sqlite3"]);
  });

  it.effect("a different data directory receives the host key (owner-only) and installation id, once", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const old = writeOldDataDir(NodePath.join(dir, "old"));
      const target = NodePath.join(dir, "new");
      const dbPath = NodePath.join(dir, "statev2.sqlite");
      const run = runUpgrade({ oldDataDir: old, dataDir: target, now: NOW }).pipe(Effect.provide(layerFile(dbPath)));
      const first = yield* run;
      assert.deepStrictEqual(first.identity, { "host-key": "copied", "host-installation-id": "copied" });
      assert.isTrue(NodeFS.readFileSync(NodePath.join(target, "host-key")).equals(HOST_KEY));
      assert.strictEqual(NodeFS.statSync(NodePath.join(target, "host-key")).mode & 0o777, 0o600);
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(target, "host-installation-id"), "utf8"), INSTALLATION_ID);
      assert.deepStrictEqual(NodeFS.readdirSync(target).sort(), ["host-installation-id", "host-key"]);
      const second = yield* run;
      assert.deepStrictEqual(second.identity, { "host-key": "already-present", "host-installation-id": "already-present" });
      const same = yield* runUpgrade({ oldDataDir: old, dataDir: old }).pipe(Effect.provide(layerFile(dbPath)));
      assert.deepStrictEqual(same.identity, { "host-key": "same-directory", "host-installation-id": "same-directory" });
    }),
  );

  it.effect("a different host key already in place stops the upgrade before any table is copied", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const old = writeOldDataDir(NodePath.join(dir, "old"));
      const target = NodePath.join(dir, "new");
      NodeFS.mkdirSync(target);
      NodeFS.writeFileSync(NodePath.join(target, "host-key"), Buffer.alloc(32, 7), { mode: 0o600 });
      const dbPath = NodePath.join(dir, "statev2.sqlite");
      const error = yield* Effect.flip(runUpgrade({ oldDataDir: old, dataDir: target }).pipe(Effect.provide(layerFile(dbPath))));
      assert.strictEqual(error._tag, "IdentityConflictError");
      assert.include(error.message, "move one of the two files away");
      assert.isTrue(NodeFS.readFileSync(NodePath.join(target, "host-key")).equals(Buffer.alloc(32, 7)));
      assert.deepStrictEqual(rowsOf(dbPath, "cupola_devices", ["id"]), []);
    }),
  );

  it.effect("the history half: pending without a module, retried after a failure, recorded once it returns", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const old = writeOldDataDir(NodePath.join(dir, "old"));
      const dbPath = NodePath.join(dir, "statev2.sqlite");
      const calls: Array<string> = [];
      const progress: Array<string> = [];
      const history = (fail: boolean) =>
        Layer.succeed(
          UpgradeHistory,
          UpgradeHistory.of({
            run: Effect.fn("UpgradeHistory.run")(function* (input) {
              calls.push(input.oldStorePath);
              yield* input.progress(1, 2);
              if (fail) return yield* new UpgradeHistoryError({ reason: "fixture failure" });
              yield* input.progress(2, 2);
              return { chats: 2 };
            }),
          }),
        );
      const run = (layer?: Layer.Layer<UpgradeHistory>) => {
        const upgrade = runUpgrade({
          oldDataDir: old,
          dataDir: old,
          now: NOW,
          progress: (half, done, total) => Effect.sync(() => progress.push(`${half} ${done}/${total}`)),
        }).pipe(Effect.provide(layerFile(dbPath)));
        return layer === undefined ? upgrade : upgrade.pipe(Effect.provide(layer));
      };
      const pending = yield* run();
      assert.strictEqual(pending.state, "history-pending");
      const failed = yield* Effect.flip(run(history(true)));
      assert.strictEqual(failed._tag, "UpgradeHistoryError");
      const done = yield* run(history(false));
      assert.strictEqual(done.state, "done");
      assert.deepStrictEqual(done.ran, ["history"]);
      const after = yield* run(history(false));
      assert.deepStrictEqual(after.ran, []);
      assert.deepStrictEqual(calls, [NodePath.join(old, "wonder.sqlite3"), NodePath.join(old, "wonder.sqlite3")]);
      assert.strictEqual(progress.filter((line) => line.startsWith("tables")).length, 20);
      assert.deepStrictEqual(progress.filter((line) => line.startsWith("history")), ["history 1/2", "history 1/2", "history 2/2"]);
      assert.deepStrictEqual(upgradeRecords(dbPath), [
        ["history", NOW()],
        ["tables", NOW()],
      ]);
      const stored = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ readonly report_json: string }>`SELECT report_json FROM cupola_upgrade WHERE half = 'history'`;
      }).pipe(Effect.provide(layerFile(dbPath)));
      assert.deepStrictEqual(stored.map((row) => row.report_json), ['{"chats":2}']);
    }),
  );

  it("the keep-working row maps onto T3's keys: 0 days is off (null), a column the row lacks is left out", () => {
    assert.deepStrictEqual(
      keepWorkingPatch({ resume_after_limit: 1n, continue_after_restart: 0n, auto_archive_days: 0n, auto_archive_on_merge: 1n }),
      {
        autoResumeLimitedThreads: true,
        continueThreadsAfterServerUpdate: false,
        sidebarAutoSettleAfterDays: null,
        sidebarAutoSettleOnMerge: true,
      },
    );
    assert.deepStrictEqual(
      keepWorkingPatch({ resume_after_limit: 0, continue_after_restart: 1, auto_archive_days: 3, auto_archive_on_merge: 0 }),
      {
        autoResumeLimitedThreads: false,
        continueThreadsAfterServerUpdate: true,
        sidebarAutoSettleAfterDays: 3,
        sidebarAutoSettleOnMerge: false,
      },
    );
    assert.deepStrictEqual(keepWorkingPatch({ auto_archive_days: 90n }), { sidebarAutoSettleAfterDays: 90 });
    assert.deepStrictEqual(keepWorkingPatch({}), {});
  });

  it.effect("the keep-working settings: pending without T3's settings, then written once, never over a later change", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const old = writeOldDataDir(NodePath.join(dir, "old"));
      const dbPath = NodePath.join(dir, "statev2.sqlite");
      const run = runUpgrade({ oldDataDir: old, dataDir: old, now: NOW, deferHistory: true }).pipe(
        Effect.provide(layerFile(dbPath)),
      );
      const service = yield* t3Settings;
      const withService = run.pipe(Effect.provideService(ServerSettingsService, service));

      const pending = yield* run;
      assert.strictEqual(pending.settings, "pending");
      assert.deepStrictEqual(pending.ran, ["tables"]);
      assert.deepStrictEqual(upgradeRecords(dbPath), [["tables", NOW()]]);
      // T3's defaults, each different from the old row (test/runnerFixture.ts).
      assert.deepStrictEqual(yield* keepWorking(service), {
        autoResumeLimitedThreads: false,
        continueThreadsAfterServerUpdate: true,
        sidebarAutoSettleAfterDays: 7,
        sidebarAutoSettleOnMerge: true,
      });

      const copied = yield* withService;
      assert.strictEqual(copied.settings, "copied");
      assert.deepStrictEqual(copied.ran, ["t3-settings"]);
      const moved = {
        autoResumeLimitedThreads: true,
        continueThreadsAfterServerUpdate: false,
        sidebarAutoSettleAfterDays: 3,
        sidebarAutoSettleOnMerge: false,
      };
      assert.deepStrictEqual(yield* keepWorking(service), moved);
      assert.deepStrictEqual(upgradeRecords(dbPath), [
        ["t3-settings", NOW()],
        ["tables", NOW()],
      ]);
      const stored = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ readonly report_json: string }>`SELECT report_json FROM cupola_upgrade WHERE half = 't3-settings'`;
      }).pipe(Effect.provide(layerFile(dbPath)));
      assert.deepStrictEqual(stored.map((row) => JSON.parse(row.report_json) as unknown), [{ copied: moved }]);

      // The owner changes them in T3; a later start leaves them.
      yield* service.updateSettings({ sidebarAutoSettleAfterDays: 14, autoResumeLimitedThreads: false });
      const later = yield* withService;
      assert.strictEqual(later.settings, "finished-before");
      assert.deepStrictEqual(later.ran, []);
      assert.deepStrictEqual(yield* keepWorking(service), {
        ...moved,
        autoResumeLimitedThreads: false,
        sidebarAutoSettleAfterDays: 14,
      });
    }),
  );

  it.effect("an old store without the settings row: T3's settings are left as they are, and the half is recorded", () =>
    Effect.gen(function* () {
      const dir = scratch();
      // Rust migration 0116 made project_settings.
      const old = writeOldDataDir(NodePath.join(dir, "old"), { upTo: 115 });
      const dbPath = NodePath.join(dir, "statev2.sqlite");
      const service = yield* t3Settings;
      const before = yield* keepWorking(service);
      const report = yield* runUpgrade({ oldDataDir: old, dataDir: old, now: NOW, deferHistory: true }).pipe(
        Effect.provide(layerFile(dbPath)),
        Effect.provideService(ServerSettingsService, service),
      );
      assert.strictEqual(report.settings, "absent");
      assert.deepStrictEqual(report.ran, ["tables", "t3-settings"]);
      assert.deepStrictEqual(yield* keepWorking(service), before);
      assert.deepStrictEqual(upgradeRecords(dbPath), [
        ["t3-settings", NOW()],
        ["tables", NOW()],
      ]);
    }),
  );

  it.effect("a record table from before the settings half is rebuilt with its rows, so the half can be recorded", () =>
    Effect.gen(function* () {
      const dir = scratch();
      const old = writeOldDataDir(NodePath.join(dir, "old"));
      const dbPath = NodePath.join(dir, "statev2.sqlite");
      // The table as the runner made it before `t3-settings` existed, with a finished tables half.
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`CREATE TABLE ${UPGRADE_TABLE} (
          half TEXT PRIMARY KEY NOT NULL CHECK (half IN ('tables', 'history')),
          source TEXT NOT NULL,
          finished_at TEXT NOT NULL,
          report_json TEXT NOT NULL
        )`).raw;
        yield* sql.unsafe(`INSERT INTO ${UPGRADE_TABLE} VALUES ('tables', 'earlier', '2026-11-01T00:00:00.000Z', '[]')`).raw;
      }).pipe(Effect.provide(layerFile(dbPath)));
      const service = yield* t3Settings;
      const report = yield* runUpgrade({ oldDataDir: old, dataDir: old, now: NOW, deferHistory: true }).pipe(
        Effect.provide(layerFile(dbPath)),
        Effect.provideService(ServerSettingsService, service),
      );
      assert.strictEqual(report.settings, "copied");
      assert.deepStrictEqual(report.ran, ["t3-settings"]);
      assert.deepStrictEqual(upgradeRecords(dbPath), [
        ["t3-settings", NOW()],
        ["tables", "2026-11-01T00:00:00.000Z"],
      ]);
      assert.deepStrictEqual(
        rowsOf(dbPath, "sqlite_schema", ["name"]).filter(([name]) => String(name).startsWith(UPGRADE_TABLE)),
        [[UPGRADE_TABLE]],
      );
    }),
  );
});
