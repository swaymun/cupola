// Every case here runs in bun (tests/link.test.ts) and in headless Chromium
// (tests/browser/run.ts). The vectors are read from the repository's contract
// files, never copied, so a regenerated vector reaches these tests unchanged.

import signing from "../../../../tests/contracts/native/signing-v1.json" with { type: "json" };
import sealed from "../../../../tests/contracts/native/sealed-v1.json" with { type: "json" };
import {
  DeviceIdentity, HostProofError, P256_SPKI_PREFIX, PairingLinkError, ChallengeError, SealedChannel, SealedError,
  SealedInitiator, actionTranscript, bodySha256Hex, canonicalJson, concat, exportPublicJwk, fromBase64Url, fromHex,
  fromUtf8, handshakeNonce, hostKeyPin, hostProofTranscript, humanCode, importPublicJwk, isPin, keySchedule,
  openSealedChannel, pairingClaimBody, pairingCodeBody, parseAddress, parsePairingLink, sessionTranscript, sha256,
  signChallenge, jwkThumbprint, keyFingerprint, toBase64Url, toHex, utf8, validateChallenge, verificationCode, verificationCodeDisplay, verifyHostProof, verifySignature,
  type Bytes, type Challenge,
} from "../src/index.ts";
import { bytesEqual, deepEqual, equal, ok, rejects, type Case } from "./assert.ts";

// --- helpers (test-only key imports from fixed scalars) ---------------------

const P256_PKCS8_PREFIX = fromHex("3041020100301306072a8648ce3d020106082a8648ce3d030107042730250201010420");
const X25519_PKCS8_PREFIX = fromHex("302e020100300506032b656e04220420");
const ECDSA = { name: "ECDSA", namedCurve: "P-256" } as const;

/** A P-256 key pair from a raw scalar; the private half is non-extractable. */
async function p256FromScalar(scalar: Uint8Array): Promise<{ pair: CryptoKeyPair; x963: Bytes }> {
  const pkcs8 = concat(P256_PKCS8_PREFIX, scalar);
  // An extractable copy only to learn the public point; it is dropped here.
  const probe = await crypto.subtle.importKey("pkcs8", pkcs8, ECDSA, true, ["sign"]);
  const jwk = await crypto.subtle.exportKey("jwk", probe);
  const x963 = concat(new Uint8Array([4]), fromBase64Url(jwk.x!), fromBase64Url(jwk.y!));
  const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, ECDSA, false, ["sign"]);
  const publicKey = await crypto.subtle.importKey("raw", x963, ECDSA, true, ["verify"]);
  return { pair: { privateKey, publicKey }, x963 };
}

async function x25519Public(scalar: Uint8Array): Promise<Bytes> {
  const key = await crypto.subtle.importKey("pkcs8", concat(X25519_PKCS8_PREFIX, scalar), { name: "X25519" }, true, ["deriveBits"]);
  return fromBase64Url((await crypto.subtle.exportKey("jwk", key)).x!);
}

async function x25519Secret(scalar: Uint8Array, peer: Uint8Array): Promise<Bytes> {
  const key = await crypto.subtle.importKey("pkcs8", concat(X25519_PKCS8_PREFIX, scalar), { name: "X25519" }, false, ["deriveBits"]);
  const pub = await crypto.subtle.importKey("raw", peer as Bytes, { name: "X25519" }, false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: pub } as EcdhKeyDeriveParams, key, 256));
}

/** The host's half, as rpc/sealed.rs `accept` runs it, for round-trip tests. */
async function hostAccept(hello: string, hostKey: CryptoKeyPair, origin: string): Promise<{ welcome: string; channel: SealedChannel }> {
  const clientKey = fromBase64Url(JSON.parse(hello).clientKey);
  const server = (await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair;
  const serverKey = new Uint8Array(await crypto.subtle.exportKey("raw", server.publicKey));
  const peer = await crypto.subtle.importKey("raw", clientKey, { name: "X25519" }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: peer } as EcdhKeyDeriveParams, server.privateKey, 256));
  const nonce = await handshakeNonce(clientKey, serverKey);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, hostKey.privateKey, hostProofTranscript(origin, nonce)));
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", hostKey.publicKey));
  const keys = await keySchedule(secret, clientKey, serverKey);
  const welcome = JSON.stringify({ serverKey: toBase64Url(serverKey), proof: { hostKey: toBase64Url(spki), signature: toBase64Url(signature) } });
  return { welcome, channel: new SealedChannel(keys.toClient, keys.toHost) };
}

// The transcript fields tests/contracts/native/verify-signing.swift signs.
const SESSION_CHALLENGE: Challenge = {
  challengeId: "challenge-01", deviceId: "device-01", nonce: "nonce-01", origin: "https://wonder.example.ts.net",
  hostInstallationId: "install-1", issuedAtMs: 1000, expiresAtMs: 61000,
};
const ACTION = {
  action: "approval.resolve", target: "/api/v1/approvals/approval-1/resolve",
  bodySha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", actionNonce: "nonce-1",
  sessionBinding: "session-1", deviceId: "device-01", hostInstallationId: "install-1", issuedAtMs: 1000, expectedState: "pending",
};
const vectorTranscripts = () => [sessionTranscript(SESSION_CHALLENGE), actionTranscript(ACTION)];

async function vectorPublicKey(): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", fromHex(signing.publicKeyX963Hex), ECDSA, true, ["verify"]);
}

async function vectorChannel(): Promise<SealedChannel> {
  const initiator = await SealedInitiator.fromPrivateKey(fromHex(sealed.clientPrivate));
  return openSealedChannel(initiator, sealed.welcome, { pin: sealed.hostKeyPin, origin: sealed.origin });
}

const frames = sealed.frames.map((frame) => ({ ...frame, bytes: fromBase64Url(frame.sealed) }));
const clientFrames = frames.filter((frame) => frame.direction === "clientToHost");
const hostFrames = frames.filter((frame) => frame.direction === "hostToClient");

const LINK_SECRET = "q0ZbW1i9oRZxGmT3_Hq2xvC1o9aJ2hKcN4e8y7uVb2w";
const OFFER = "5f0c3a8e-2d7b-4c61-9a1e-0b6f8d2c4e17";
const PIN = sealed.hostKeyPin;
const link = (fragment: string, base = "https://studio.tail1234.ts.net/pair") => `${base}#${fragment}`;
const FRAGMENT = `secret=${LINK_SECRET}&offerId=${OFFER}&hostInstallationId=install-1`;

export const cases: Case[] = [
  // --- signing-v1.json ------------------------------------------------------
  {
    name: "signing-v1: both transcripts match transcriptHex byte for byte",
    run() {
      equal(signing.fixtureVersion, 1);
      equal(signing.fixtures.length, 2, "fixture count");
      const ours = vectorTranscripts();
      signing.fixtures.forEach((fixture, i) => bytesEqual(ours[i]!, fromHex(fixture.transcriptHex), `transcript ${i}`));
    },
  },
  {
    name: "signing-v1: testPrivateKeyHex yields publicKeyX963Hex byte for byte",
    async run() {
      const { x963 } = await p256FromScalar(fromHex(signing.testPrivateKeyHex));
      bytesEqual(x963, fromHex(signing.publicKeyX963Hex));
    },
  },
  {
    name: "signing-v1: every vector signature verifies; a changed transcript or signature is refused",
    async run() {
      const key = await vectorPublicKey();
      for (const fixture of signing.fixtures) {
        const bytes = fromHex(fixture.transcriptHex);
        ok(await verifySignature(key, fixture.signature, bytes), "vector signature");
        ok(!(await verifySignature(key, fixture.signature, concat(bytes, new Uint8Array([0])))), "appended byte accepted");
        const flipped = fromBase64Url(fixture.signature);
        flipped[10]! ^= 1;
        ok(!(await verifySignature(key, flipped, bytes)), "flipped signature accepted");
        ok(!(await verifySignature(key, fixture.signature.slice(0, -2), bytes)), "short signature accepted");
      }
    },
  },
  {
    name: "signing-v1: our signatures with the vector key verify under the vector public key",
    async run() {
      const { pair } = await p256FromScalar(fromHex(signing.testPrivateKeyHex));
      const identity = await DeviceIdentity.fromKeyPair(pair);
      const key = await vectorPublicKey();
      for (const bytes of vectorTranscripts()) {
        const signature = await identity.sign(bytes);
        equal(fromBase64Url(signature).length, 64, "raw r||s length");
        ok(await verifySignature(key, signature, bytes), "own signature");
        ok(!(await verifySignature(key, signature, concat(bytes, new Uint8Array([0])))), "own signature over changed bytes");
      }
    },
  },
  {
    name: "signing-v1: the action body hash of an empty body is the vector's bodySha256",
    async run() {
      equal(await bodySha256Hex(""), ACTION.bodySha256);
      equal(await bodySha256Hex(new Uint8Array()), ACTION.bodySha256);
    },
  },
  {
    name: "transcripts: u64 fields, the six-digit verification code and refused inputs",
    async run() {
      const big = sessionTranscript({ ...SESSION_CHALLENGE, issuedAtMs: 1n, expiresAtMs: 9223372036854775807n });
      ok(fromUtf8(big).endsWith("\n1\n9223372036854775807"), "u64 text");
      const code = await verificationCode(SESSION_CHALLENGE);
      const digest = await sha256(fromHex(signing.fixtures[0]!.transcriptHex));
      equal(code, (new DataView(digest.buffer, digest.byteOffset, 4).getUint32(0) % 1_000_000).toString().padStart(6, "0"));
      ok(/^[0-9]{6}$/.test(code), "six digits");
      equal(verificationCodeDisplay(code), `${code.slice(0, 3)} ${code.slice(3)}`);
      equal(verificationCodeDisplay("004217"), "004 217");
      await rejects(() => sessionTranscript({ ...SESSION_CHALLENGE, issuedAtMs: -1 }), RangeError);
      await rejects(() => sessionTranscript({ ...SESSION_CHALLENGE, issuedAtMs: 1.5 }), RangeError);
      await rejects(() => actionTranscript({ ...ACTION, bodySha256: ACTION.bodySha256.toUpperCase() }), TypeError);
    },
  },
  {
    name: "transcripts: canonical JSON matches serde_json's compact output",
    async run() {
      // serde_json::to_string(&json!([..])) and a BTreeMap-ordered object.
      equal(canonicalJson(["approve", "n/1", "pending", "key", "{\"a\":1}"]), String.raw`["approve","n/1","pending","key","{\"a\":1}"]`);
      equal(canonicalJson({ b: 1, a: [true, null], "B": "x", é: "é" }), `{"B":"x","a":[true,null],"b":1,"é":"é"}`);
      equal(canonicalJson("\u0001\b\t\n\f\r\"\\/\u007f"), String.raw`"\u0001\b\t\n\f\r\"\\/` + "\u007f\"");
      await rejects(() => canonicalJson(1.5), RangeError);
      await rejects(() => canonicalJson("\ud800"), TypeError);
      equal(await bodySha256Hex({ json: [] }), toHex(await sha256(utf8("[]"))));
    },
  },
  {
    name: "device key: generated non-extractable, JWK is {kty,crv,x,y}, signatures verify",
    async run() {
      const identity = await DeviceIdentity.generate();
      equal(identity.privateKey.extractable, false, "extractable");
      await rejects(() => crypto.subtle.exportKey("pkcs8", identity.privateKey), Error, undefined, "pkcs8 export");
      await rejects(() => crypto.subtle.exportKey("jwk", identity.privateKey), Error, undefined, "jwk export");
      deepEqual(Object.keys(identity.publicJwk), ["kty", "crv", "x", "y"]);
      equal(fromBase64Url(identity.publicJwk.x).length, 32);
      const bytes = sessionTranscript(SESSION_CHALLENGE);
      const verify = await importPublicJwk(identity.publicJwk);
      ok(await verifySignature(verify, await identity.sign(bytes), bytes));
      const extractable = await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]);
      await rejects(() => DeviceIdentity.fromKeyPair(extractable), Error, undefined, "extractable key accepted");
      deepEqual(await exportPublicJwk(identity.publicKey), identity.publicJwk);
    },
  },

  // --- sealed-v1.json -------------------------------------------------------
  {
    name: "sealed-v1: X25519 public keys and shared secret match byte for byte",
    async run() {
      equal(sealed.version, "wonder-sealed-v1");
      const clientKey = await x25519Public(fromHex(sealed.clientPrivate));
      const serverKey = await x25519Public(fromHex(sealed.serverPrivate));
      equal(toBase64Url(clientKey), sealed.clientKey, "clientKey");
      equal(toBase64Url(serverKey), sealed.serverKey, "serverKey");
      const initiator = await SealedInitiator.fromPrivateKey(fromHex(sealed.clientPrivate));
      bytesEqual(initiator.clientKey, clientKey, "initiator clientKey");
      bytesEqual(await initiator.sharedSecret(serverKey), fromHex(sealed.sharedSecret), "client side");
      bytesEqual(await x25519Secret(fromHex(sealed.serverPrivate), clientKey), fromHex(sealed.sharedSecret), "host side");
    },
  },
  {
    name: "sealed-v1: hello, handshake nonce and both direction keys match byte for byte",
    async run() {
      const initiator = await SealedInitiator.fromPrivateKey(fromHex(sealed.clientPrivate));
      equal(initiator.hello(), sealed.hello, "hello");
      const clientKey = fromBase64Url(sealed.clientKey), serverKey = fromBase64Url(sealed.serverKey);
      equal(await handshakeNonce(clientKey, serverKey), sealed.handshakeNonce, "nonce");
      const keys = await keySchedule(fromHex(sealed.sharedSecret), clientKey, serverKey);
      bytesEqual(keys.toHost, fromHex(sealed.clientToHostKey), "clientToHostKey");
      bytesEqual(keys.toClient, fromHex(sealed.hostToClientKey), "hostToClientKey");
    },
  },
  {
    name: "sealed-v1: hostSecret yields hostKeyPin and the welcome's hostKey byte for byte",
    async run() {
      const { x963 } = await p256FromScalar(fromHex(sealed.hostSecret));
      const spki = concat(P256_SPKI_PREFIX, x963);
      equal(await hostKeyPin(spki), sealed.hostKeyPin, "pin");
      const welcome = JSON.parse(sealed.welcome);
      equal(welcome.proof.hostKey, toBase64Url(spki), "welcome hostKey");
      equal(welcome.serverKey, sealed.serverKey, "welcome serverKey");
    },
  },
  {
    name: "sealed-v1: the welcome's host proof verifies for origin and is refused for otherOrigin",
    async run() {
      const proof = JSON.parse(sealed.welcome).proof;
      await verifyHostProof(sealed.hostKeyPin, sealed.origin, sealed.handshakeNonce, proof);
      await rejects(() => verifyHostProof(sealed.hostKeyPin, sealed.otherOrigin, sealed.handshakeNonce, proof), HostProofError, "invalidSignature");
      // Our own proof with the host key (ECDSA is randomized, so verify, not compare).
      const { pair } = await p256FromScalar(fromHex(sealed.hostSecret));
      const own = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, hostProofTranscript(sealed.origin, sealed.handshakeNonce)));
      await verifyHostProof(sealed.hostKeyPin, sealed.origin, sealed.handshakeNonce, { hostKey: proof.hostKey, signature: toBase64Url(own) });
    },
  },
  {
    name: "sealed-v1: the client seals every clientToHost frame byte for byte and opens the hostToClient frame",
    async run() {
      const channel = await vectorChannel();
      for (const frame of frames) {
        if (frame.direction === "clientToHost") equal(toBase64Url(channel.seal(frame.plaintext)), frame.sealed, `seal ${frame.plaintext}`);
        else equal(channel.openText(frame.bytes), frame.plaintext, "open");
      }
      equal(channel.counters.sent, 3n, "sent");
      equal(channel.counters.received, 1n, "received");
    },
  },
  {
    name: "sealed-v1: the host's direction keys open the client frames and seal the hostToClient frame byte for byte",
    async run() {
      const host = new SealedChannel(fromHex(sealed.hostToClientKey), fromHex(sealed.clientToHostKey));
      for (const frame of frames) {
        if (frame.direction === "clientToHost") equal(host.openText(frame.bytes), frame.plaintext, "open");
        else equal(toBase64Url(host.seal(frame.plaintext)), frame.sealed, "seal");
      }
      equal(clientFrames.at(-1)!.bytes.length, 16, "an empty frame is the tag alone");
    },
  },

  // --- negatives per primitive ----------------------------------------------
  {
    name: "refused: every flipped bit and a truncation of a sealed frame; the real frame still opens",
    async run() {
      const channel = new SealedChannel(fromHex(sealed.hostToClientKey), fromHex(sealed.clientToHostKey));
      const frame = clientFrames[0]!.bytes;
      for (let bit = 0; bit < frame.length * 8; bit++) {
        const flipped = frame.slice();
        flipped[bit >> 3]! ^= 1 << (bit & 7);
        await rejects(() => channel.open(flipped), SealedError, "frame", `bit ${bit}`);
      }
      await rejects(() => channel.open(frame.subarray(0, frame.length - 1)), SealedError, "frame", "truncated");
      await rejects(() => channel.open(frame.subarray(0, 15)), SealedError, "frame", "shorter than a tag");
      equal(channel.openText(frame), clientFrames[0]!.plaintext);
    },
  },
  {
    name: "refused: a replayed, skipped or reordered counter, and a frame from the wrong direction",
    async run() {
      const host = new SealedChannel(fromHex(sealed.hostToClientKey), fromHex(sealed.clientToHostKey));
      const [first, second, third] = clientFrames.map((frame) => frame.bytes);
      await rejects(() => host.open(second!), SealedError, "frame", "out of order");
      host.open(first!);
      await rejects(() => host.open(first!), SealedError, "frame", "replay");
      await rejects(() => host.open(third!), SealedError, "frame", "skipped");
      await rejects(() => host.open(hostFrames[0]!.bytes), SealedError, "frame", "wrong direction");
      equal(host.openText(second!), clientFrames[1]!.plaintext);
      const client = await vectorChannel();
      await rejects(() => client.open(first!), SealedError, "frame", "client opening its own frame");
    },
  },
  {
    name: "refused: a wrong host key pin, in the proof and in the sealed handshake",
    async run() {
      const proof = JSON.parse(sealed.welcome).proof;
      const wrong = toBase64Url(await sha256(utf8("another computer")));
      await rejects(() => verifyHostProof(wrong, sealed.origin, sealed.handshakeNonce, proof), HostProofError, "pinMismatch");
      const initiator = await SealedInitiator.fromPrivateKey(fromHex(sealed.clientPrivate));
      await rejects(() => initiator.finish(sealed.welcome, { pin: wrong, origin: sealed.origin }), SealedError, "hostProof");
      // A different but well-formed key under the right pin.
      const other = await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]);
      const otherSpki = toBase64Url(new Uint8Array(await crypto.subtle.exportKey("spki", other.publicKey)));
      await rejects(() => verifyHostProof(PIN, sealed.origin, sealed.handshakeNonce, { ...proof, hostKey: otherSpki }), HostProofError, "pinMismatch");
      await rejects(() => verifyHostProof(PIN, sealed.origin, sealed.handshakeNonce, { ...proof, hostKey: proof.hostKey.slice(4) }), HostProofError, "invalidHostKey");
    },
  },
  {
    name: "refused: a proof for another origin or nonce, in the proof and in the sealed handshake",
    async run() {
      const initiator = await SealedInitiator.fromPrivateKey(fromHex(sealed.clientPrivate));
      await rejects(() => initiator.finish(sealed.welcome, { pin: PIN, origin: sealed.otherOrigin }), SealedError, "hostProof");
      const proof = JSON.parse(sealed.welcome).proof;
      const otherNonce = toBase64Url(await sha256(utf8("other")));
      await rejects(() => verifyHostProof(PIN, sealed.origin, otherNonce, proof), HostProofError, "invalidSignature");
      // The vector welcome replayed to a different client key names other keys.
      const fresh = await SealedInitiator.create();
      await rejects(() => fresh.finish(sealed.welcome, { pin: PIN, origin: sealed.origin }), SealedError, "hostProof");
      await rejects(() => verifyHostProof(PIN, "https://a\nb", sealed.handshakeNonce, proof), HostProofError, "invalidOrigin");
      await rejects(() => verifyHostProof(PIN, "", sealed.handshakeNonce, proof), HostProofError, "invalidOrigin");
      await rejects(() => verifyHostProof(PIN, sealed.origin, "short", proof), HostProofError, "invalidNonce");
      await rejects(() => verifyHostProof(PIN, sealed.origin, sealed.handshakeNonce + "=", proof), HostProofError, "invalidNonce");
    },
  },
  {
    name: "refused: malformed welcomes and a small-order server key",
    async run() {
      const initiator = await SealedInitiator.fromPrivateKey(fromHex(sealed.clientPrivate));
      const welcome = JSON.parse(sealed.welcome);
      const expect = { pin: PIN, origin: sealed.origin };
      for (const bad of [
        "", "{}", "null", "[]", "x".repeat(4097),
        JSON.stringify({ ...welcome, serverKey: "short" }),
        JSON.stringify({ ...welcome, serverKey: sealed.serverKey + "A" }),
        JSON.stringify({ serverKey: sealed.serverKey }),
        JSON.stringify({ ...welcome, proof: { hostKey: 1, signature: "x" } }),
      ]) await rejects(() => initiator.finish(bad, expect), SealedError, "handshake", bad.slice(0, 40));
      // The all-zero point: refused before or at the shared secret, never a channel.
      await rejects(() => initiator.sharedSecret(new Uint8Array(32)), SealedError, "handshake", "zero key");
    },
  },
  {
    name: "sealed: a fresh WebCrypto X25519 handshake with a stand-in host round-trips both ways",
    async run() {
      const hostKey = await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]);
      const pin = await hostKeyPin(new Uint8Array(await crypto.subtle.exportKey("spki", hostKey.publicKey)));
      const initiator = await SealedInitiator.create();
      const hello = JSON.parse(initiator.hello());
      deepEqual(Object.keys(hello), ["v", "clientKey"]);
      const host = await hostAccept(initiator.hello(), hostKey, "https://studio.tail1234.ts.net");
      const client = await initiator.finish(host.welcome, { pin, origin: "https://studio.tail1234.ts.net" });
      for (const text of ['{"session":"secret-token"}', "second", ""]) {
        const frame = client.seal(text);
        ok(!toHex(frame).includes(toHex(utf8("secret"))), "plaintext visible in the frame");
        equal(host.channel.openText(frame), text);
        equal(client.openText(host.channel.seal(text + "!")), text + "!");
      }
    },
  },

  // --- pairing link ---------------------------------------------------------
  {
    name: "pairing link: parses with and without hostKey; human code is the secret's first 10 characters upper-cased",
    run() {
      const plain = parsePairingLink(link(FRAGMENT));
      deepEqual(plain, { origin: "https://studio.tail1234.ts.net", offerId: OFFER, secret: LINK_SECRET, hostInstallationId: "install-1", hostKey: null });
      const pinned = parsePairingLink(`  ${link(`${FRAGMENT}&hostKey=${PIN}`, "https://r-k7x2q.getcupola.app:8443/pair")}\n`);
      equal(pinned.hostKey, PIN);
      equal(pinned.origin, "https://r-k7x2q.getcupola.app:8443");
      equal(humanCode(LINK_SECRET), "Q0ZBW1I9OR");
      ok(isPin(PIN));
    },
  },
  {
    name: "pairing link: refuses missing, extra, duplicated or malformed fields and non-https or decorated origins",
    async run() {
      const bad = [
        link(`offerId=${OFFER}&hostInstallationId=install-1`),
        link(`${FRAGMENT}&extra=1`),
        link(`${FRAGMENT}&secret=again`),
        link(`secret=&offerId=${OFFER}&hostInstallationId=install-1`),
        link(`secret=${LINK_SECRET}&offerId=not-a-uuid&hostInstallationId=install-1`),
        link(`secret=${LINK_SECRET}&offerId=${OFFER}&hostInstallationId=`),
        link(`${FRAGMENT}&hostKey=${PIN.slice(1)}`),
        link(`${FRAGMENT}&hostKey=${PIN.slice(0, -1)}9`),
        link(`${FRAGMENT}&hostKey=${PIN.slice(0, -1)}+`),
        link(FRAGMENT, "http://studio.tail1234.ts.net/pair"),
        link(FRAGMENT, "https://studio.tail1234.ts.net/pair?x=1"),
        link(FRAGMENT, "https://studio.tail1234.ts.net/other"),
        link(FRAGMENT, "https://user@studio.tail1234.ts.net/pair"),
        "https://studio.tail1234.ts.net/pair",
        "not a link",
      ];
      for (const input of bad) await rejects(() => parsePairingLink(input), PairingLinkError, undefined, input);
      equal(parseAddress("studio.tail1234.ts.net"), "https://studio.tail1234.ts.net");
      equal(parseAddress(" 100.64.1.2:3778 "), "https://100.64.1.2:3778");
      for (const input of ["http://studio", "https://studio/path", "https://studio/?", "https://u:p@studio"]) {
        await rejects(() => parseAddress(input), PairingLinkError, undefined, input);
      }
    },
  },
  {
    name: "pairing: claim and code bodies carry exactly the fields the host reads; the signed challenge verifies",
    async run() {
      const identity = await DeviceIdentity.generate();
      const about = { label: "Chrome on Studio", model: "Chrome" };
      const claim = pairingClaimBody(parsePairingLink(link(FRAGMENT)), identity, about);
      deepEqual(claim, { offerId: OFFER, secret: LINK_SECRET, publicKey: identity.publicJwk, label: about.label, model: about.model, sessionExpiration: "never" });
      const code = pairingCodeBody(" q0zbw1i9or ", identity.publicJwk, { ...about, sessionExpiration: "1d" });
      deepEqual(code, { humanCode: "q0zbw1i9or", publicKey: identity.publicJwk, label: about.label, model: about.model, sessionExpiration: "1d" });
      const signed = await signChallenge(SESSION_CHALLENGE, identity);
      equal(signed.challengeId, "challenge-01");
      ok(await verifySignature(await importPublicJwk(identity.publicJwk), signed.signature, sessionTranscript(SESSION_CHALLENGE)));
    },
  },
  {
    name: "pairing: a challenge for another origin, host, device or offer, or out of its lifetime, is refused",
    async run() {
      const expect = { origin: SESSION_CHALLENGE.origin, hostInstallationId: "install-1", deviceId: "device-01", nowMs: 2000 };
      validateChallenge(SESSION_CHALLENGE, expect);
      validateChallenge({ ...SESSION_CHALLENGE, offerId: OFFER }, { ...expect, offerId: OFFER });
      for (const [change, reason] of [
        [{ origin: "https://other.example" }, "wrongHost"], [{ hostInstallationId: "install-2" }, "wrongHost"],
        [{ deviceId: "device-02" }, "wrongHost"], [{ issuedAtMs: 61000 }, "wrongHost"], [{ offerId: "x" }, "wrongHost"],
        [{ expiresAtMs: 2000 }, "expired"], [{ issuedAtMs: 32001, expiresAtMs: 90000 }, "expired"],
      ] as const) {
        await rejects(() => validateChallenge({ ...SESSION_CHALLENGE, ...change }, { ...expect, offerId: change && "offerId" in change ? OFFER : null }), ChallengeError, reason, JSON.stringify(change));
      }
    },
  },
  {
    name: "key fingerprint: the RFC 7638 thumbprint's first 4 bytes, as the host prints it for cupola allow",
    async run() {
      // The host's localCode.test.ts pins the same key to the same values.
      const jwk = { kty: "EC", crv: "P-256", x: "XtNpHo-YmviZbpl3viSdGSx2wmQMjFQKEZXFh_s0Vos", y: "P81PTHVzSPtaQBkjZqK65ZSm_0j5F33b12QV1jhNLhw" } as const;
      equal(await jwkThumbprint(jwk), "QaoOy8UAM-YeD1gDqifIYHU5oFRYsSWSvAo4uhYxRyQ");
      equal(await keyFingerprint(jwk), "41aa 0ecb");
    },
  },
];
