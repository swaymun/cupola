// @effect-diagnostics nodeBuiltinImport:off -- an independent X25519 for the recorded shared secret.
/**
 * tests/oracle/crypto/sealed.json: every entry the Rust host recorded, byte for byte. Each test
 * counts what it checked against the file, so an entry kind that goes missing fails.
 */
import * as NodeCrypto from "node:crypto";

import { HostKey } from "@cupola/api/protocol";
import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import {
  accept,
  directions,
  handshakeNonce,
  helloText,
  Initiator,
  MAX_HANDSHAKE_BYTES,
  nonce,
  parseHello,
  parseOpening,
  parseRenewAnswer,
  renewalChallenge,
  renewalRenewed,
  schedule,
  type SealedErrorReason,
  TAG_BYTES,
  transcriptHash,
  VERSION,
  welcomeText,
} from "../src/channel.ts";
import {
  base64Url,
  type Directions,
  expectErr,
  expectOk,
  hex,
  repositoryFile,
  text,
  unbase64Url,
  unhex,
  utf8,
} from "./helpers.ts";

interface Frame {
  readonly counter?: number;
  readonly direction: "clientToHost" | "hostToClient";
  readonly plaintext: string;
  readonly sealed: string;
}

interface Channel {
  readonly id: string;
  readonly name: string;
  readonly clientPrivate: string;
  readonly serverPrivate: string;
  readonly clientKey: string;
  readonly serverKey: string;
  readonly sharedSecret: string;
  readonly transcriptHashHex: string;
  readonly handshakeNonce: string;
  readonly clientToHostKey: string;
  readonly hostToClientKey: string;
  readonly hello: string;
  readonly welcome: string;
  readonly hostSecret: string;
  readonly hostKeyPin: string;
  readonly origin: string;
  readonly otherOrigin: string;
  readonly frames: ReadonlyArray<Frame>;
}

type KeyName = "clientToHostKey" | "hostToClientKey";

interface Oracle {
  readonly version: string;
  readonly constants: {
    readonly aad: string;
    readonly clientToHostInfo: string;
    readonly hostToClientInfo: string;
    readonly maxHandshakeBytes: number;
    readonly tagBytes: number;
  };
  readonly channels: ReadonlyArray<Channel>;
  readonly counterFrames: ReadonlyArray<{
    readonly counter: string;
    readonly key: KeyName;
    readonly plaintext: string;
    readonly sealed: string;
  }>;
  readonly nonces: ReadonlyArray<{ readonly counter: string; readonly nonceHex: string }>;
  readonly frameErrors: ReadonlyArray<{
    readonly id: string;
    readonly channel: string;
    readonly openWith: KeyName;
    readonly steps: ReadonlyArray<{
      readonly sealed: string;
      readonly opens?: string;
      readonly error?: SealedErrorReason;
    }>;
  }>;
  readonly hellos: ReadonlyArray<{
    readonly id: string;
    readonly hello: string;
    readonly accepted?: boolean;
    readonly error?: SealedErrorReason;
  }>;
  readonly welcomes: ReadonlyArray<{
    readonly id: string;
    readonly channel: string;
    readonly welcome: string;
    readonly pin: string;
    readonly origin: string;
    readonly error?: SealedErrorReason;
    readonly clientToHostKey?: string;
    readonly hostToClientKey?: string;
  }>;
  readonly exhausted: {
    readonly kind: string;
    readonly counter: string;
    readonly error: SealedErrorReason;
  };
  readonly oversizedFrame: {
    readonly kind: string;
    readonly maxPlaintextBytes: number;
    readonly maxRequestBytes: number;
    readonly maxSealedFrameBytes: number;
    readonly refusedSealedFrameBytes: number;
  };
}

const oracle = JSON.parse(repositoryFile("tests/oracle/crypto/sealed.json")) as Oracle;

/** Fails when the file has no entry of a kind, or the test did not reach every one of them. */
const checkedAll = (kind: string, checked: number, entries: ReadonlyArray<unknown>): void => {
  assert.isAbove(entries.length, 0, `${kind}: the oracle has no entries`);
  assert.strictEqual(checked, entries.length, `${kind}: entries checked`);
};

const channelNamed = (name: string): Channel => {
  const channel = oracle.channels.find((candidate) => candidate.name === name);
  return channel ?? assert.fail(`no channel ${name}`);
};

const hostView = (channel: Channel, counters?: { out?: bigint; inn?: bigint }): Directions =>
  expectOk(
    directions(unhex(channel.hostToClientKey), unhex(channel.clientToHostKey), counters),
    "host directions",
  );

const rawX25519Public = (privateKey: Uint8Array): Uint8Array => {
  const key = NodeCrypto.createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), privateKey]),
    format: "der",
    type: "pkcs8",
  });
  return new Uint8Array(
    NodeCrypto.createPublicKey(key).export({ format: "der", type: "spki" }).subarray(12),
  );
};

/** The key a hello names: what `Initiator` derived from its private key. */
const helloKey = (privateKey: string): string =>
  expectOk(
    parseHello(expectOk(Initiator.fromPrivateKey(unhex(privateKey)), "initiator").hello()),
    "hello",
  ).clientKey;

describe("tests/oracle/crypto/sealed.json", () => {
  it("constants", () => {
    assert.strictEqual(oracle.version, VERSION);
    assert.strictEqual(oracle.constants.maxHandshakeBytes, MAX_HANDSHAKE_BYTES);
    assert.strictEqual(oracle.constants.tagBytes, TAG_BYTES);
    assert.strictEqual(oracle.constants.aad, "none");
    // The two HKDF labels are private to the channel; the key schedule below proves them.
    assert.strictEqual(oracle.constants.clientToHostInfo, `${VERSION} client to host`);
    assert.strictEqual(oracle.constants.hostToClientInfo, `${VERSION} host to client`);
  });

  it("channels", () => {
    let checked = 0;
    let frames = 0;
    for (const channel of oracle.channels) {
      const what = channel.id;
      const clientKey = unbase64Url(channel.clientKey);
      const serverKey = unbase64Url(channel.serverKey);
      // Public keys from private keys.
      assert.strictEqual(helloKey(channel.clientPrivate), channel.clientKey, what);
      assert.strictEqual(helloKey(channel.serverPrivate), channel.serverKey, what);
      assert.deepStrictEqual(rawX25519Public(unhex(channel.serverPrivate)), serverKey, what);

      // Transcript hash, handshake nonce and both direction keys from the recorded secret.
      assert.strictEqual(
        hex(transcriptHash(clientKey, serverKey)),
        channel.transcriptHashHex,
        what,
      );
      assert.strictEqual(handshakeNonce(clientKey, serverKey), channel.handshakeNonce, what);
      assert.strictEqual(base64Url(unhex(channel.transcriptHashHex)), channel.handshakeNonce, what);
      const keys = expectOk(schedule(unhex(channel.sharedSecret), clientKey, serverKey), what);
      assert.strictEqual(hex(keys.toHost), channel.clientToHostKey, what);
      assert.strictEqual(hex(keys.toClient), channel.hostToClientKey, what);

      // Hello and welcome, the welcome from the host secret (RFC 6979 signs the same bytes).
      const initiator = expectOk(Initiator.fromPrivateKey(unhex(channel.clientPrivate)), what);
      assert.strictEqual(initiator.hello(), channel.hello, what);
      assert.strictEqual(helloText({ v: VERSION, clientKey: channel.clientKey }), channel.hello);
      const hostKey = expectOk(HostKey.fromSecretBytes(unhex(channel.hostSecret)), what);
      assert.strictEqual(hostKey.pin(), channel.hostKeyPin, what);
      const proof = expectOk(hostKey.prove(channel.origin, channel.handshakeNonce), what);
      assert.strictEqual(
        welcomeText({ serverKey: channel.serverKey, proof }),
        channel.welcome,
        what,
      );

      // The shared secret: the client's own X25519 with the recorded private key must reach the
      // recorded keys, or its frames below would not be the recorded bytes. The server's side of
      // the same secret is checked with both recorded keys through node:crypto directly.
      const client = expectOk(
        initiator.finish(channel.welcome, channel.hostKeyPin, channel.origin),
        `${what} finish`,
      );
      const host = hostView(channel);
      const fromServer = NodeCrypto.diffieHellman({
        privateKey: NodeCrypto.createPrivateKey({
          key: Buffer.concat([
            Buffer.from("302e020100300506032b656e04220420", "hex"),
            unhex(channel.serverPrivate),
          ]),
          format: "der",
          type: "pkcs8",
        }),
        publicKey: NodeCrypto.createPublicKey({
          key: Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), clientKey]),
          format: "der",
          type: "spki",
        }),
      });
      assert.strictEqual(fromServer.toString("hex"), channel.sharedSecret, what);
      // The welcome was made for this origin and pin only.
      const again = expectOk(Initiator.fromPrivateKey(unhex(channel.clientPrivate)), what);
      expectErr(
        again.finish(channel.welcome, channel.hostKeyPin, channel.otherOrigin),
        "hostProof",
        `${what} other origin`,
      );

      // Every frame sealed byte for byte at its position, and opened by the other side.
      const position = { clientToHost: 0, hostToClient: 0 };
      for (const frame of channel.frames) {
        const [from, to] = frame.direction === "clientToHost" ? [client, host] : [host, client];
        const where = `${what} ${frame.direction} ${position[frame.direction]}`;
        if (frame.counter !== undefined) {
          assert.strictEqual(frame.counter, position[frame.direction], where);
        }
        const sealed = expectOk(from.sealer.seal(utf8(frame.plaintext)), where);
        assert.strictEqual(base64Url(sealed), frame.sealed, where);
        const opened = expectOk(to.opener.open(unbase64Url(frame.sealed)), where);
        assert.strictEqual(text(opened), frame.plaintext, where);
        position[frame.direction] += 1;
        frames += 1;
      }
      assert.isAbove(channel.frames.length, 0, what);
      checked += 1;
    }
    checkedAll("channels", checked, oracle.channels);
    checkedAll(
      "channel frames",
      frames,
      oracle.channels.flatMap((channel) => channel.frames),
    );
    // The first channel is the native contract; both files must tell the same story.
    const contract = JSON.parse(repositoryFile("tests/contracts/native/sealed-v1.json")) as Channel;
    const rfc7748 = channelNamed("rfc7748");
    assert.strictEqual(rfc7748.welcome, contract.welcome);
    assert.deepStrictEqual(rfc7748.frames, contract.frames);
  });

  it("channel renewal frames are the channel's message types", () => {
    // The renewal exchange is recorded as frames; each plaintext must be what the port's own
    // message functions read and write.
    const renewal = channelNamed("seeded-renewal").frames.map((frame) => frame.plaintext);
    let openings = 0;
    let answers = 0;
    let challenges = 0;
    let renewed = 0;
    for (const plaintext of renewal) {
      const json = JSON.parse(plaintext === "" ? "null" : plaintext) as Record<
        string,
        unknown
      > | null;
      if (json === null || "jsonrpc" in json) continue;
      if ("session" in json || "renew" in json) {
        const opening = expectOk(parseOpening(utf8(plaintext)), plaintext);
        assert.deepStrictEqual(
          opening._tag === "Session"
            ? { session: opening.session }
            : { renew: { deviceId: opening.deviceId } },
          json,
        );
        openings += 1;
      } else if ("challengeId" in json) {
        assert.deepStrictEqual(expectOk(parseRenewAnswer(utf8(plaintext)), plaintext), json);
        answers += 1;
      } else if ("challenge" in json) {
        const inner = plaintext.slice('{"challenge":'.length, -1);
        assert.strictEqual(renewalChallenge(inner), plaintext);
        challenges += 1;
      } else if ("renewed" in json) {
        const session = json.renewed as Record<string, string | number | undefined>;
        const expiresAtMs = session.expiresAtMs;
        assert.strictEqual(
          renewalRenewed({
            sessionToken: String(session.sessionToken),
            csrfToken: String(session.csrfToken),
            deviceId: String(session.deviceId),
            hostInstallationId: String(session.hostInstallationId),
            expiresAtMs: expiresAtMs === undefined ? undefined : BigInt(expiresAtMs),
          }),
          plaintext,
        );
        renewed += 1;
      } else {
        assert.fail(`a frame this test does not know: ${plaintext}`);
      }
    }
    assert.deepStrictEqual(
      { openings, answers, challenges, renewed },
      {
        openings: 2,
        answers: 1,
        challenges: 1,
        renewed: 1,
      },
    );
  });

  it("counterFrames", () => {
    // The generator seals these with the seeded channel's client-to-host key.
    const channel = channelNamed("seeded-renewal");
    let checked = 0;
    for (const entry of oracle.counterFrames) {
      const counter = BigInt(entry.counter);
      assert.strictEqual(counter.toString(), entry.counter);
      const key = unhex(channel[entry.key]);
      const at = expectOk(directions(key, key, { out: counter, inn: counter }), entry.counter);
      const sealed = expectOk(at.sealer.seal(utf8(entry.plaintext)), entry.counter);
      assert.strictEqual(base64Url(sealed), entry.sealed, entry.counter);
      const opened = expectOk(at.opener.open(unbase64Url(entry.sealed)), entry.counter);
      assert.strictEqual(text(opened), entry.plaintext, entry.counter);
      // The frame belongs to that counter alone: the next position does not open it (and after
      // u64::MAX - 1 there is no next position).
      const next = counter + 1n === 2n ** 64n - 1n ? "exhausted" : "frame";
      expectErr(at.opener.open(unbase64Url(entry.sealed)), next, `${entry.counter} again`);
      checked += 1;
    }
    checkedAll("counterFrames", checked, oracle.counterFrames);
  });

  it("nonces", () => {
    let checked = 0;
    for (const entry of oracle.nonces) {
      assert.strictEqual(hex(nonce(BigInt(entry.counter))), entry.nonceHex, entry.counter);
      checked += 1;
    }
    checkedAll("nonces", checked, oracle.nonces);
  });

  it("frameErrors", () => {
    let checked = 0;
    let steps = 0;
    const verdicts = { opens: 0, error: 0 };
    for (const entry of oracle.frameErrors) {
      const key = unhex(channelNamed(entry.channel)[entry.openWith]);
      // A fresh opener with the named key, from counter 0; a refused frame does not advance it.
      const { opener } = expectOk(directions(key, key), entry.id);
      entry.steps.forEach((step, index) => {
        const where = `${entry.id} step ${index}`;
        const result = opener.open(unbase64Url(step.sealed));
        if (step.error !== undefined) {
          assert.isUndefined(step.opens, where);
          expectErr(result, step.error, where);
          verdicts.error += 1;
        } else if (step.opens !== undefined) {
          assert.strictEqual(text(expectOk(result, where)), step.opens, where);
          verdicts.opens += 1;
        } else {
          assert.fail(`${where}: neither opens nor error`);
        }
        steps += 1;
      });
      assert.isAbove(entry.steps.length, 0, entry.id);
      checked += 1;
    }
    checkedAll("frameErrors", checked, oracle.frameErrors);
    checkedAll(
      "frameErrors steps",
      steps,
      oracle.frameErrors.flatMap((entry) => entry.steps),
    );
    assert.isAbove(verdicts.opens, 0, "steps that open");
    assert.isAbove(verdicts.error, 0, "steps that are refused");
  });

  it("hellos", () => {
    const channel = channelNamed("seeded-renewal");
    const hostKey = expectOk(HostKey.fromSecretBytes(unhex(channel.hostSecret)), "host key");
    let checked = 0;
    const verdicts = { accepted: 0, refused: 0 };
    for (const entry of oracle.hellos) {
      const result = accept(entry.hello, hostKey, channel.origin);
      if (entry.accepted === true) {
        assert.isUndefined(entry.error, entry.id);
        const host = expectOk(result, entry.id);
        // The accepted hellos name the seeded client's key: that client finishes the handshake
        // with this welcome and the two sides read each other.
        const initiator = expectOk(
          Initiator.fromPrivateKey(unhex(channel.clientPrivate)),
          entry.id,
        );
        const client = expectOk(
          initiator.finish(host.welcome, channel.hostKeyPin, channel.origin),
          `${entry.id} finish`,
        );
        const up = expectOk(client.sealer.seal(utf8("up")), entry.id);
        assert.strictEqual(text(expectOk(host.opener.open(up), entry.id)), "up");
        const down = expectOk(host.sealer.seal(utf8("down")), entry.id);
        assert.strictEqual(text(expectOk(client.opener.open(down), entry.id)), "down");
        verdicts.accepted += 1;
      } else {
        expectErr(result, entry.error ?? assert.fail(`${entry.id}: no verdict`), entry.id);
        verdicts.refused += 1;
      }
      checked += 1;
    }
    checkedAll("hellos", checked, oracle.hellos);
    assert.isAbove(verdicts.accepted, 0, "accepted hellos");
    assert.isAbove(verdicts.refused, 0, "refused hellos");
  });

  it("welcomes", () => {
    let checked = 0;
    const verdicts = { accepted: 0, handshake: 0, hostProof: 0 };
    let extraField = 0;
    for (const entry of oracle.welcomes) {
      const channel = channelNamed(entry.channel);
      const initiator = expectOk(Initiator.fromPrivateKey(unhex(channel.clientPrivate)), entry.id);
      const result = initiator.finish(entry.welcome, entry.pin, entry.origin);
      if (entry.error === undefined) {
        const client = expectOk(result, entry.id);
        const toHost = entry.clientToHostKey ?? assert.fail(`${entry.id}: no clientToHostKey`);
        const toClient = entry.hostToClientKey ?? assert.fail(`${entry.id}: no hostToClientKey`);
        // The keys it derived are the recorded ones: its frame is the frame those keys seal, and
        // it opens what the host's key seals.
        const reference = expectOk(directions(unhex(toHost), unhex(toClient)), entry.id);
        const host = expectOk(directions(unhex(toClient), unhex(toHost)), entry.id);
        assert.deepStrictEqual(
          expectOk(client.sealer.seal(utf8("up")), entry.id),
          expectOk(reference.sealer.seal(utf8("up")), entry.id),
          entry.id,
        );
        const down = expectOk(host.sealer.seal(utf8("down")), entry.id);
        assert.strictEqual(text(expectOk(client.opener.open(down), entry.id)), "down", entry.id);
        verdicts.accepted += 1;
      } else {
        assert.isTrue(entry.error === "handshake" || entry.error === "hostProof", entry.id);
        expectErr(result, entry.error, entry.id);
        verdicts[entry.error === "handshake" ? "handshake" : "hostProof"] += 1;
      }
      if (entry.id === "welcome.extraField") {
        // tests/oracle/crypto/known-differences.json lists this entry: clients/chrome/link and
        // the phone accept a welcome with an unknown field. This port matches the Rust host and
        // the Rust client (Welcome is deny_unknown_fields): it is refused, as `handshake`.
        assert.include(entry.welcome, '"extra":1');
        assert.isTrue(Result.isFailure(result), "welcome.extraField must be refused");
        expectErr(result, "handshake", "welcome.extraField");
        extraField += 1;
      }
      checked += 1;
    }
    checkedAll("welcomes", checked, oracle.welcomes);
    assert.strictEqual(extraField, 1, "welcome.extraField is in the oracle");
    const differences = JSON.parse(
      repositoryFile("tests/oracle/crypto/known-differences.json"),
    ) as {
      readonly differences: ReadonlyArray<{ readonly id: string }>;
    };
    assert.include(
      differences.differences.map((difference) => difference.id),
      "welcome.extraField",
    );
    assert.isAbove(verdicts.accepted, 0, "accepted welcomes");
    assert.isAbove(verdicts.handshake, 0, "welcomes refused as handshake");
    assert.isAbove(verdicts.hostProof, 0, "welcomes refused as hostProof");
  });

  it("exhausted", () => {
    // A rule: Rust cannot set a counter through its public API. `directions`' test-only
    // `counters` puts both directions at the recorded counter.
    assert.strictEqual(oracle.exhausted.kind, "rule");
    assert.strictEqual(oracle.exhausted.error, "exhausted");
    const max = BigInt(oracle.exhausted.counter);
    assert.strictEqual(max, 2n ** 64n - 1n);
    const key = unhex(channelNamed("seeded-renewal").clientToHostKey);
    const last = expectOk(directions(key, key, { out: max - 1n, inn: max - 1n }), "last");
    const frame = expectOk(last.sealer.seal(utf8("last")), "the last frame");
    assert.strictEqual(text(expectOk(last.opener.open(frame), "open the last frame")), "last");
    // Both reached u64::MAX by counting, and both refuse, again and again.
    for (const attempt of [1, 2]) {
      expectErr(last.sealer.seal(utf8("more")), "exhausted", `seal ${attempt}`);
      expectErr(last.opener.open(frame), "exhausted", `open ${attempt}`);
    }
    const at = expectOk(directions(key, key, { out: max, inn: max }), "at the end");
    expectErr(at.sealer.seal(new Uint8Array()), "exhausted", "seal at u64::MAX");
    expectErr(at.opener.open(frame), "exhausted", "open at u64::MAX");
    // Exhaustion is checked before the frame: bytes that could never open get the same answer.
    expectErr(at.opener.open(new Uint8Array()), "exhausted", "open nothing at u64::MAX");
  });

  it("oversizedFrame", () => {
    // A rule of crates/wonderd/src/rpc/server.rs (MAX_SEALED_FRAME_BYTES), not of this channel:
    // the sealed socket closes on a larger binary message before the channel sees it. The server
    // enforces it; here only the recorded numbers and this module's share of them are checked.
    const rule = oracle.oversizedFrame;
    assert.strictEqual(rule.kind, "rule");
    assert.strictEqual(rule.maxRequestBytes, 256 * 1024);
    assert.strictEqual(rule.maxPlaintextBytes, rule.maxRequestBytes + 1024);
    assert.strictEqual(rule.maxSealedFrameBytes, rule.maxRequestBytes + 1024 + TAG_BYTES);
    assert.strictEqual(rule.refusedSealedFrameBytes, rule.maxSealedFrameBytes + 1);
    // The cipher itself has no limit: the largest allowed plaintext seals to exactly the cap, and
    // a frame over the cap still opens here.
    const channel = channelNamed("seeded-renewal");
    const client = expectOk(
      directions(unhex(channel.clientToHostKey), unhex(channel.hostToClientKey)),
      "client",
    );
    const host = hostView(channel);
    for (const size of [rule.maxPlaintextBytes, 300 * 1024]) {
      const plaintext = new Uint8Array(size).fill(0x61);
      const frame = expectOk(client.sealer.seal(plaintext), `seal ${size}`);
      assert.strictEqual(frame.length, size + TAG_BYTES);
      assert.deepStrictEqual(expectOk(host.opener.open(frame), `open ${size}`), plaintext);
    }
  });
});
