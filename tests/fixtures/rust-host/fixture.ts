// A Rust host's data folder with a phone and Chrome paired to it, recorded before the Rust host
// was retired (README.md beside this file says from which build, and how). The upgrade's
// acceptance tests start Cupola's server on a copy of it instead of starting a Rust host.
import { Database } from "bun:sqlite";
import * as FS from "node:fs";
import * as Path from "node:path";

import { DeviceIdentity, type DevicePublicKeyJwk } from "../../../clients/chrome/link/src/index.ts";
import type { Paired } from "../../oracle/tools/device.ts";

const HERE = import.meta.dirname;
/** The data folder as the Rust host left it (`wonder.sqlite3` is one consistent file, no WAL). */
export const RUST_HOST_DATA = Path.join(HERE, "data");

interface RecordedDevice {
  readonly label: string;
  readonly privateJwk: DevicePublicKeyJwk & { readonly d: string };
  readonly deviceId: string;
  readonly sessionToken: string;
  readonly csrfToken: string;
  readonly pin: string;
  readonly hostInstallationId: string;
}

interface Recorded {
  /** When the Rust host was stopped. Its sessions last an hour from sign-in. */
  readonly recordedAtMs: number;
  readonly phone: RecordedDevice;
  readonly chrome: RecordedDevice;
  /** `GET /api/v1/devices` as the Rust host answered its owner, one `label (kind) id` per device, sorted. */
  readonly deviceList: ReadonlyArray<string>;
}

export interface RustHostFixture {
  /** The paired phone: its key, and the session the Rust host gave it. */
  readonly phone: Paired;
  /** The paired Chrome extension. */
  readonly chrome: Paired;
  readonly deviceList: ReadonlyArray<string>;
}

const ECDSA = { name: "ECDSA", namedCurve: "P-256" } as const;

/** The device as the pairing driver holds it: the recorded key, not extractable, as a real device's. */
async function device(recorded: RecordedDevice): Promise<Paired> {
  const { d: _private, ...publicJwk } = recorded.privateJwk;
  const identity = await DeviceIdentity.fromKeyPair({
    privateKey: await crypto.subtle.importKey("jwk", recorded.privateJwk, ECDSA, false, ["sign"]),
    publicKey: await crypto.subtle.importKey("jwk", publicJwk, ECDSA, true, ["verify"]),
  });
  return {
    identity,
    deviceId: recorded.deviceId,
    sessionToken: recorded.sessionToken,
    csrfToken: recorded.csrfToken,
    pin: recorded.pin,
    hostInstallationId: recorded.hostInstallationId,
  };
}

/**
 * Copies the recorded data folder to `to` (which must not exist) and returns its paired devices.
 * The copy is as the Rust host would leave it if it stopped now: every time-limited session keeps
 * the life it had left when the fixture was recorded. Nothing else differs from the recording.
 */
export async function rustHostFixture(to: string): Promise<RustHostFixture> {
  FS.cpSync(RUST_HOST_DATA, to, { recursive: true, errorOnExist: true, force: false });
  for (const mode of ["host-key", "headless/config.json", "headless/loopback-capability"]) FS.chmodSync(Path.join(to, mode), 0o600);
  const recorded = JSON.parse(FS.readFileSync(Path.join(HERE, "devices.json"), "utf8")) as Recorded;
  const database = Path.join(to, "wonder.sqlite3");
  const db = new Database(database);
  db.run("UPDATE sessions SET expires_at_ms = expires_at_ms + ?", [Date.now() - recorded.recordedAtMs]);
  db.close();
  for (const beside of ["-wal", "-shm", "-journal"]) {
    if (FS.existsSync(database + beside)) throw new Error(`${database}${beside} was left behind: the copy is not one consistent file`);
  }
  return { phone: await device(recorded.phone), chrome: await device(recorded.chrome), deviceList: recorded.deviceList };
}
