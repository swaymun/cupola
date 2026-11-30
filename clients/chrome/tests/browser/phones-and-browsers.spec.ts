/**
 * Settings → Connections → Phones and browsers (W18-UI-PAIRING), against a throwaway Cupola host
 * (tsHost.ts) in throwaway profiles: this browser pairs with `cupola allow`, then from Settings
 * - asks the computer for a pairing offer (QR code, six-digit code, countdown), a scripted phone
 *   types that code (`POST /api/v1/pairing/code`, as Cupola on the phone does), Settings shows its
 *   name, the six digits the phone shows are typed and approved, the phone signs in, and it is listed;
 * - removes it after confirming, and the phone's session stops working;
 * - connects a second browser (its own throwaway profile) by typing the code its connect page shows;
 * - and a caller without a paired device's session is refused by the device routes.
 *
 * Captures and the log go to .local/evidence/W18-UI-PAIRING/ui/<phase>/ (`CUPOLA_EVIDENCE_PHASE`,
 * default "after").
 */
import * as FS from "node:fs";
import * as Path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";

import { type Challenge, DeviceIdentity, pairingCodeBody, signChallenge, verificationCode } from "../../link/src/index.ts";

import { EXTENSION_ID, launchWithExtension, type LoadedExtension } from "./extension.ts";
import { pairWithCommand, readCommand } from "./pairing.ts";
import { startTsHost, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const phase = process.env.CUPOLA_EVIDENCE_PHASE ?? "after";
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-UI-PAIRING/ui", phase);

test.setTimeout(240_000);

let host: TsHost | undefined;
const browsers: Array<LoadedExtension> = [];

test.afterEach(async () => {
  for (const loaded of browsers.splice(0)) await loaded.close();
  await host?.stop();
  host = undefined;
});

/** One request to the host's own listener from outside, as a phone or a stranger sends it. */
async function fromOutside(port: number, method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let json: unknown = undefined;
  try {
    json = text === "" ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, text, json };
}

async function capture(target: Page | Locator, name: string): Promise<void> {
  await target.screenshot({ path: Path.join(evidenceDir, name), ...("goto" in target ? { fullPage: true } : {}) });
}

test("Phones and browsers: pair a phone with its code, approve it, list it, remove it, and connect another browser", async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  const log: Array<string> = [];
  const note = (line: string) => {
    log.push(line);
    console.log(line);
  };
  host = await startTsHost({ hostName: "Studio computer" });
  const loaded = await launchWithExtension();
  browsers.push(loaded);
  const page = await loaded.context.newPage();
  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.goto(`${origin}/pair.html`);
  await pairWithCommand(page, host);
  note(`browser paired with the throwaway host on 127.0.0.1:${host.port} (data ${host.dataDir})`);

  // A stranger: no paired device's session.
  for (const [method, path] of [
    ["POST", "/api/v1/devices/pairing/offers"],
    ["GET", "/api/v1/devices/pairing/pending"],
    ["POST", "/api/v1/devices/pairing/allow"],
  ] as const) {
    const refused = await fromOutside(host.port, method, path, { origin: host.publicOrigin }, method === "GET" ? undefined : { code: "123456" });
    note(`unpaired ${method} ${path} -> ${refused.status} ${refused.text}`);
    expect(refused.status).toBe(401);
  }

  await page.goto(`${origin}/index.html#/settings/connections`);
  const section = page.locator("section#phones-and-browsers");
  await expect(section).toBeVisible({ timeout: 30_000 });
  await expect(section.getByTestId("paired-device")).toHaveCount(1, { timeout: 30_000 });
  await expect(section.getByTestId("paired-device-name")).toContainText("This browser");
  await section.scrollIntoViewIfNeeded();
  await capture(section, "1-section.png");
  note(`section: ${(await section.innerText()).replace(/\s*\n\s*/g, " | ")}`);

  // Pair a phone: the offer.
  await section.getByTestId("pair-phone-start").click();
  await expect(section.getByTestId("pair-phone")).toHaveAttribute("data-state", "offer", { timeout: 30_000 });
  const code = (await section.getByTestId("pair-phone-code").innerText()).replace(/\s/g, "");
  expect(code).toMatch(/^[A-Z0-9_-]{10}$/);
  // The address `cupola pair` picks: this host's main route (WONDER_PUBLIC_ORIGIN).
  await expect(section.getByTestId("pair-phone-address")).toHaveText(host.publicOrigin);
  await expect(section.locator("[data-testid=pair-phone-offer] svg")).toBeVisible();
  await expect(section.getByTestId("pair-phone-expiry")).toContainText(/Expires in \d+:\d\d/);
  await capture(section, "2-offer.png");
  note(`offer shown: address ${await section.getByTestId("pair-phone-address").innerText()}, code ${code}, ${await section.getByTestId("pair-phone-expiry").innerText()}`);

  // The phone types the code (Cupola on the phone: Add computer).
  const phone = await DeviceIdentity.generate();
  const claim = await fromOutside(
    host.port,
    "POST",
    "/api/v1/pairing/code",
    { origin: host.publicOrigin },
    pairingCodeBody(code, phone, { label: "Test iPhone", model: "iPhone", sessionExpiration: "never" }),
  );
  expect(claim.status, claim.text).toBe(200);
  const claimed = claim.json as { deviceId: string; challenge: Challenge };
  const phoneCode = await verificationCode(claimed.challenge);
  note(`phone claimed the offer as ${claimed.deviceId}; it shows ${phoneCode}`);

  await expect(section.getByTestId("pair-phone")).toHaveAttribute("data-state", "claimed", { timeout: 30_000 });
  await expect(section.getByTestId("pair-phone-waiting-name")).toContainText("Test iPhone");
  // A wrong code first: refused in plain words, the phone still waits.
  const wrong = phoneCode === "000000" ? "111111" : "000000";
  await section.getByTestId("pair-phone-code-input").fill(wrong);
  await section.getByTestId("pair-phone-approve").click();
  await expect(section.getByTestId("pair-phone-waiting-failure")).toContainText("doesn't match", { timeout: 30_000 });
  await capture(section, "3-claimed-wrong-code.png");
  note(`wrong code: ${await section.getByTestId("pair-phone-waiting-failure").innerText()}`);
  await section.getByTestId("pair-phone-code-input").fill(`${phoneCode.slice(0, 3)} ${phoneCode.slice(3)}`);
  // Typing again clears the refusal: it was about the code that is no longer there.
  await expect(section.getByTestId("pair-phone-waiting-failure")).toHaveCount(0);
  await capture(section, "4-claimed-right-code.png");
  await section.getByTestId("pair-phone-approve").click();
  await expect(section.getByTestId("pair-phone")).toHaveAttribute("data-state", "idle", { timeout: 30_000 });
  await expect(section.getByTestId("pair-phone")).toContainText("“Test iPhone” is connected.");

  // The phone signs in with its approved key.
  const session = await fromOutside(host.port, "POST", "/api/v1/pairing/session", { origin: host.publicOrigin }, await signChallenge(claimed.challenge, phone));
  expect(session.status, session.text).toBe(200);
  const { sessionToken, csrfToken } = session.json as { sessionToken: string; csrfToken: string };
  const asPhone = { origin: host.publicOrigin, cookie: `__Host-wonder_session=${sessionToken}`, "x-wonder-csrf": csrfToken };
  const phoneList = await fromOutside(host.port, "GET", "/api/v1/devices", asPhone);
  expect(phoneList.status).toBe(200);
  note(`phone signed in: GET /api/v1/devices as the phone -> ${phoneList.status}`);

  const phoneRow = section.locator(`[data-testid=paired-device][data-device-id="${claimed.deviceId}"]`);
  await expect(phoneRow).toBeVisible({ timeout: 30_000 });
  await expect(phoneRow).toContainText("Test iPhone");
  await expect(phoneRow).toContainText("Phone ·");
  await capture(section, "5-approved-listed.png");
  note(`listed: ${(await phoneRow.innerText()).replace(/\s*\n\s*/g, " | ")}`);
  const listed = await host.api<Array<{ id: string; label: string; revokedAt: string | null }>>("GET", "/api/v1/devices");
  note(`host devices after approve: ${listed.map((device) => `${device.label}${device.revokedAt === null ? "" : " (removed)"}`).join(", ")}`);

  // Remove, confirmed.
  await phoneRow.getByTestId("paired-device-remove").click();
  await expect(phoneRow).toContainText("Remove Test iPhone?");
  await capture(section, "6-remove-confirm.png");
  await phoneRow.getByTestId("paired-device-remove-confirm").click();
  await expect(phoneRow).toHaveCount(0, { timeout: 30_000 });
  // A removed phone is no longer said to be connected.
  await expect(section.getByTestId("pair-phone")).not.toContainText("Test iPhone");
  await capture(section, "7-removed.png");
  const afterRemove = await fromOutside(host.port, "GET", "/api/v1/devices", asPhone);
  note(`removed: the phone's GET /api/v1/devices -> ${afterRemove.status} ${afterRemove.text}`);
  expect(afterRemove.status).toBe(401);
  const revoked = (await host.api<Array<{ id: string; revokedAt: string | null }>>("GET", "/api/v1/devices")).find((device) => device.id === claimed.deviceId);
  note(`host device row after remove: revokedAt ${revoked?.revokedAt}`);
  expect(revoked?.revokedAt).not.toBeNull();

  // Connect another browser: its connect page shows `cupola allow 123 456`; type the code here.
  const other = await launchWithExtension();
  browsers.push(other);
  const otherPage = await other.context.newPage();
  await otherPage.goto(`${origin}/pair.html`);
  await expect(otherPage.getByTestId("first-run-no-host")).toBeVisible({ timeout: 30_000 });
  await otherPage.getByText("Cupola uses another port on this computer").click();
  await otherPage.getByTestId("pair-port").fill(String(host.port));
  const { command } = await readCommand(otherPage);
  const allowCode = command.replace("cupola allow ", "");
  note(`second browser shows: ${command}`);
  await page.bringToFront();
  await section.getByTestId("allow-browser-input").fill("999 999");
  await section.getByTestId("allow-browser-submit").click();
  await expect(section.getByTestId("allow-browser-failure")).toContainText("doesn't match", { timeout: 30_000 });
  note(`wrong connect code: ${await section.getByTestId("allow-browser-failure").innerText()}`);
  await section.getByTestId("allow-browser-input").fill(allowCode);
  await section.getByTestId("allow-browser-submit").click();
  await expect(section.getByTestId("allow-browser")).toContainText("is connected", { timeout: 30_000 });
  await expect(otherPage.getByTestId("pair-connected")).toHaveAttribute("data-connection", "connected", { timeout: 30_000 });
  await expect(section.getByTestId("paired-device")).toHaveCount(2, { timeout: 30_000 });
  await capture(section, "8-browser-allowed.png");
  note(`allowed: ${(await section.getByTestId("allow-browser").innerText()).replace(/\s*\n\s*/g, " | ")}`);
  note(`section after: ${(await section.innerText()).replace(/\s*\n\s*/g, " | ")}`);
  await capture(page, "9-connections-page.png");

  const hostLines = host
    .output()
    .split("\n")
    .filter((line) => /pair|device|revok|allow|enrol/i.test(line));
  FS.writeFileSync(Path.join(evidenceDir, "host.log"), host.output());
  note(`host log lines about pairing and devices (${hostLines.length}):\n${hostLines.slice(-40).join("\n")}`);
  FS.writeFileSync(Path.join(evidenceDir, "phones-and-browsers.log"), `${log.join("\n")}\n`);
});
