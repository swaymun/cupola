/**
 * The re-pairing proof: a device paired against the Rust host opens a sealed session against the
 * TypeScript host after the upgrade, with the same keys and session, and does not without it.
 *
 * The Rust host's half is recorded (tests/fixtures/rust-host: its data directory after a device paired
 * and opened a sealed session, and that device's key and session). The TypeScript host is driven by
 * the oracle's own driver (tests/oracle/tools: `startHost`, `Connection.sealed`, built on
 * clients/chrome/link, as the Cupola extension connects):
 *
 * 1. the Rust host's data directory and its paired device, from the recorded fixture;
 * 2. control: the TypeScript host on an untouched copy refuses that device's session;
 * 3. the runner (test/runnerChild.ts, T3's own database setup) upgrades another copy in place, as
 *    on a real first start; a second run does nothing; the old database's bytes are unchanged;
 * 4. the TypeScript host on the upgraded copy: same host key pin, the old session opens a sealed
 *    channel and signs in, and renewing the session with the device key names the same host
 *    installation.
 *
 *   bun clients/t3/cupola/migrate/test/runner-repair.e2e.ts
 *
 * Needs bun (the driver) and the pinned Node (CUPOLA_ORACLE_NODE, default `node` on PATH). Exit 0
 * only when every check passed.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import * as Crypto from "node:crypto";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";

import { parsePairingLink, signChallenge } from "../../../../chrome/link/src/index.ts";
import { rustHostFixture } from "../../../../../tests/fixtures/rust-host/fixture.ts";
import { Connection, type Paired } from "../../../../../tests/oracle/tools/device.ts";
import { startHost, type Host } from "../../../../../tests/oracle/tools/host.ts";
import { REPORT_PREFIX } from "./runnerReport.ts";

const REPO = Path.resolve(import.meta.dir, "../../../../..");
const tsHost = Path.join(REPO, "clients/t3/cupola/oracle-replay/bin/ts-host");
const node = process.env.CUPOLA_ORACLE_NODE ?? Bun.which("node");
const child = Path.join(import.meta.dir, "runnerChild.ts");

if (node === null) {
  console.error("No node: set CUPOLA_ORACLE_NODE to the pinned Node (clients/t3/toolchain.json)");
  process.exit(2);
}

const work = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-runner-repair-"));
let failures = 0;
const check = (what: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${detail === "" ? "" : `: ${detail}`}`);
  if (!ok) failures += 1;
};
const sha256 = (path: string) => Crypto.createHash("sha256").update(FS.readFileSync(path)).digest("hex");

function runner(oldDataDir: string, dataDir: string): { state: string; ran: string[]; tables: { from: string; written: number }[] } {
  const run = spawnSync(node!, [child, oldDataDir, dataDir], { encoding: "utf8", env: { ...process.env, HOME: Path.join(work, "home") } });
  if (run.status !== 0) throw new Error(`runner exited ${run.status}: ${run.stderr}`);
  const line = run.stdout.split("\n").find((text) => text.startsWith(REPORT_PREFIX));
  if (line === undefined) throw new Error(`runner printed no report: ${run.stdout}`);
  return JSON.parse(line.slice(REPORT_PREFIX.length));
}

/** The TypeScript host on `dataDir`, with the driver's usual throwaway environment otherwise. */
const startTs = (dataDir: string, env: Record<string, string> = {}): Promise<Host> =>
  startHost({
    wonderd: tsHost,
    rawDir: Path.join(work, "raw-ts"),
    env: { WONDER_DATA_DIR: dataDir, CUPOLA_ORACLE_NODE: node!, T3CODE_TELEMETRY_ENABLED: "false", T3CODE_OTEL_SDK_DISABLED: "true", ...env },
  });

/**
 * "opened" when the device's stored session opens a sealed channel, signs in with the device key and
 * gets an answer; otherwise the host's refusal, in its own words.
 */
const opens = async (host: Host, paired: Paired): Promise<string> => {
  const connection = await Connection.sealed(host, paired, { initialize: false });
  try {
    const challenge = await connection.call("auth.challenge");
    if (challenge.error !== undefined) return `refused at auth.challenge: ${challenge.error.message}`;
    const signedIn = await connection.signIn(paired);
    if (signedIn.error !== undefined) return `refused at initialize: ${signedIn.error.message}`;
    const name = await connection.call("host.name");
    return name.error === undefined ? "opened" : `refused at host.name: ${name.error.message}`;
  } finally {
    await connection.close();
  }
};

try {
  FS.mkdirSync(Path.join(work, "home"));
  // 1. The Rust host's data directory, as the new host will find it, and its paired phone.
  const old = Path.join(work, "old");
  const { phone: paired } = await rustHostFixture(old);
  const oldHash = sha256(Path.join(old, "wonder.sqlite3"));
  console.log(`old store: ${Path.join(old, "wonder.sqlite3")} sha256 ${oldHash}`);

  // 2. Control: no upgrade, no session. The server upgrades on start (cupola/server/src/upgrade.ts),
  // so this one is told to upgrade from an empty folder.
  const untouched = Path.join(work, "untouched");
  FS.cpSync(old, untouched, { recursive: true });
  const nothing = Path.join(work, "nothing");
  FS.mkdirSync(nothing);
  const control = await startTs(untouched, { CUPOLA_UPGRADE_FROM: nothing });
  try {
    const outcome = await opens(control, paired);
    check("control: without the upgrade the TypeScript host refuses the device's session", outcome.startsWith("refused at auth.challenge"), outcome);
  } finally {
    await control.stop();
  }

  // 3. The upgrade in place, as on the first start, and again.
  const upgraded = Path.join(work, "upgraded");
  FS.cpSync(old, upgraded, { recursive: true });
  const first = runner(upgraded, upgraded);
  const devices = first.tables.find((table) => table.from === "devices")?.written ?? 0;
  const sessions = first.tables.find((table) => table.from === "sessions")?.written ?? 0;
  console.log(`runner: ${JSON.stringify({ state: first.state, ran: first.ran, devices, sessions })}`);
  check("the runner copied the device and its session", first.ran.includes("tables") && devices >= 1 && sessions >= 1);
  const second = runner(upgraded, upgraded);
  check("a second run does nothing", second.ran.length === 0, JSON.stringify(second.ran));
  check("the old database is unchanged", sha256(Path.join(upgraded, "wonder.sqlite3")) === oldHash);
  check(
    "no file of the old database was added beside it",
    !FS.existsSync(Path.join(upgraded, "wonder.sqlite3-wal")) && !FS.existsSync(Path.join(upgraded, "wonder.sqlite3-journal")),
  );

  // 4. The TypeScript host on the upgraded directory.
  const ts = await startTs(upgraded);
  try {
    const offered = await ts.owner("POST", "/api/v1/pairing/offers");
    const pin = parsePairingLink((offered.json as { url: string }).url).hostKey;
    check("the TypeScript host offers the same host key pin", pin === paired.pin, `${pin} vs ${paired.pin}`);
    const outcome = await opens(ts, paired);
    check("the TypeScript host: the same device opens a sealed session and signs in", outcome === "opened", outcome);
    Connection.renewed = undefined;
    const renewed = await Connection.sealed(ts, paired, {
      initialize: false,
      renew: (challenge) => signChallenge(challenge, paired.identity),
    });
    await renewed.close();
    check(
      "renewal signed with the device key names the same host installation",
      Connection.renewed?.deviceId === paired.deviceId && Connection.renewed?.hostInstallationId === paired.hostInstallationId,
      JSON.stringify({ deviceId: Connection.renewed?.deviceId, hostInstallationId: Connection.renewed?.hostInstallationId }),
    );
  } finally {
    await ts.stop();
  }
  check("the old database is still unchanged after the TypeScript host ran", sha256(Path.join(upgraded, "wonder.sqlite3")) === oldHash);
} catch (error) {
  check("the run finished", false, error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
  FS.rmSync(work, { recursive: true, force: true });
}
console.log(failures === 0 ? "runner-repair: all checks passed" : `runner-repair: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
