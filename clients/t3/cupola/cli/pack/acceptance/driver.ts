/**
 * Pairs a device with an installed Cupola host, the oracle's way (tests/oracle/tools/device.ts `pair`
 * and `Connection.sealed`, on clients/chrome/link, as the extension pairs), and checks its sealed session.
 * With `--upgrade CMD`, runs CMD (the new release's install.sh) and then checks that the same device's
 * session still opens on the host that replaced the old one. One process throughout: a device key cannot
 * leave the process that made it.
 *
 *   bun driver.ts --box "docker exec -u user ... BOX" [--label NAME] [--upgrade "SHELL COMMAND"] [--origin URL]
 *
 * `--origin URL` names the `Origin` of the pairing requests on the main route, as the phone names the
 * computer's own address: the Rust host's last release (1.0.259) predates the Chrome extension and
 * refuses its origin, which is what the oracle's `pair` sends by default.
 *
 * It runs on the test machine inside the box's network namespace (clean-box.sh uses `nsenter -n`), so the
 * host's loopback address is reachable and nothing is installed in the box. `--box` runs a command in the
 * box (to read the host's settings and capability). Prints PASS/FAIL lines and one `DRIVER {json}` line;
 * exit 0 only when every check passed.
 */
import { spawnSync } from "node:child_process";

import { Connection, pair, type Paired } from "../../../../../../tests/oracle/tools/device.ts";
import type { Host, HostAnswer, Route } from "../../../../../../tests/oracle/tools/host.ts";

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
const box = option("--box");
if (box === undefined) {
  console.error('usage: bun driver.ts --box "docker exec -u user BOX" [--label NAME] [--upgrade "CMD"]');
  process.exit(2);
}
const upgrade = option("--upgrade");
const pairingOrigin = option("--origin");
const label = option("--label") ?? "Acceptance phone";

let failures = 0;
const check = (what: string, ok: boolean, detail = ""): boolean => {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${detail === "" ? "" : `: ${detail}`}`);
  if (!ok) failures += 1;
  return ok;
};

function inBox(command: string): string {
  const ran = spawnSync("sh", ["-c", `${box} sh -c '${command}'`], { encoding: "utf8" });
  if (ran.status !== 0) throw new Error(`${command}: ${ran.stderr}`);
  return ran.stdout;
}

/** The installed host as the oracle's `Host`: loopback address and the owner's capability, read in the box. */
async function attach(): Promise<Host> {
  const data = inBox('printf %s "${CUPOLA_DATA_DIR:-${WONDER_DATA_DIR:-$HOME/.cupola}}"');
  const config = JSON.parse(inBox(`cat ${data}/headless/config.json`)) as { listenAddr?: string };
  const capability = inBox(`cat ${data}/headless/loopback-capability`).trim();
  const base = `http://${config.listenAddr ?? "127.0.0.1:3777"}`;
  const deadline = Date.now() + 60_000;
  while (!(await fetch(`${base}/healthz`).then((r) => r.ok, () => false))) {
    if (Date.now() > deadline) throw new Error(`${base}/healthz did not answer within 60 s`);
    await Bun.sleep(250);
  }
  const request = async (method: string, path: string, body: unknown, headers: Record<string, string>): Promise<HostAnswer> => {
    // A whole URL is another route: the home network listener, TLS self-signed by the host key (the
    // driver checks the pairing link's pin against the host's status instead).
    const response = await fetch(/^https?:\/\//.test(path) ? path : `${base}${path}`, {
      method,
      redirect: "manual",
      ...(path.startsWith("https://") ? { tls: { rejectUnauthorized: false } } : {}),
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
  const unused = (): never => {
    throw new Error("not used by the acceptance driver");
  };
  return {
    root: data,
    port: Number(base.split(":").at(-1)),
    base,
    rawDir: "",
    literals: {},
    owner,
    setup: owner,
    plain: (method, path, body, headers = {}) =>
      request(method, path, body, pairingOrigin === undefined || headers["origin"] === undefined ? headers : { ...headers, origin: pairingOrigin }),
    project: unused,
    chat: unused,
    checkpoint: unused,
    cupola: unused,
    env: {},
    stop: async () => undefined,
  };
}

/** "opened" when the stored session opens a sealed channel, signs in and is answered; else the refusal. */
async function opens(host: Host, paired: Paired): Promise<string> {
  let connection: Connection;
  try {
    // With --origin, the session comes in as over the main route: named by that origin, which the handshake is bound to.
    const route = pairingOrigin === undefined ? undefined : { origin: pairingOrigin, base: host.base, host: new URL(pairingOrigin).host };
    connection = await Connection.sealed(host, paired, { initialize: false, ...(route === undefined ? {} : { route }) });
  } catch (error) {
    return `refused at the handshake: ${error instanceof Error ? error.message : String(error)}`;
  }
  try {
    // As runner-repair.e2e.ts: a host that does not know the session refuses the first call.
    const challenge = await connection.call("auth.challenge");
    if (challenge.error !== undefined) return `refused at auth.challenge: ${challenge.error.message}`;
    const signedIn = await connection.signIn(paired);
    if (signedIn.error !== undefined) return `refused at initialize: ${signedIn.error.message}`;
    const name = await connection.call("host.name");
    return name.error === undefined ? "opened" : `refused at host.name: ${name.error.message}`;
  } finally {
    await connection.close();
  }
}

interface Status {
  readonly hostKeyPin?: string;
  readonly hostInstallationId?: string;
  readonly state?: string;
  readonly publicOrigin?: string | null;
  readonly routes?: ReadonlyArray<{ readonly kind: string; readonly origin: string }>;
}

async function hostStatus(host: Host): Promise<Status> {
  return ((await host.owner("GET", "/api/v1/host/status")).json ?? {}) as Status;
}

/**
 * The route a phone pairs on: the main one when the host has a public origin, else the home network
 * (a computer without Tailscale or the relay; the host refuses a main-route offer until one is ready).
 */
function pairingRoute(status: Status): Route | undefined {
  if (typeof status.publicOrigin === "string" && status.publicOrigin !== "") return undefined;
  const home = status.routes?.find((route) => route.kind === "home")?.origin;
  return home === undefined ? undefined : { origin: home, base: home, host: home.slice("https://".length) };
}

const result: Record<string, unknown> = {};
try {
  const before = await attach();
  const status = await hostStatus(before);
  const route = pairingRoute(status);
  result["pairedOn"] = route === undefined ? "main" : `home ${route.origin}`;
  const started = Date.now();
  const paired = await pair(before, { label, model: "iPhone" }, route);
  result["pairMs"] = Date.now() - started;
  result["deviceId"] = paired.deviceId;
  result["pin"] = paired.pin;
  result["hostInstallationId"] = paired.hostInstallationId;
  check("paired a device (offer, claim, owner confirms, session)", paired.sessionToken !== "", `device ${paired.deviceId} on the ${String(result["pairedOn"])} route, ${String(result["pairMs"])} ms`);
  // An older host's status route does not name its key; the link's key is then compared with the new host's after the upgrade.
  if (status.hostKeyPin === undefined) console.log("     the host's status does not name its key (an older host); compared after the upgrade");
  else check("the pairing link names the host's key", paired.pin === status.hostKeyPin, `${paired.pin} vs status ${status.hostKeyPin}`);
  const devices = (await before.owner("GET", "/api/v1/devices")).json as { devices?: ReadonlyArray<{ id?: string; deviceId?: string }> } | null;
  const listed = JSON.stringify(devices ?? {}).includes(paired.deviceId);
  check("the host lists the device", listed);
  check("the device's sealed session opens and signs in", (await opens(before, paired)) === "opened");

  if (upgrade !== undefined) {
    console.log(`running the upgrade: ${upgrade}`);
    const ran = spawnSync("sh", ["-c", upgrade], { stdio: "inherit" });
    check("the upgrade command exited 0", ran.status === 0, `exit ${ran.status ?? ran.signal}`);
    const after = await attach();
    const statusAfter = await hostStatus(after);
    result["pinAfter"] = statusAfter.hostKeyPin;
    result["hostInstallationIdAfter"] = statusAfter.hostInstallationId;
    // A host with no home network route names no key in its status; the session's handshake below proves the key instead.
    if (statusAfter.hostKeyPin === undefined) console.log("     the new host's status names no key (no home network route); the handshake below checks it");
    else check("the new host keeps the host key", statusAfter.hostKeyPin === paired.pin, `${statusAfter.hostKeyPin} vs ${paired.pin}`);
    check("the new host keeps the installation id", statusAfter.hostInstallationId === paired.hostInstallationId, `${statusAfter.hostInstallationId ?? "?"} vs ${paired.hostInstallationId}`);
    const outcome = await opens(after, paired);
    result["sessionAfterUpgrade"] = outcome;
    check("the device paired before the upgrade opens its session on the new host", outcome === "opened", outcome);
  }
} catch (error) {
  check("the driver ran to the end", false, error instanceof Error ? error.message : String(error));
}
console.log(`DRIVER ${JSON.stringify({ failures, ...result })}`);
process.exit(failures === 0 ? 0 : 1);
