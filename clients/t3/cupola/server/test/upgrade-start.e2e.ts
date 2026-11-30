/**
 * The upgrade on start: Cupola's server, started over a Rust host's data folder, moves it by itself.
 *
 * 1. A Rust host's data folder with a device paired to it (tests/fixtures/rust-host, recorded from
 *    the last Rust host). It gets @cupola/migrate's synthetic chats (test/upgradeFixture.ts).
 * 2. Control: our server told to upgrade from an empty folder refuses that device's session.
 * 3. First start, in place (`WONDER_DATA_DIR` is the Rust host's folder): the old device opens a
 *    sealed session; over it, `events.subscribe` replays the `host_upgrade` progress events to
 *    `finished` n of n; every chat is a thread in T3's shell; both halves are recorded; the old
 *    database's bytes never change.
 * 4. Second start: the device still opens, no progress event, the record and T3's shell unchanged.
 * 5. A crash among the chats (SIGKILL once a chat moved, provider reads slowed down so the move is
 *    still running): the chats half is not recorded; the next start finishes every chat once.
 *
 *   bun clients/t3/cupola/server/test/upgrade-start.e2e.ts
 *
 * Needs bun (the driver) and the pinned Node (CUPOLA_ORACLE_NODE, default `node` on PATH). Exit 0
 * only when every check passed. Set CUPOLA_UPGRADE_E2E_KEEP=1 to keep the work folder (its path is
 * printed).
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import * as Crypto from "node:crypto";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";

import { rustHostFixture } from "../../../../../tests/fixtures/rust-host/fixture.ts";
import { Connection, type Notification, type Paired } from "../../../../../tests/oracle/tools/device.ts";
import { eventually, startHost, type Host } from "../../../../../tests/oracle/tools/host.ts";
import { desktopBootstrapToken } from "../../../../../tests/oracle/tools/t3.ts";

const REPO = Path.resolve(import.meta.dir, "../../../../..");
const tsHost = Path.join(REPO, "clients/t3/cupola/oracle-replay/bin/ts-host");
const node = process.env.CUPOLA_ORACLE_NODE ?? Bun.which("node");
const fixtureScript = Path.join(import.meta.dir, "upgradeFixture.ts");
const runtimeScript = Path.join(REPO, "clients/t3/cupola/migrate/test/fixtures/runtime.mjs");
const CATEGORY = "host_upgrade";

if (node === null) {
  console.error("No node: set CUPOLA_ORACLE_NODE to the pinned Node (clients/t3/toolchain.json)");
  process.exit(2);
}

const work = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-upgrade-start-"));
let failures = 0;
const check = (what: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${detail === "" ? "" : `: ${detail}`}`);
  if (!ok) failures += 1;
};
const sha256 = (path: string) => Crypto.createHash("sha256").update(FS.readFileSync(path)).digest("hex");

interface FixtureSummary {
  readonly rows: number;
  readonly listed: ReadonlyArray<string>;
  /** Archived chats: T3's shell snapshot leaves them out; T3's thread route serves them. */
  readonly archived: ReadonlyArray<string>;
  readonly chats: ReadonlyArray<string>;
  readonly projects: ReadonlyArray<string>;
  readonly runtimeData: { readonly codex: string; readonly claude: string };
}

interface Progress {
  readonly sequence: number;
  readonly state: string;
  readonly done: number;
  readonly total: number;
  readonly message?: string;
}

/** The provider runtimes the history half reads, as `CUPOLA_UPGRADE_LAUNCHES`; `delay` slows each start. */
function launches(fixture: FixtureSummary, delaySeconds = 0): string {
  const launch = (family: "codex" | "claude") => {
    const args = [runtimeScript, "--family", family, "--data", fixture.runtimeData[family]];
    return {
      ...(delaySeconds === 0
        ? { command: node!, args }
        : { command: "/bin/sh", args: ["-c", `sleep ${delaySeconds}; exec "$0" "$@"`, node!, ...args] }),
      providerStore: `${family}:fixture`,
    };
  };
  return JSON.stringify({ codex: launch("codex"), claude: launch("claude") });
}

const startTs = (dataDir: string, env: Record<string, string> = {}): Promise<Host> =>
  startHost({
    wonderd: tsHost,
    rawDir: Path.join(work, "raw-ts"),
    env: {
      WONDER_DATA_DIR: dataDir,
      CUPOLA_ORACLE_NODE: node!,
      T3CODE_TELEMETRY_ENABLED: "false",
      T3CODE_OTEL_SDK_DISABLED: "true",
      ...env,
    },
  });

/** A sealed session of the paired device: "opened", or the host's refusal in its own words. */
async function openSession(host: Host, paired: Paired): Promise<{ outcome: string; connection?: Connection }> {
  const connection = await Connection.sealed(host, paired, { initialize: false });
  const challenge = await connection.call("auth.challenge");
  if (challenge.error !== undefined) {
    await connection.close();
    return { outcome: `refused at auth.challenge: ${challenge.error.message}` };
  }
  const signedIn = await connection.signIn(paired);
  if (signedIn.error !== undefined) {
    await connection.close();
    return { outcome: `refused at initialize: ${signedIn.error.message}` };
  }
  const name = await connection.call("host.name");
  if (name.error !== undefined) {
    await connection.close();
    return { outcome: `refused at host.name: ${name.error.message}` };
  }
  return { outcome: "opened", connection };
}

/**
 * Every `host_upgrade` event of this host epoch, replayed over the sealed channel from the epoch's
 * first sequence (read from the database: an epoch continues the journal's numbering, and the
 * upgrade may have published before the device connected).
 */
async function subscribeUpgrade(connection: Connection, dataDir: string): Promise<() => ReadonlyArray<Progress>> {
  const checkpoint = await connection.call("events.checkpoint");
  if (checkpoint.error !== undefined) throw new Error(`events.checkpoint: ${checkpoint.error.message}`);
  const { hostEpoch } = checkpoint.result as { hostEpoch: string; sequence: number };
  const db = new Database(Path.join(dataDir, "t3", "userdata", "statev2.sqlite"), { readonly: true });
  const state = db.query("SELECT host_epoch, start_sequence FROM cupola_sync_state").get() as { host_epoch: string; start_sequence: number };
  db.close();
  if (state.host_epoch !== hostEpoch) throw new Error(`the checkpoint's epoch ${hostEpoch} is not the database's ${state.host_epoch}`);
  const subscribed = await connection.call("events.subscribe", { after: { hostEpoch, sequence: state.start_sequence } });
  if (subscribed.error !== undefined) throw new Error(`events.subscribe: ${subscribed.error.message}`);
  const progress = (notification: Notification): Progress | undefined => {
    if (notification.method !== "event") return undefined;
    const event = notification.params?.event;
    if (event?.event?.type !== "activity" || event.event.data?.category !== CATEGORY) return undefined;
    return { sequence: event.sequence, state: event.event.data.state, ...JSON.parse(event.event.data.detail) };
  };
  return () => connection.notifications.map(progress).filter((entry): entry is Progress => entry !== undefined);
}

function readyOf(dataDir: string): { origin: string; bootstrapSecret: string } {
  return JSON.parse(FS.readFileSync(Path.join(dataDir, "t3", "userdata", "cupola-server.json"), "utf8"));
}

interface T3View {
  /** Thread ids in T3's own shell snapshot (`GET /api/orchestration/shell`): what T3's sidebar lists. */
  readonly shell: ReadonlyArray<string>;
  /** Archived thread ids T3's thread route (`GET /api/orchestration/threads/:id`) serves. */
  readonly archived: ReadonlyArray<string>;
}

/** What T3 shows of the chats, signed in as T3's desktop app. */
async function t3Threads(dataDir: string, archived: ReadonlyArray<string>): Promise<T3View> {
  // A killed server leaves its ready file behind: wait for one whose origin answers.
  const ready = await eventually("T3's ready file of a server that answers", async () => {
    try {
      const candidate = readyOf(dataDir);
      const answer = await fetch(`${candidate.origin}/.well-known/t3/environment`, { signal: AbortSignal.timeout(2_000) });
      return answer.ok ? candidate : undefined;
    } catch {
      return undefined;
    }
  }, 90);
  const token = await fetch(`${ready.origin}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: desktopBootstrapToken(ready.bootstrapSecret, Date.now()),
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }),
  });
  if (!token.ok) throw new Error(`T3 sign-in: ${token.status} ${await token.text()}`);
  const { access_token } = (await token.json()) as { access_token: string };
  const shell = await eventually("T3's shell snapshot", async () => {
    const response = await fetch(`${ready.origin}/api/orchestration/shell`, {
      headers: { authorization: `Bearer ${access_token}`, "x-t3-orchestration-protocol": "2" },
    });
    return response.ok ? ((await response.json()) as { threads: Array<{ id: string }>; archivedThreads: Array<{ id: string }> }) : undefined;
  }, 60);
  const served: Array<string> = [];
  for (const id of archived) {
    const response = await fetch(`${ready.origin}/api/orchestration/threads/${encodeURIComponent(id)}`, {
      headers: { authorization: `Bearer ${access_token}`, "x-t3-orchestration-protocol": "2" },
    });
    const text = await response.text();
    if (response.ok && text.includes(id)) served.push(id);
  }
  return { shell: [...shell.threads, ...shell.archivedThreads].map((thread) => thread.id), archived: served };
}

/** Every chat is in T3: the shell lists each one that is not archived, and T3's thread route serves the archived ones. */
function checkThreads(label: string, view: T3View, fixture: FixtureSummary) {
  const missing = fixture.chats.filter((id) => !fixture.archived.includes(id) && !view.shell.includes(id));
  check(`${label}: every chat that is not archived is a thread in T3's shell`, missing.length === 0, missing.length === 0 ? `${view.shell.length} threads` : `missing ${missing.join(", ")}`);
  check(`${label}: T3 serves every archived chat`, view.archived.length === fixture.archived.length, `${view.archived.length} of ${fixture.archived.length}`);
  check(`${label}: each thread once`, new Set(view.shell).size === view.shell.length);
}

/** Keeps a host's log (its root is removed when it stops). */
function keepLog(host: Host, name: string) {
  FS.mkdirSync(Path.join(work, "logs"), { recursive: true });
  FS.copyFileSync(Path.join(host.root, "daemon.log"), Path.join(work, "logs", `${name}.log`));
}

/** `cupola_upgrade` as the server left it: half → finished_at. */
function upgradeRecord(dataDir: string): Record<string, string> {
  const path = Path.join(dataDir, "t3", "userdata", "statev2.sqlite");
  if (!FS.existsSync(path)) return {};
  const db = new Database(path, { readonly: true });
  try {
    const table = db.query("SELECT name FROM sqlite_master WHERE name = 'cupola_upgrade'").get();
    if (table === null) return {};
    const rows = db.query("SELECT half, finished_at FROM cupola_upgrade").all() as Array<{ half: string; finished_at: string }>;
    return Object.fromEntries(rows.map((row) => [row.half, row.finished_at]));
  } finally {
    db.close();
  }
}

/** Chats the history cursor marks finished. */
function chatsCompleted(dataDir: string): number {
  const db = new Database(Path.join(dataDir, "t3", "userdata", "statev2.sqlite"), { readonly: true });
  try {
    const row = db.query("SELECT COUNT(*) AS count FROM cupola_migrate_chats WHERE state = 'completed'").get() as { count: number } | null;
    return row?.count ?? 0;
  } catch {
    return 0;
  } finally {
    db.close();
  }
}

const finishedEvent = (events: () => ReadonlyArray<Progress>, seconds = 180) =>
  eventually("the upgrade's finished event", () => events().find((event) => event.state === "finished" || event.state === "failed"), seconds);

/** The progress events are well-formed and count up to `total` of `total`. */
function checkProgress(label: string, events: ReadonlyArray<Progress>, total: number) {
  const moving = events.filter((event) => event.state === "moving");
  const last = events.at(-1);
  console.log(`${label} progress: ${events.map((event) => `${event.state} ${event.done}/${event.total}`).join(", ")}`);
  check(`${label}: progress events arrive over the sealed channel`, moving.length >= 1, `${moving.length} moving`);
  check(`${label}: every event counts the chats the owner sees`, events.every((event) => event.total === total && event.done <= total));
  check(
    `${label}: the count never goes back`,
    events.every((event, index) => index === 0 || event.done >= events[index - 1]!.done),
  );
  check(`${label}: the last event is finished, n of n`, last?.state === "finished" && last.done === total, JSON.stringify(last));
}

try {
  FS.mkdirSync(Path.join(work, "home"));
  // 1. The Rust host's data folder and its paired phone; the folder gets the fixture's chats.
  const old = Path.join(work, "old");
  const { phone: paired } = await rustHostFixture(old);
  const made = spawnSync(node, [fixtureScript, old, Path.join(work, "fixture")], { encoding: "utf8" });
  if (made.status !== 0) throw new Error(`upgradeFixture.ts exited ${made.status}: ${made.stderr}`);
  const fixture = JSON.parse(made.stdout.trim().split("\n").at(-1)!) as FixtureSummary;
  console.log(`fixture: ${fixture.rows} rows, ${fixture.listed.length} listed chats of ${fixture.chats.length}, ${fixture.projects.length} Projects`);
  const copy = (name: string) => {
    const to = Path.join(work, name);
    FS.cpSync(old, to, { recursive: true });
    return to;
  };
  const upgraded = copy("upgraded");
  const crashed = copy("crashed");
  const control = copy("control");
  const oldHash = sha256(Path.join(upgraded, "wonder.sqlite3"));

  // 2. Control: nothing to upgrade from, no session.
  const empty = Path.join(work, "empty");
  FS.mkdirSync(empty);
  const controlHost = await startTs(control, { CUPOLA_UPGRADE_FROM: empty });
  try {
    const session = await openSession(controlHost, paired);
    await session.connection?.close();
    check("control: without an old store to upgrade from, the device's session is refused", session.outcome.startsWith("refused at auth.challenge"), session.outcome);
  } finally {
    keepLog(controlHost, "control");
    await controlHost.stop();
  }

  // 3. The first start upgrades in place.
  const first = await startTs(upgraded, { CUPOLA_UPGRADE_LAUNCHES: launches(fixture) });
  let threadsAfterFirst: ReadonlyArray<string> = [];
  try {
    const session = await openSession(first, paired);
    check("first start: the Rust host's device opens a sealed session and signs in", session.outcome === "opened", session.outcome);
    if (session.connection !== undefined) {
      const events = await subscribeUpgrade(session.connection, upgraded);
      await finishedEvent(events);
      checkProgress("first start", events(), fixture.listed.length);
      await session.connection.close();
    }
    const view = await t3Threads(upgraded, fixture.archived);
    checkThreads("first start", view, fixture);
    threadsAfterFirst = view.shell;
    const record = upgradeRecord(upgraded);
    check("first start: both halves are recorded", record.tables !== undefined && record.history !== undefined, JSON.stringify(record));
  } finally {
    keepLog(first, "first");
    await first.stop();
  }
  check("the old database is unchanged after the first start", sha256(Path.join(upgraded, "wonder.sqlite3")) === oldHash);
  const recordAfterFirst = upgradeRecord(upgraded);

  // 4. The second start does nothing.
  const second = await startTs(upgraded, { CUPOLA_UPGRADE_LAUNCHES: launches(fixture) });
  try {
    const session = await openSession(second, paired);
    check("second start: the device still opens a sealed session", session.outcome === "opened", session.outcome);
    if (session.connection !== undefined) {
      const events = await subscribeUpgrade(session.connection, upgraded);
      // The journal up to now is replayed at once; wait for chats that would move if anything were left.
      await Bun.sleep(5_000);
      check("second start: no progress event", events().length === 0, JSON.stringify(events()));
      await session.connection.close();
    }
    const threads = (await t3Threads(upgraded, [])).shell;
    check("second start: T3's shell is unchanged", JSON.stringify([...threads].sort()) === JSON.stringify([...threadsAfterFirst].sort()));
    check("second start: the upgrade record is unchanged", JSON.stringify(upgradeRecord(upgraded)) === JSON.stringify(recordAfterFirst), JSON.stringify(upgradeRecord(upgraded)));
    const log = FS.readFileSync(Path.join(second.root, "daemon.log"), "utf8");
    check("second start: nothing was moved", !log.includes("moved the previous host"));
  } finally {
    keepLog(second, "second");
    await second.stop();
  }
  check("the old database is unchanged after the second start", sha256(Path.join(upgraded, "wonder.sqlite3")) === oldHash);

  // 5. A crash among the chats, then a start that finishes.
  const crashing = await startTs(crashed, { CUPOLA_UPGRADE_LAUNCHES: launches(fixture, 1) });
  let killedAt: Progress | undefined;
  try {
    const session = await openSession(crashing, paired);
    check("crash run: the device opens a sealed session while chats move", session.outcome === "opened", session.outcome);
    if (session.connection !== undefined) {
      const events = await subscribeUpgrade(session.connection, crashed);
      killedAt = await eventually("a chat to move", () => events().find((event) => event.state !== "moving" || event.done >= 1), 120);
      // SIGKILL our server (the node process started with this folder), not a clean stop.
      const pids = spawnSync("pgrep", ["-f", "--", `--base-dir ${crashed}/t3`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);
      for (const pid of pids) process.kill(Number(pid), "SIGKILL");
      check("crash run: the server was killed", pids.length >= 1, pids.join(" "));
      // The server is gone: the socket may already be closed, which is what a crash looks like.
      await session.connection.close().catch((error: unknown) => console.log(`closing after the kill: ${String(error)}`));
    }
  } finally {
    keepLog(crashing, "crashing");
    await crashing.stop();
  }
  const afterCrash = upgradeRecord(crashed);
  const completedAtCrash = chatsCompleted(crashed);
  console.log(`crash: killed at ${JSON.stringify(killedAt)}; record ${JSON.stringify(afterCrash)}; ${completedAtCrash} chats completed`);
  check(
    "crash run: killed mid-way (tables recorded, chats not)",
    killedAt?.state === "moving" && afterCrash.tables !== undefined && afterCrash.history === undefined,
    JSON.stringify({ killedAt, afterCrash }),
  );
  const resumed = await startTs(crashed, { CUPOLA_UPGRADE_LAUNCHES: launches(fixture) });
  try {
    const session = await openSession(resumed, paired);
    check("resumed start: the device opens a sealed session", session.outcome === "opened", session.outcome);
    if (session.connection !== undefined) {
      const events = await subscribeUpgrade(session.connection, crashed);
      await finishedEvent(events);
      checkProgress("resumed start", events(), fixture.listed.length);
      await session.connection.close();
    }
    const view = await t3Threads(crashed, fixture.archived);
    checkThreads("resumed start", view, fixture);
    const threads = view.shell;
    check(
      "resumed start: the same threads as an uninterrupted upgrade",
      JSON.stringify([...threads].sort()) === JSON.stringify([...threadsAfterFirst].sort()),
    );
    const record = upgradeRecord(crashed);
    check("resumed start: both halves are recorded, the tables from before the crash", record.history !== undefined && record.tables === afterCrash.tables, JSON.stringify(record));
  } finally {
    keepLog(resumed, "resumed");
    await resumed.stop();
  }
  check("the crashed copy's old database is unchanged", sha256(Path.join(crashed, "wonder.sqlite3")) === oldHash);
} catch (error) {
  check("the run finished", false, error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
  if (process.env.CUPOLA_UPGRADE_E2E_KEEP === "1") console.log(`kept: ${work}`);
  else FS.rmSync(work, { recursive: true, force: true });
}
console.log(failures === 0 ? "upgrade-start: all checks passed" : `upgrade-start: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
