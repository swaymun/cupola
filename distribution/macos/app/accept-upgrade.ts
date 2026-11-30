/**
 * The upgrade check for a Cupola.app from scripts/package-t3-mac.sh: an installed Rust Cupola's data
 * folder, with a phone and Chrome paired, is upgraded in place by the app's own start, and both devices
 * keep working with no re-pairing.
 *
 *   bun distribution/macos/app/accept-upgrade.ts .local/release/t3-mac/Cupola.app
 *
 * 1. the Rust host's data folder as an installed Rust Cupola leaves it, with a phone and Chrome paired
 *    to it and their keys and sessions: the recorded fixture tests/fixtures/rust-host (no Rust host runs);
 * 2. install a copy of the app (never /Applications) and `cupola start` it on that folder: LaunchServices
 *    opens the app, the launcher runs the upgrade step, then the host;
 * 3. on the app's host: the same host key pin, both devices open a sealed session and sign in, the
 *    device list still has both, the upgrade record, and the old database's bytes unchanged;
 * 4. stop and start again: the upgrade does nothing the second time.
 * PASS/FAIL per check; exit 0 only when all pass. Needs the staging identity (WONDER_CLI_STAGING=1).
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import * as Crypto from "node:crypto";
import * as FS from "node:fs";
import * as Path from "node:path";

import { parsePairingLink } from "../../../clients/chrome/link/src/index.ts";
import { rustHostFixture } from "../../../tests/fixtures/rust-host/fixture.ts";
import { Connection, type Paired } from "../../../tests/oracle/tools/device.ts";
import { eventually, type Host, type HostAnswer } from "../../../tests/oracle/tools/host.ts";

const REPO = Path.resolve(import.meta.dir, "../../..");
const source = Path.resolve(process.argv[2] ?? Path.join(REPO, ".local/release/t3-mac/Cupola.app"));
if (!FS.existsSync(source)) {
  console.error(`the app is missing: ${source}`);
  process.exit(2);
}

// Short: the host's control socket lives in the data folder, and macOS caps socket paths at 104 bytes.
const work = FS.realpathSync(FS.mkdtempSync("/tmp/cupola-upgrade-"));
let failures = 0;
const check = (what: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${detail === "" ? "" : `: ${detail}`}`);
  if (!ok) failures += 1;
};
const sha256 = (path: string) => Crypto.createHash("sha256").update(FS.readFileSync(path)).digest("hex");

/** "opened" when the device's stored session opens a sealed channel and signs in; else the refusal. */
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

const app = Path.join(work, "Applications", "Cupola.app");
const data = Path.join(work, "data");
const appEnv = {
  HOME: Path.join(work, "home"),
  WONDER_DATA_DIR: data,
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  LANG: "C.UTF-8",
};
const cupola = (args: ReadonlyArray<string>) => {
  const ran = spawnSync(Path.join(app, "Contents/MacOS/cupola"), [...args], { env: appEnv, encoding: "utf8" });
  console.log(`$ cupola ${args.join(" ")}  (exit ${ran.status})\n${`${ran.stdout}${ran.stderr}`.trim()}`);
  return ran;
};

/** The oracle's view of the app's host: its loopback port, the owner's capability, plain requests. */
function appHost(port: number): Host {
  const capability = FS.readFileSync(Path.join(data, "headless/loopback-capability"), "utf8").trim();
  const base = `http://127.0.0.1:${port}`;
  const request = async (method: string, path: string, body: unknown, headers: Record<string, string>): Promise<HostAnswer> => {
    const response = await fetch(/^https?:\/\//.test(path) ? path : `${base}${path}`, {
      method,
      redirect: "manual",
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
    const text = await response.text();
    let json: unknown = null;
    try {
      json = text === "" ? null : JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, json, text, headers: response.headers };
  };
  const owner = (method: string, path: string, body?: unknown) => request(method, path, body, { "x-wonder-loopback-capability": capability });
  const unsupported = () => Promise.reject(new Error("not used by the upgrade check"));
  return {
    root: work,
    port,
    base,
    rawDir: Path.join(work, "raw"),
    literals: { [capability]: "capability" },
    owner,
    setup: owner,
    plain: (method, path, body, headers = {}) => request(method, path, body, headers),
    project: unsupported,
    chat: unsupported,
    checkpoint: unsupported,
    cupola: unsupported,
    env: appEnv,
    stop: async () => undefined,
  };
}

type Device = { id: string; label: string; kind?: string };
const deviceList = async (host: Host) => {
  const answer = (await host.owner("GET", "/api/v1/devices")).json as Array<Device> | { devices?: Array<Device> } | null;
  const devices = Array.isArray(answer) ? answer : (answer?.devices ?? []);
  return devices.map((device) => `${device.label} (${device.kind ?? "phone"}) ${device.id}`).toSorted();
};

try {
  FS.mkdirSync(appEnv.HOME, { recursive: true });
  // 1 and 2. The fixture: a Rust host's data folder, as an installed Rust Cupola leaves it, with a phone
  // and Chrome paired to it (recorded: tests/fixtures/rust-host).
  const { phone, chrome, deviceList: before } = await rustHostFixture(data);
  console.log(`Rust host devices:\n  ${before.join("\n  ")}`);
  const oldHash = sha256(Path.join(data, "wonder.sqlite3"));
  const config = JSON.parse(FS.readFileSync(Path.join(data, "headless/config.json"), "utf8")) as { listenAddr: string };
  const port = Number(config.listenAddr.split(":").at(-1));
  console.log(`fixture: ${data} (wonder.sqlite3 sha256 ${oldHash}, listen ${config.listenAddr})`);

  // 2. Install a copy and start it on the folder: LaunchServices, the upgrade step, the host.
  const ditto = spawnSync("/usr/bin/ditto", [source, app]);
  check("installed a copy of the app", ditto.status === 0, app);
  // Loopback only: no Tailscale serve on this Mac's real tailnet. Every other setting is kept.
  cupola(["setup", "--tunnel", "none", "--origin", "https://oracle-host.invalid"]);
  const started = performance.now();
  check("cupola start (through the app)", cupola(["start"]).status === 0);
  await eventually("the app's host to answer", () =>
    fetch(`http://127.0.0.1:${port}/healthz`).then((response) => response.ok, () => false),
  );
  console.log(`the upgraded host answered /healthz ${((performance.now() - started) / 1000).toFixed(2)} s after cupola start`);
  const host = appHost(port);

  // 3. The devices, as before.
  const offered = await host.owner("POST", "/api/v1/pairing/offers");
  const pin = parsePairingLink((offered.json as { url: string }).url).hostKey;
  check("the app's host offers the same host key pin", pin === phone.pin, `${pin} vs ${phone.pin}`);
  check("the phone opens a sealed session and signs in, with no re-pairing", (await opens(host, phone)) === "opened");
  check("Chrome opens a sealed session and signs in, with no re-pairing", (await opens(host, chrome)) === "opened");
  const after = await deviceList(host);
  console.log(`app host devices:\n  ${after.join("\n  ")}`);
  check("the device list is the same", JSON.stringify(after) === JSON.stringify(before));
  const log = FS.readFileSync(Path.join(data, "logs/wonder.log"), "utf8");
  const reports = log.split("\n").filter((line) => line.includes("CUPOLA_UPGRADE_REPORT "));
  const first = JSON.parse(reports[0]?.slice(reports[0].indexOf("CUPOLA_UPGRADE_REPORT ") + 22) ?? "{}") as {
    state?: string;
    ran?: Array<string>;
    tables?: Array<{ from: string; written: number }>;
  };
  console.log(
    `upgrade report: ${JSON.stringify({ state: first.state, ran: first.ran, tables: first.tables?.filter((table) => table.written > 0) })}`,
  );
  check("the app ran the upgrade's table half", first.ran?.includes("tables") === true);
  const db = new Database(Path.join(data, "t3/userdata/statev2.sqlite"), { readonly: true });
  const record = db.query("SELECT half, source, finished_at FROM cupola_upgrade ORDER BY half").all();
  db.close();
  console.log(`cupola_upgrade: ${JSON.stringify(record)}`);
  check("the upgrade is recorded in the new database", record.length >= 1);
  check("the old database is unchanged", sha256(Path.join(data, "wonder.sqlite3")) === oldHash);

  // 4. A second start: nothing to move.
  cupola(["stop"]);
  cupola(["start"]);
  await eventually("the app's host to answer again", () =>
    fetch(`http://127.0.0.1:${port}/healthz`).then((response) => response.ok, () => false),
  );
  const again = FS.readFileSync(Path.join(data, "logs/wonder.log"), "utf8")
    .split("\n")
    .filter((line) => line.includes("CUPOLA_UPGRADE_REPORT "));
  const second = JSON.parse(again[1]?.slice(again[1].indexOf("CUPOLA_UPGRADE_REPORT ") + 22) ?? "{}") as { ran?: Array<string> };
  check("the second start's upgrade does nothing", again.length === 2 && second.ran?.length === 0, again[1] ?? "no second report");
  check("the phone still opens after the restart", (await opens(host, phone)) === "opened");
  check("the old database is still unchanged", sha256(Path.join(data, "wonder.sqlite3")) === oldHash);
} catch (error) {
  check("the run finished", false, error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
  if (FS.existsSync(app)) cupola(["stop"]);
  if (process.env.CUPOLA_ACCEPT_KEEP === "1") console.log(`kept ${work}`);
  else FS.rmSync(work, { recursive: true, force: true });
}
console.log(failures === 0 ? "accept-upgrade: all checks passed" : `accept-upgrade: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
