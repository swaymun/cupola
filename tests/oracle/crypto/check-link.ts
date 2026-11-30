// Checks every client-side vector in tests/oracle/crypto/*.json against the
// existing TypeScript client, clients/chrome/link. Run from the repository root:
//
//   (cd clients/chrome && bun install --frozen-lockfile)
//   bun tests/oracle/crypto/check-link.ts
//
// A vector is client-side when its `side` is "client" or "both" and it is not a
// `"kind": "rule"` entry. Every such id must be checked here: one left unchecked
// fails the run, so a vector added to the generator cannot pass unnoticed.
// known-differences.json lists real Rust/TypeScript client differences; each
// must fail exactly as recorded (a fixed or changed one fails the run too).
// Host-only vectors (`side: "host"`) are counted and listed, not run: the link
// has no host half. Exit 0 only when every client-side vector passes.

import sealed from "./sealed.json" with { type: "json" };
import hostProof from "./host-proof.json" with { type: "json" };
import pairing from "./pairing.json" with { type: "json" };
import actions from "./actions.json" with { type: "json" };
import known from "./known-differences.json" with { type: "json" };
import { chacha20poly1305 } from "../../../clients/chrome/link/node_modules/@noble/ciphers/chacha.js";
import {
  HostProofError, P256_SPKI_PREFIX, SealedChannel, SealedError, SealedInitiator, actionTranscript, bodySha256Hex,
  canonicalJson, concat, exportPublicJwk, fromBase64Url, fromHex, fromUtf8, handshakeNonce, hostKeyPin,
  hostProofTranscript, humanCode, importPublicJwk, keySchedule, openSealedChannel, pairingClaimBody, pairingCodeBody,
  parsePairingLink, sessionTranscript, toBase64Url, toHex, transcriptHash, utf8, verificationCode, verifyHostProof,
  verifySignature, type Bytes, type Challenge, type DevicePublicKeyJwk, type JsonValue,
} from "../../../clients/chrome/link/src/index.ts";

// --- tiny harness -----------------------------------------------------------

class Failure extends Error {}

function ok(value: unknown, message: string): asserts value {
  if (!value) throw new Failure(message);
}

function equal(actual: unknown, expected: unknown, message: string): void {
  if (actual !== expected) throw new Failure(`${message}: expected ${String(expected)}, got ${String(actual)}`);
}

async function refuses(run: () => unknown, type: new (...args: never[]) => Error, reason: string, message: string): Promise<void> {
  try {
    await run();
  } catch (error) {
    ok(error instanceof type, `${message}: expected ${type.name}(${reason}), got ${String(error)}`);
    equal((error as { reason?: string }).reason, reason, `${message} reason`);
    return;
  }
  throw new Failure(`${message}: expected ${type.name}(${reason}), but it was accepted`);
}

const checked = new Set<string>();
const failures: string[] = [];

async function check(id: string, run: () => Promise<void> | void): Promise<void> {
  if (checked.has(id)) throw new Error(`duplicate check ${id}`);
  checked.add(id);
  try {
    await run();
  } catch (error) {
    failures.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

interface Entry { id: string; side?: string; kind?: string }

/** Every object with an `id` in a vector file, at any depth. */
function entries(value: unknown, out: Entry[] = []): Entry[] {
  if (Array.isArray(value)) for (const item of value) entries(item, out);
  else if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.id === "string") out.push(record as unknown as Entry);
    for (const child of Object.values(record)) entries(child, out);
  }
  return out;
}

// --- key helpers (test-only imports of fixed scalars, as link/tests/cases.ts does) ---

const P256_PKCS8_PREFIX = fromHex("3041020100301306072a8648ce3d020106082a8648ce3d030107042730250201010420");
const X25519_PKCS8_PREFIX = fromHex("302e020100300506032b656e04220420");
const ECDSA = { name: "ECDSA", namedCurve: "P-256" } as const;

async function p256Public(scalarHex: string): Promise<{ x963: Bytes; jwk: DevicePublicKeyJwk }> {
  const key = await crypto.subtle.importKey("pkcs8", concat(P256_PKCS8_PREFIX, fromHex(scalarHex)), ECDSA, true, ["sign"]);
  const jwk = await crypto.subtle.exportKey("jwk", key);
  const x963 = concat(new Uint8Array([4]), fromBase64Url(jwk.x!), fromBase64Url(jwk.y!));
  const publicKey = await crypto.subtle.importKey("raw", x963, ECDSA, true, ["verify"]);
  return { x963, jwk: await exportPublicJwk(publicKey) };
}

async function x25519Public(scalarHex: string): Promise<Bytes> {
  const key = await crypto.subtle.importKey("pkcs8", concat(X25519_PKCS8_PREFIX, fromHex(scalarHex)), { name: "X25519" }, true, ["deriveBits"]);
  return fromBase64Url((await crypto.subtle.exportKey("jwk", key)).x!);
}

async function x25519Secret(scalarHex: string, peer: Uint8Array): Promise<Bytes> {
  const key = await crypto.subtle.importKey("pkcs8", concat(X25519_PKCS8_PREFIX, fromHex(scalarHex)), { name: "X25519" }, false, ["deriveBits"]);
  const pub = await crypto.subtle.importKey("raw", peer as Bytes, { name: "X25519" }, false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: pub } as EcdhKeyDeriveParams, key, 256));
}

/** rpc/sealed.rs `nonce`: 4 zero bytes, then the u64 counter big-endian. */
function frameNonce(counter: bigint): Bytes {
  const bytes = new Uint8Array(12);
  new DataView(bytes.buffer).setBigUint64(4, counter, false);
  return bytes;
}

const jwkOf = new Map<string, DevicePublicKeyJwk>();
for (const device of pairing.devices) jwkOf.set(device.label, device.publicJwk as DevicePublicKeyJwk);

// --- sealed.json --------------------------------------------------------------

const channelByName = new Map(sealed.channels.map((channel) => [channel.name, channel]));

for (const channel of sealed.channels) {
  await check(channel.id, async () => {
    equal(toBase64Url(await x25519Public(channel.clientPrivate)), channel.clientKey, "clientKey");
    equal(toBase64Url(await x25519Public(channel.serverPrivate)), channel.serverKey, "serverKey");
    const clientKey = fromBase64Url(channel.clientKey), serverKey = fromBase64Url(channel.serverKey);
    const initiator = await SealedInitiator.fromPrivateKey(fromHex(channel.clientPrivate));
    equal(toHex(await initiator.sharedSecret(serverKey)), channel.sharedSecret, "client shared secret");
    equal(toHex(await x25519Secret(channel.serverPrivate, clientKey)), channel.sharedSecret, "host shared secret");
    equal(initiator.hello(), channel.hello, "hello");
    equal(toHex(await transcriptHash(clientKey, serverKey)), channel.transcriptHashHex, "transcript hash");
    equal(await handshakeNonce(clientKey, serverKey), channel.handshakeNonce, "handshake nonce");
    const keys = await keySchedule(fromHex(channel.sharedSecret), clientKey, serverKey);
    equal(toHex(keys.toHost), channel.clientToHostKey, "clientToHostKey");
    equal(toHex(keys.toClient), channel.hostToClientKey, "hostToClientKey");
    const { x963 } = await p256Public(channel.hostSecret);
    const spki = concat(P256_SPKI_PREFIX, x963);
    equal(await hostKeyPin(spki), channel.hostKeyPin, "host key pin");
    const welcome = JSON.parse(channel.welcome);
    equal(welcome.proof.hostKey, toBase64Url(spki), "welcome hostKey");
    await verifyHostProof(channel.hostKeyPin, channel.origin, channel.handshakeNonce, welcome.proof);
    await refuses(() => verifyHostProof(channel.hostKeyPin, channel.otherOrigin, channel.handshakeNonce, welcome.proof), HostProofError, "invalidSignature", "other origin");
    // The client: seals its frames byte for byte, opens the host's.
    const client = await openSealedChannel(initiator, channel.welcome, { pin: channel.hostKeyPin, origin: channel.origin });
    const host = new SealedChannel(keys.toClient, keys.toHost);
    for (const [i, frame] of channel.frames.entries()) {
      const bytes = fromBase64Url(frame.sealed);
      if (frame.direction === "clientToHost") {
        equal(toBase64Url(client.seal(frame.plaintext)), frame.sealed, `client seals frame ${i}`);
        equal(host.openText(bytes), frame.plaintext, `host opens frame ${i}`);
      } else {
        equal(toBase64Url(host.seal(frame.plaintext)), frame.sealed, `host seals frame ${i}`);
        equal(client.openText(bytes), frame.plaintext, `client opens frame ${i}`);
      }
      equal(bytes.length, utf8(frame.plaintext).length + sealed.constants.tagBytes, `frame ${i} length`);
    }
  });
}

await check("sealed.nonces+counterFrames", () => {
  for (const nonce of sealed.nonces) equal(toHex(frameNonce(BigInt(nonce.counter))), nonce.nonceHex, `nonce ${nonce.counter}`);
  const channel = channelByName.get("seeded-renewal")!;
  for (const frame of sealed.counterFrames) {
    const key = fromHex(channel[frame.key as "clientToHostKey"]);
    const cipher = chacha20poly1305(key, frameNonce(BigInt(frame.counter)));
    equal(toBase64Url(cipher.encrypt(utf8(frame.plaintext))), frame.sealed, `seal at counter ${frame.counter}`);
    equal(fromUtf8(chacha20poly1305(key, frameNonce(BigInt(frame.counter))).decrypt(fromBase64Url(frame.sealed))), frame.plaintext, `open at counter ${frame.counter}`);
  }
  // Counter 0 through the link's own channel equals the rule.
  const zero = sealed.counterFrames.find((frame) => frame.counter === "0")!;
  const own = new SealedChannel(fromHex(channel.clientToHostKey), fromHex(channel.hostToClientKey));
  equal(toBase64Url(own.seal(zero.plaintext)), zero.sealed, "link channel at counter 0");
});

for (const vector of sealed.frameErrors) {
  await check(vector.id, async () => {
    const channel = channelByName.get(vector.channel)!;
    const incoming = fromHex(channel[vector.openWith as "clientToHostKey" | "hostToClientKey"]);
    const opener = new SealedChannel(new Uint8Array(32), incoming);
    for (const [i, step] of vector.steps.entries()) {
      const bytes = fromBase64Url(step.sealed);
      if ("error" in step) await refuses(() => opener.open(bytes), SealedError, step.error as string, `step ${i}`);
      else equal(opener.openText(bytes), step.opens, `step ${i} opens`);
    }
  });
}

for (const vector of sealed.welcomes) {
  await check(vector.id, async () => {
    const channel = channelByName.get(vector.channel)!;
    const initiator = await SealedInitiator.fromPrivateKey(fromHex(channel.clientPrivate));
    const expect = { pin: vector.pin, origin: vector.origin };
    if ("error" in vector) {
      await refuses(() => initiator.finish(vector.welcome, expect), SealedError, vector.error as string, "finish");
      return;
    }
    const opened = await initiator.finish(vector.welcome, expect);
    const reference = new SealedChannel(fromHex(vector.clientToHostKey!), fromHex(vector.hostToClientKey!));
    equal(toBase64Url(opened.seal("probe")), toBase64Url(reference.seal("probe")), "channel keys");
  });
}

// --- host-proof.json -----------------------------------------------------------

for (const key of hostProof.keys) {
  await check(`hostKey.${key.label}`, async () => {
    const { x963 } = await p256Public(key.secretHex);
    const spki = concat(P256_SPKI_PREFIX, x963);
    equal(toHex(spki), key.spkiHex, "spki");
    equal(toBase64Url(spki), key.hostKey, "hostKey");
    equal(await hostKeyPin(spki), key.pin, "pin");
  });
}

const pinOf = new Map(hostProof.keys.map((key) => [key.label, key.pin]));
for (const vector of hostProof.proofs) {
  await check(vector.id, async () => {
    equal(fromUtf8(hostProofTranscript(vector.origin, vector.nonce)), vector.transcript, "transcript");
    await verifyHostProof(pinOf.get(vector.key)!, vector.origin, vector.nonce, vector.proof);
  });
}

for (const vector of hostProof.checks) {
  await check(vector.id, async () => {
    const run = () => verifyHostProof(vector.pin, vector.origin, vector.nonce, vector.proof);
    if ("error" in vector) await refuses(run, HostProofError, vector.error as string, "verifyHostProof");
    else await run();
  });
}

// --- pairing.json ----------------------------------------------------------------

for (const device of pairing.devices) {
  await check(device.id, async () => {
    const { x963, jwk } = await p256Public(device.privateKeyHex);
    equal(toHex(x963), device.publicKeyX963Hex, "x963");
    equal(canonicalJson(jwk as unknown as JsonValue), canonicalJson(device.publicJwk as JsonValue), "jwk");
  });
}

for (const vector of pairing.sessionTranscripts) {
  await check(vector.id, async () => {
    // u64 times beyond 2^53 lose precision as JSON numbers; the exact text is beside them.
    const challenge: Challenge = { ...vector.challenge, issuedAtMs: BigInt(vector.issuedAtMsText), expiresAtMs: BigInt(vector.expiresAtMsText) };
    const bytes = sessionTranscript(challenge);
    equal(toHex(bytes), vector.transcriptHex, "transcript");
    equal(await verificationCode(challenge), vector.verificationCode, "verification code");
    for (const signed of vector.signatures) {
      const key = await importPublicJwk(jwkOf.get(signed.device)!);
      ok(await verifySignature(key, signed.signature, bytes), `${signed.device} signature verifies`);
      ok(!(await verifySignature(key, signed.signature, concat(bytes, new Uint8Array([0])))), `${signed.device} signature over other bytes`);
    }
  });
}

for (const vector of pairing.links) {
  await check(vector.id, () => {
    const parsed = parsePairingLink(vector.link);
    equal(canonicalJson(parsed as unknown as JsonValue), canonicalJson({
      origin: vector.origin, offerId: vector.offerId, secret: vector.secret,
      hostInstallationId: vector.hostInstallationId, hostKey: vector.hostKey,
    }), "parsed link");
    equal(humanCode(parsed.secret), vector.humanCode, "human code");
  });
}

const linkById = new Map(pairing.links.map((link) => [link.id, link]));
for (const vector of pairing.bodies) {
  await check(vector.id, () => {
    const jwk = jwkOf.get(vector.device)!;
    const body = "link" in vector
      ? pairingClaimBody(parsePairingLink(linkById.get(vector.link!)!.link), jwk, { label: vector.label, model: vector.model })
      : pairingCodeBody(vector.typed!, jwk, { label: vector.label, model: vector.model, sessionExpiration: vector.sessionExpiration as "1d" });
    equal(canonicalJson(body as unknown as JsonValue), canonicalJson(vector.body as JsonValue), "body");
  });
}

// --- actions.json --------------------------------------------------------------------

const actionJwk = new Map(actions.devices.map((device) => [device.label, device.publicJwk as DevicePublicKeyJwk]));
await check("actions.devices", async () => {
  for (const device of actions.devices) {
    const { jwk } = await p256Public(device.privateKeyHex);
    equal(canonicalJson(jwk as unknown as JsonValue), canonicalJson(device.publicJwk as JsonValue), device.label);
  }
});

for (const vector of actions.signed) {
  await check(vector.id, async () => {
    equal(canonicalJson(vector.body as JsonValue), vector.canonicalBody, "canonical body");
    equal(await bodySha256Hex({ json: vector.body as JsonValue }), vector.fields.bodySha256, "bodySha256");
    const bytes = actionTranscript(vector.fields);
    equal(toHex(bytes), vector.transcriptHex, "transcript");
    ok(await verifySignature(await importPublicJwk(actionJwk.get(vector.device)!), vector.signature, bytes), "signature verifies");
  });
}

for (const vector of actions.checks) {
  if (vector.side === "host") continue;
  await check(vector.id, async () => {
    // What the device's key verifies; the host's binding refusals are host-only.
    const key = await importPublicJwk(actionJwk.get("device/1")!);
    const valid = await verifySignature(key, vector.signature, fromHex(vector.checkedTranscriptHex));
    equal(valid, "valid" in vector, "signature verdict");
  });
}

// --- coverage and summary ---------------------------------------------------------------

const files = { "sealed.json": sealed, "host-proof.json": hostProof, "pairing.json": pairing, "actions.json": actions };
let clientCount = 0, hostCount = 0, ruleCount = 0;
for (const [name, file] of Object.entries(files)) {
  const all = entries(file);
  const client = all.filter((entry) => entry.kind !== "rule" && (entry.side === "client" || entry.side === "both"));
  const host = all.filter((entry) => entry.kind !== "rule" && entry.side === "host");
  const rules = all.filter((entry) => entry.kind === "rule");
  clientCount += client.length; hostCount += host.length; ruleCount += rules.length;
  for (const entry of client) if (!checked.has(entry.id)) failures.push(`${name} ${entry.id}: client-side vector not checked by check-link.ts`);
  console.log(`${name}: ${client.length} client-side vectors checked, ${host.length} host-only, ${rules.length} rules`);
}
console.log(`${checked.size} checks run (${clientCount} client-side vector ids, plus group checks); ${hostCount} host-only and ${ruleCount} rule entries are for the host port`);
// Known differences (known-differences.json): each must still fail with exactly its recorded message.
const knownById = new Map(known.differences.map((entry) => [entry.id, entry]));
const unexpected = failures.filter((failure) => {
  const entry = knownById.get(failure.slice(0, failure.indexOf(":")));
  return !(entry && failure === `${entry.id}: ${entry.observed}`);
});
for (const entry of known.differences) {
  if (!failures.includes(`${entry.id}: ${entry.observed}`)) unexpected.push(`${entry.id}: listed in known-differences.json but did not fail as recorded; update or remove the entry`);
}
for (const entry of known.differences) console.log(`KNOWN DIFFERENCE ${entry.id}: ${entry.observed}`);
if (unexpected.length > 0) {
  console.log(`\nFAILED ${unexpected.length}:`);
  for (const failure of unexpected) console.log(`  ${failure}`);
  process.exit(1);
}
const passed = clientCount - known.differences.length;
console.log(`PASS: ${passed} of ${clientCount} client-side vectors match clients/chrome/link; ${known.differences.length} known difference(s) listed above`);
