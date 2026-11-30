/**
 * crates/wonderd/src/rpc/sealed.rs `mod tests` (7 tests), each under its Rust name, then the
 * serde behavior of the channel's message types, which Rust gets from its derives.
 */
import { HostKey, verifyHostProof } from "@cupola/api/protocol";
import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import {
  accept,
  directions,
  handshakeNonce,
  helloText,
  Initiator,
  MAX_HANDSHAKE_BYTES,
  parseHello,
  parseOpening,
  parseRenewAnswer,
  parseWelcome,
  renewalChallenge,
  renewalRenewed,
  schedule,
  SealedError,
  TAG_BYTES,
  VERSION,
  welcomeText,
} from "../src/channel.ts";
import {
  base64Url,
  type Directions,
  expectErr,
  expectOk,
  filled,
  hex,
  repositoryFile,
  unhex,
  utf8,
} from "./helpers.ts";

const ORIGIN = "https://r-k7x2q.getcupola.app";

// crates/wonderd/src/rpc/sealed.rs tests::pair
const pair = (hostKey: HostKey): readonly [client: Directions, host: Directions] => {
  const initiator = expectOk(Initiator.make(), "initiator");
  const accepted = expectOk(accept(initiator.hello(), hostKey, ORIGIN), "accept");
  const client = expectOk(initiator.finish(accepted.welcome, hostKey.pin(), ORIGIN), "finish");
  return [client, { sealer: accepted.sealer, opener: accepted.opener }];
};

/**
 * crates/wonderd/src/test_support.rs Fuzz: the same xorshift64* generator with the same seed, so
 * the same hellos and frames as the Rust test. (Any seeded generator with these iteration counts
 * would test the same property; this one also makes a failure comparable with Rust's.)
 */
class Fuzz {
  static readonly SPECIAL: ReadonlyArray<string> = [
    "/",
    "?",
    "#",
    "%",
    "%2F",
    "..",
    ".",
    ":",
    "@",
    "[",
    "]",
    "\\",
    "\u{0}",
    " ",
    '"',
    "{",
    "}",
    ",",
    "\u{e9}",
    "\u{1F600}",
    "\r\n",
    "A",
    "z",
    "0",
    "-",
    "_",
    "~",
  ];
  #state: bigint;

  constructor(seed: bigint) {
    this.#state = seed === 0n ? 1n : seed;
  }

  next(): bigint {
    this.#state ^= this.#state >> 12n;
    this.#state = BigInt.asUintN(64, this.#state ^ (this.#state << 25n));
    this.#state ^= this.#state >> 27n;
    return BigInt.asUintN(64, this.#state * 0x2545_f491_4f6c_dd1dn);
  }

  below(n: number): number {
    return Number(this.next() % BigInt(Math.max(n, 1)));
  }

  bytes(max: number): Uint8Array {
    const length = this.below(max + 1);
    return Uint8Array.from({ length }, () => Number(this.next() & 0xffn));
  }

  text(max: number): string {
    const length = this.below(max + 1);
    return Array.from({ length }, () => Fuzz.SPECIAL[this.below(Fuzz.SPECIAL.length)]).join("");
  }
}

/** `haystack.windows(needle.len()).any(|w| w == needle)` */
const contains = (haystack: Uint8Array, needle: Uint8Array): boolean =>
  Buffer.from(haystack).includes(Buffer.from(needle));

describe("crates/wonderd/src/rpc/sealed.rs tests", () => {
  // Property: whatever arrives as a hello or a frame (the relay edge and anyone reaching it choose
  // these bytes), the host refuses it without panicking; every one-bit change to a real frame
  // fails to open, and the channel still opens the real frame afterwards.
  it("arbitrary_hellos_and_frames_are_refused_without_panicking", () => {
    const fuzz = new Fuzz(0x5ea1edn);
    const hostKey = HostKey.generate();
    const valid = expectOk(Initiator.make(), "initiator").hello();
    let accepted = 0;
    for (let round = 0; round < 2_000; round += 1) {
      const mutated = utf8(valid);
      const at = fuzz.below(mutated.length);
      mutated[at] = Number(fuzz.next() & 0xffn);
      // `String::from_utf8_lossy`: U+FFFD for each invalid sequence, as TextDecoder does.
      for (const hello of [fuzz.text(96), new TextDecoder().decode(mutated)]) {
        const result = accept(hello, hostKey, ORIGIN);
        if (Result.isSuccess(result)) {
          // Only a well-formed hello naming a real key gets this far.
          assert.isTrue(Result.isSuccess(parseWelcome(result.success.welcome)), hello);
          accepted += 1;
        } else {
          assert.strictEqual(result.failure.reason, "handshake", hello);
        }
      }
    }
    // Not in Rust: the loop above must reach both verdicts, or it proves nothing about either.
    assert.isAbove(accepted, 0);
    assert.isBelow(accepted, 4_000);

    const [client, host] = pair(hostKey);
    for (let round = 0; round < 2_000; round += 1) {
      assert.isTrue(Result.isFailure(host.opener.open(fuzz.bytes(96))));
    }
    const plaintext = utf8('{"session":"token"}');
    const frame = expectOk(client.sealer.seal(plaintext), "seal");
    for (let bit = 0; bit < frame.length * 8; bit += 1) {
      const flipped = frame.with(bit >> 3, frame[bit >> 3]! ^ (1 << (bit % 8)));
      assert.isTrue(Result.isFailure(host.opener.open(flipped)), `bit ${bit}`);
    }
    assert.isTrue(Result.isFailure(host.opener.open(frame.subarray(0, frame.length - 1))));
    assert.deepStrictEqual(expectOk(host.opener.open(frame), "the real frame"), plaintext);
  });

  it("frames_round_trip_both_ways_and_hide_their_text", () => {
    const hostKey = HostKey.generate();
    const [client, host] = pair(hostKey);
    for (const text of [utf8('{"session":"secret-token"}'), utf8("second"), utf8("")]) {
      const frame = expectOk(client.sealer.seal(text), "seal");
      assert.strictEqual(frame.length, text.length + TAG_BYTES);
      if (text.length > 0) {
        assert.isFalse(contains(frame, text));
      }
      assert.deepStrictEqual(expectOk(host.opener.open(frame), "open"), text);
    }
    const reply = expectOk(host.sealer.seal(utf8("reply")), "reply");
    assert.deepStrictEqual(expectOk(client.opener.open(reply), "open reply"), utf8("reply"));
    // The same text sealed twice differs: each frame has its own nonce.
    assert.notStrictEqual(
      hex(expectOk(client.sealer.seal(utf8("x")), "x")),
      hex(expectOk(client.sealer.seal(utf8("x")), "x again")),
    );
  });

  it("altered_reordered_replayed_or_reflected_frames_do_not_open", () => {
    const hostKey = HostKey.generate();
    // Altered: the first byte, the last tag byte, or cut short.
    const alterations: ReadonlyArray<(frame: Uint8Array) => Uint8Array> = [
      (frame) => frame.with(0, frame[0]! ^ 1),
      (frame) => frame.with(frame.length - 1, frame[frame.length - 1]! ^ 1),
      (frame) => frame.slice(0, TAG_BYTES - 1),
    ];
    for (const alter of alterations) {
      const [client, host] = pair(hostKey);
      const frame = expectOk(client.sealer.seal(utf8("first")), "first");
      expectErr(host.opener.open(alter(frame)), "frame", "altered");
    }

    {
      const [client, host] = pair(hostKey);
      expectOk(client.sealer.seal(utf8("first")), "first");
      const second = expectOk(client.sealer.seal(utf8("second")), "second");
      expectErr(host.opener.open(second), "frame", "reordered");
    }

    {
      const [client, host] = pair(hostKey);
      const once = expectOk(client.sealer.seal(utf8("once")), "once");
      assert.deepStrictEqual(expectOk(host.opener.open(once), "open once"), utf8("once"));
      expectErr(host.opener.open(once), "frame", "replayed");
    }

    // A host frame sent back to the host does not open as the client's.
    const [, host] = pair(hostKey);
    const reflected = expectOk(host.sealer.seal(utf8("reflected")), "reflected");
    expectErr(host.opener.open(reflected), "frame", "reflected");
  });

  // Every connection derives its own keys, so a frame recorded on one connection (even its first,
  // at the same position) opens on no other, to the same host with the same pinned key.
  it("a_frame_replayed_into_another_connection_does_not_open", () => {
    const hostKey = HostKey.generate();
    const [first] = pair(hostKey);
    const recorded = expectOk(first.sealer.seal(utf8('{"session":"token"}')), "recorded");
    for (let round = 0; round < 16; round += 1) {
      const [, host] = pair(hostKey);
      expectErr(host.opener.open(recorded), "frame", `connection ${round}`);
    }
    // And a host frame recorded once does not open for another client.
    const [, host] = pair(hostKey);
    const reply = expectOk(host.sealer.seal(utf8("reply")), "reply");
    const [client] = pair(hostKey);
    expectErr(client.opener.open(reply), "frame", "another client");
  });

  it("an_impostor_host_or_another_origin_fails_the_pin", () => {
    const hostKey = HostKey.generate();
    const impostor = HostKey.generate();
    {
      const initiator = expectOk(Initiator.make(), "initiator");
      const { welcome } = expectOk(accept(initiator.hello(), impostor, ORIGIN), "impostor accept");
      expectErr(initiator.finish(welcome, hostKey.pin(), ORIGIN), "hostProof", "impostor");
    }
    {
      const initiator = expectOk(Initiator.make(), "initiator");
      const { welcome } = expectOk(
        accept(initiator.hello(), hostKey, "https://other.example"),
        "other origin accept",
      );
      expectErr(initiator.finish(welcome, hostKey.pin(), ORIGIN), "hostProof", "other origin");
    }
    // A welcome replayed into another handshake names other keys.
    const first = expectOk(Initiator.make(), "first");
    const { welcome } = expectOk(accept(first.hello(), hostKey, ORIGIN), "accept");
    const second = expectOk(Initiator.make(), "second");
    expectErr(second.finish(welcome, hostKey.pin(), ORIGIN), "hostProof", "replayed welcome");
  });

  // The cross-language contract: clients check their X25519, key schedule, frames and host proof
  // against this file. The keys are RFC 7748 section 6.1's (client: Alice, host: Bob) and a fixed
  // host key, which signs deterministically (RFC 6979). The file is read, never written: Rust's
  // `WONDER_UPDATE_VECTORS=1` is the only writer.
  it("the_client_test_vectors_match_this_channel", () => {
    const clientPrivate = "77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a";
    const serverPrivate = "5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb";
    const clientKey = unhex("8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a");
    const serverKey = unhex("de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f");
    const secret = unhex("4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742");
    const hostSecret = filled(0x5c, 32);
    const hostKey = expectOk(HostKey.fromSecretBytes(hostSecret), "host key");
    const nonce = handshakeNonce(clientKey, serverKey);
    const welcome = welcomeText({
      serverKey: base64Url(serverKey),
      proof: expectOk(hostKey.prove(ORIGIN, nonce), "proof"),
    });
    const hello = helloText({ v: VERSION, clientKey: base64Url(clientKey) });
    const { proof } = expectOk(parseWelcome(welcome), "welcome");
    assert.isTrue(Result.isSuccess(verifyHostProof(hostKey.pin(), ORIGIN, nonce, proof)));

    const { toHost, toClient } = expectOk(schedule(secret, clientKey, serverKey), "schedule");
    const clientOut = expectOk(directions(toHost, toClient), "client").sealer;
    const hostOut = expectOk(directions(toClient, toHost), "host").sealer;
    const frames: Array<{ direction: string; plaintext: string; sealed: string }> = [];
    for (const [direction, plaintext] of [
      ["clientToHost", '{"session":"vector-session"}'],
      ["clientToHost", '{"jsonrpc":"2.0","id":1,"method":"auth.challenge"}'],
      ["hostToClient", '{"jsonrpc":"2.0","id":1,"result":{}}'],
      ["clientToHost", ""],
    ] as const) {
      const sealer = direction === "clientToHost" ? clientOut : hostOut;
      const sealed = expectOk(sealer.seal(utf8(plaintext)), "seal");
      frames.push({ direction, plaintext, sealed: base64Url(sealed) });
    }
    // `serde_json::json!` is a sorted map and `to_string_pretty` indents by two spaces.
    const vector = {
      clientKey: base64Url(clientKey),
      clientPrivate,
      clientToHostKey: hex(toHost),
      frames,
      handshakeNonce: nonce,
      hello,
      hostKeyPin: hostKey.pin(),
      hostSecret: hex(hostSecret),
      hostToClientKey: hex(toClient),
      origin: ORIGIN,
      otherOrigin: "https://other.example",
      serverKey: base64Url(serverKey),
      serverPrivate,
      sharedSecret: hex(secret),
      version: VERSION,
      welcome,
    };
    assert.deepStrictEqual(Object.keys(vector), Object.keys(vector).toSorted());
    assert.strictEqual(
      repositoryFile("tests/contracts/native/sealed-v1.json"),
      `${JSON.stringify(vector, null, 2)}\n`,
      "the port no longer matches the contract; the file is Rust's to rewrite, not this test's",
    );
  });

  it("the_host_reads_only_this_versions_hello", () => {
    const hostKey = HostKey.generate();
    const key = base64Url(filled(9, 32));
    const hellos = [
      "",
      "{}",
      `{"v":"wonder-sealed-v0","clientKey":"${key}"}`,
      `{"v":"${VERSION}","clientKey":"short"}`,
      `{"v":"${VERSION}","clientKey":"${key}","extra":1}`,
      // The all-zero point gives an all-zero secret; ring refuses it, and so does OpenSSL.
      `{"v":"${VERSION}","clientKey":"${base64Url(filled(0, 32))}"}`,
      "x".repeat(MAX_HANDSHAKE_BYTES + 1),
    ];
    for (const hello of hellos) {
      expectErr(accept(hello, hostKey, ORIGIN), "handshake", hello);
    }
    // Not in Rust: the list's shape of hello with a real key is accepted, so each refusal above
    // is for its own reason.
    assert.isTrue(
      Result.isSuccess(accept(`{"v":"${VERSION}","clientKey":"${key}"}`, hostKey, ORIGIN)),
    );
  });
});

// What the Rust code gets from the language, its derives and ring, checked here because the port
// writes it by hand. Each case names the Rust behavior it holds the port to.
describe("the port keeps what Rust, serde and ring give the channel", () => {
  const hostKey = HostKey.generate();
  const key = base64Url(filled(9, 32));
  const helloWith = (clientKey: string): string => `{"v":"${VERSION}","clientKey":"${clientKey}"}`;

  it("MAX_HANDSHAKE_BYTES counts UTF-8 bytes, not UTF-16 units", () => {
    const hello = helloWith(key);
    const room = MAX_HANDSHAKE_BYTES - Buffer.byteLength(hello);
    assert.isTrue(Result.isSuccess(accept(hello + " ".repeat(room), hostKey, ORIGIN)), "4096");
    expectErr(accept(hello + " ".repeat(room + 1), hostKey, ORIGIN), "handshake", "4097");

    // An accepted hello is ASCII, so only a welcome can show bytes against units: its proof may
    // carry an ignored field, here two-byte characters. 4096 bytes opens; 4097 bytes, which is
    // far fewer than 4096 UTF-16 units, does not.
    const finishPadded = (extraBytes: number): Result.Result<Directions, SealedError> => {
      const initiator = expectOk(Initiator.make(), "initiator");
      const { welcome } = expectOk(accept(initiator.hello(), hostKey, ORIGIN), "accept");
      const { serverKey, proof } = expectOk(parseWelcome(welcome), "welcome");
      const padded = (pad: string): string =>
        JSON.stringify({ serverKey, proof: { ...proof, pad } });
      const wide = Math.floor((MAX_HANDSHAKE_BYTES - Buffer.byteLength(padded(""))) / 2);
      const base = padded("\u{e9}".repeat(wide));
      const text = base + " ".repeat(MAX_HANDSHAKE_BYTES - Buffer.byteLength(base) + extraBytes);
      assert.strictEqual(Buffer.byteLength(text), MAX_HANDSHAKE_BYTES + extraBytes);
      assert.isBelow(text.length, MAX_HANDSHAKE_BYTES - 1_000);
      return initiator.finish(text, hostKey.pin(), ORIGIN);
    };
    expectOk(finishPadded(0), "4096 bytes");
    expectErr(finishPadded(1), "handshake", "4097 bytes");
  });

  it("URL_SAFE_NO_PAD.decode refuses padding, other alphabets and non-canonical trailing bits", () => {
    assert.isTrue(Result.isSuccess(accept(helloWith(key), hostKey, ORIGIN)));
    // 43 characters carry 258 bits; the last character's low two bits must be zero ("k" is not "l").
    const nonCanonical = `${key.slice(0, -1)}l`;
    assert.deepStrictEqual(Buffer.from(nonCanonical, "base64url"), Buffer.from(key, "base64url"));
    const standard = Buffer.from(filled(0xfb, 32)).toString("base64").replace(/=+$/, "");
    assert.match(standard, /[+/]/);
    for (const clientKey of [
      `${key}=`,
      nonCanonical,
      standard,
      ` ${key}`,
      `${key}\n`,
      `${key.slice(0, 20)} ${key.slice(20)}`,
      base64Url(filled(9, 31)),
      base64Url(filled(9, 33)),
      "",
    ]) {
      expectErr(accept(helloWith(clientKey), hostKey, ORIGIN), "handshake", clientKey);
    }
  });

  it("small-order client keys are refused, as ring refuses an all-zero secret", () => {
    // The seven canonical-range encodings of the small-order points (0, 1, the two of order 8,
    // p - 1, p, p + 1). Every one gives the all-zero secret under RFC 7748, which ring refuses.
    const smallOrder = [
      "0000000000000000000000000000000000000000000000000000000000000000",
      "0100000000000000000000000000000000000000000000000000000000000000",
      "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
      "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
      "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
      "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
      "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    ];
    for (const point of smallOrder) {
      expectErr(accept(helloWith(base64Url(unhex(point))), hostKey, ORIGIN), "handshake", point);
      // RFC 7748 ignores the top bit, so the same point with it set is the same refusal.
      const low = unhex(point);
      const high = low.with(31, low[31]! | 0x80);
      expectErr(accept(helloWith(base64Url(high)), hostKey, ORIGIN), "handshake", `${point}|80`);
    }
  });

  it("serde reads a hello as its fields once each, in either order, or as an array of them", () => {
    assert.deepStrictEqual(expectOk(parseHello(`{"clientKey":"k","v":"x"}`), "reordered"), {
      v: "x",
      clientKey: "k",
    });
    assert.deepStrictEqual(expectOk(parseHello(` \t\r\n["x","k"]\n`), "array form"), {
      v: "x",
      clientKey: "k",
    });
    assert.deepStrictEqual(expectOk(parseHello(`{"v":"\\ud83d\\ude00","clientKey":"k"}`), "pair"), {
      v: "\u{1F600}",
      clientKey: "k",
    });
    for (const refused of [
      `{"v":"x","clientKey":"k","v":"x"}`,
      `{"v":"x","clientKey":"k","clientKey":"k"}`,
      `{"v":"x"}`,
      `{"v":"x","clientKey":null}`,
      `{"v":"x","clientKey":1}`,
      `{"v":"x","clientKey":["k"]}`,
      `{"v":"x","client_key":"k"}`,
      `{"v":"x","clientKey":"k","__proto__":{}}`,
      `{"v":"\\ud800","clientKey":"k"}`,
      `{"v":"x","clientKey":"k"} x`,
      `\u{feff}{"v":"x","clientKey":"k"}`,
      `{"v":"x","clientKey":"k",}`,
      `{'v':'x','clientKey':'k'}`,
      `["x"]`,
      `["x","k","more"]`,
      `["x",1]`,
      `"x"`,
      `null`,
      `1`,
      `true`,
      `[]`,
      `{"v":"\ud800","clientKey":"k"}`,
    ]) {
      expectErr(parseHello(refused), "handshake", refused);
    }
  });

  it("serde refuses an unknown welcome field but ignores one inside the proof", () => {
    const proof = `{"hostKey":"h","signature":"s"}`;
    const welcome = { serverKey: "k", proof: { hostKey: "h", signature: "s" } };
    for (const accepted of [
      `{"serverKey":"k","proof":${proof}}`,
      `{"proof":${proof},"serverKey":"k"}`,
      // HostProof is not deny_unknown_fields: serde skips the value, whatever it holds.
      `{"serverKey":"k","proof":{"hostKey":"h","extra":{"a":[1,{"hostKey":"x"}],"a":"\\ud800"},"signature":"s","extra":2}}`,
      `{"serverKey":"k","proof":["h","s"]}`,
      `["k",${proof}]`,
    ]) {
      assert.deepStrictEqual(expectOk(parseWelcome(accepted), accepted), welcome);
    }
    for (const refused of [
      `{"serverKey":"k","proof":${proof},"extra":1}`,
      `{"serverKey":"k","proof":${proof},"proof":${proof}}`,
      `{"serverKey":"k","proof":{"hostKey":"h","signature":"s","hostKey":"h"}}`,
      `{"serverKey":"k","proof":{"hostKey":"h"}}`,
      `{"serverKey":"k","proof":{"hostKey":"h","signature":1}}`,
      `{"serverKey":"k","proof":{"hostKey":"h","signature":"s","\\ud800":1}}`,
      `{"serverKey":"k","proof":["h","s","more"]}`,
      `{"serverKey":"k","proof":null}`,
      `{"serverKey":"k"}`,
      `{"proof":${proof}}`,
    ]) {
      expectErr(parseWelcome(refused), "handshake", refused);
    }
  });

  it("the opening is an externally tagged enum: exactly one key", () => {
    assert.deepStrictEqual(expectOk(parseOpening(utf8(`{"session":"token"}`)), "session"), {
      _tag: "Session",
      session: "token",
    });
    assert.deepStrictEqual(expectOk(parseOpening(utf8(`{"session":""}`)), "empty token"), {
      _tag: "Session",
      session: "",
    });
    assert.deepStrictEqual(expectOk(parseOpening(utf8(` {"renew":{"deviceId":"d"}} `)), "renew"), {
      _tag: "Renew",
      deviceId: "d",
    });
    assert.deepStrictEqual(expectOk(parseOpening(utf8(`{"renew":["d"]}`)), "array form"), {
      _tag: "Renew",
      deviceId: "d",
    });
    for (const refused of [
      ``,
      `{}`,
      `"session"`,
      `"renew"`,
      `["session","token"]`,
      `{"session":"token","renew":{"deviceId":"d"}}`,
      `{"session":"token","session":"token"}`,
      `{"session":1}`,
      `{"session":null}`,
      `{"session":{"session":"token"}}`,
      `{"Session":"token"}`,
      `{"renew":"d"}`,
      `{"renew":{}}`,
      `{"renew":{"deviceId":"d","extra":1}}`,
      `{"renew":{"deviceId":"d","deviceId":"d"}}`,
      `{"renew":{"device_id":"d"}}`,
      `{"renew":{"deviceId":1}}`,
      `{"renew":[]}`,
      `{"renew":["d","e"]}`,
      `{"challenge":{}}`,
      `{"session":"\\udc00"}`,
      `null`,
    ]) {
      expectErr(parseOpening(utf8(refused)), "handshake", refused);
    }
    // `serde_json::from_slice`: bytes that are not UTF-8, and a byte order mark, are not JSON.
    expectErr(parseOpening(Uint8Array.of(0x7b, 0x22, 0xff, 0x22, 0x7d)), "handshake", "not UTF-8");
    const marked = Uint8Array.of(0xef, 0xbb, 0xbf, ...utf8(`{"session":"token"}`));
    expectErr(parseOpening(marked), "handshake", "byte order mark");
  });

  it("the renewal answer and replies are the Rust types' JSON", () => {
    assert.deepStrictEqual(
      expectOk(parseRenewAnswer(utf8(`{"signature":"s","challengeId":"c"}`)), "answer"),
      { challengeId: "c", signature: "s" },
    );
    for (const refused of [
      `{"challengeId":"c"}`,
      `{"challengeId":"c","signature":"s","extra":1}`,
      `{"challengeId":"c","signature":"s","signature":"s"}`,
      `{"challengeId":"c","signature":null}`,
      `{"challenge_id":"c","signature":"s"}`,
      `{}`,
      `[]`,
    ]) {
      expectErr(parseRenewAnswer(utf8(refused)), "handshake", refused);
    }
    assert.strictEqual(
      renewalChallenge(`{"challengeId":"c"}`),
      `{"challenge":{"challengeId":"c"}}`,
    );
    const session = {
      sessionToken: 't"\n',
      csrfToken: "c",
      deviceId: "d\u{e9}",
      hostInstallationId: "h",
    };
    assert.strictEqual(
      renewalRenewed({ ...session, expiresAtMs: undefined }),
      `{"renewed":{"sessionToken":"t\\"\\n","csrfToken":"c","deviceId":"d\u{e9}","hostInstallationId":"h"}}`,
    );
    // A u64 above 2^53 keeps every digit.
    assert.strictEqual(
      renewalRenewed({ ...session, expiresAtMs: 18446744073709551614n }),
      `{"renewed":{"sessionToken":"t\\"\\n","csrfToken":"c","deviceId":"d\u{e9}","hostInstallationId":"h","expiresAtMs":18446744073709551614}}`,
    );
  });

  it("SealedError carries the Rust Display text", () => {
    assert.deepStrictEqual(
      (["handshake", "hostProof", "frame", "exhausted"] as const).map(
        (reason) => new SealedError(reason).message,
      ),
      [
        "The computer did not complete a secure connection.",
        "This computer's key does not match the one from pairing. Pair it again.",
        "The secure connection was interrupted.",
        "The secure connection ran too long. Reconnect.",
      ],
    );
  });

  it("an initiator finishes once, as Rust's `finish(self)`", () => {
    const initiator = expectOk(Initiator.make(), "initiator");
    const { welcome } = expectOk(accept(initiator.hello(), hostKey, ORIGIN), "accept");
    expectOk(initiator.finish(welcome, hostKey.pin(), ORIGIN), "first finish");
    expectErr(initiator.finish(welcome, hostKey.pin(), ORIGIN), "handshake", "second finish");
  });

  it("keys and counters outside their Rust types are refused", () => {
    const k = filled(1, 32);
    expectErr(directions(filled(1, 31), k), "handshake", "31-byte key");
    expectErr(directions(k, filled(1, 33)), "handshake", "33-byte key");
    expectErr(directions(k, k, { out: -1n }), "handshake", "negative counter");
    expectErr(directions(k, k, { inn: 1n << 64n }), "handshake", "counter above u64");
    expectErr(schedule(k, filled(1, 31), k), "handshake", "31-byte client key");
    expectErr(Initiator.fromPrivateKey(filled(1, 31)), "handshake", "31-byte private key");
  });
});
