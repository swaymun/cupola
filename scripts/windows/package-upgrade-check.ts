#!/usr/bin/env bun
/**
 * Upgrade over the Rust host, as a phone sees it: starts a packaged Cupola host
 * (scripts/windows/t3-package.ts) on a Rust host's data folder with a paired phone (the recorded one,
 * tests/fixtures/rust-host) and checks that the phone still gets in. Uses the oracle driver's own
 * host and device code (tests/oracle/tools), so a "pass" means what an oracle replay means.
 *
 *   bun scripts/windows/package-upgrade-check.ts --packaged <launcher> [--out FILE]
 *
 * `--packaged` is a launcher the driver starts as its host (scripts/windows/package-check writes one
 * for a Linux verification stage). The checks:
 *
 * - the phone paired with the Rust host is in the packaged host's device list, and the list is the
 *   one the Rust host gave its owner;
 * - its sealed channel opens against the host key it pinned at pairing, its session signs in, and
 *   `host.name` answers inside it;
 * - a second device pairs with the packaged host and is told the same host installation id.
 *
 * Exits 1 on the first failed check; writes a JSON report to --out.
 */
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";

import { rustHostFixture } from "../../tests/fixtures/rust-host/fixture.ts";
import { Connection, pair, type Paired } from "../../tests/oracle/tools/device.ts";
import { startHost, type Host } from "../../tests/oracle/tools/host.ts";

function option(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
}
const packaged = option("packaged");
const out = option("out");
if (packaged === undefined) {
  console.error("usage: package-upgrade-check.ts --packaged LAUNCHER [--out FILE]");
  process.exit(2);
}

const report: Array<{ check: string; ok: boolean; detail?: unknown }> = [];
function check(name: string, ok: boolean, detail?: unknown): void {
  report.push({ check: name, ok, ...(detail === undefined ? {} : { detail }) });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`);
}

const scratch = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-upgrade-"));
const data = Path.join(scratch, "data");
let after: Host | undefined;

async function hostName(target: Host, device: Paired): Promise<unknown> {
  const sealed = await Connection.sealed(target, device);
  try {
    return (await sealed.call("host.name")).result;
  } finally {
    await sealed.close();
  }
}

let failed = false;
try {
  const { phone, deviceList } = await rustHostFixture(data);
  const kept = FS.readdirSync(data).sort();

  const begun = performance.now();
  after = await startHost({ wonderd: Path.resolve(packaged), rawDir: Path.join(scratch, "raw"), env: { WONDER_DATA_DIR: data }, chats: "t3" });
  console.log(`started ${Path.basename(packaged)} in ${Math.round(performance.now() - begun)} ms`);
  const devices = (await after.owner("GET", "/api/v1/devices")).json as Array<{ id: string; label: string; kind?: string; revokedAt: unknown }>;
  check(
    "the packaged host lists the phone paired with the Rust host",
    devices.some((device) => device.id === phone.deviceId && device.revokedAt === null),
    { devices, dataFolder: kept },
  );
  const listed = devices.map((device) => `${device.label} (${device.kind ?? "phone"}) ${device.id}`).sort();
  check("its device list is the Rust host's", JSON.stringify(listed) === JSON.stringify(deviceList), { before: deviceList, after: listed });
  const name = await hostName(after, phone).catch((error: unknown) => ({ error: String(error) }));
  check("its sealed channel opens on the pinned host key, signs in and answers host.name", typeof name === "object" && name !== null && !("error" in name), name);
  const second = await pair(after, { label: "New phone", model: "iPhone12,1" });
  check("a new phone pairs with the packaged host", second.deviceId !== "" && second.deviceId !== phone.deviceId);
  check("the host installation id and key carry over", second.hostInstallationId === phone.hostInstallationId && second.pin === phone.pin, {
    before: [phone.hostInstallationId, phone.pin],
    after: [second.hostInstallationId, second.pin],
  });
} catch (error) {
  check("the upgrade ran to the end", false, String(error instanceof Error ? (error.stack ?? error.message) : error));
} finally {
  await after?.stop().catch(() => undefined);
  FS.rmSync(scratch, { recursive: true, force: true });
  failed = report.some((entry) => !entry.ok);
  if (out !== undefined) FS.writeFileSync(out, `${JSON.stringify({ passed: !failed, report }, null, 2)}\n`);
  console.log(failed ? "upgrade check FAILED" : "upgrade check passed");
}
process.exit(failed ? 1 : 0);
