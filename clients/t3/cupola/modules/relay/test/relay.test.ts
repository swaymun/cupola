// @effect-diagnostics nodeBuiltinImport:off -- the relay's files and its stand-in cloudflared are on disk.
/**
 * crates/wonderd/src/relay.rs `mod tests`, the tests that need no host: the supervisor, the
 * manager, the Worker client and the address checks. Each keeps its Rust name. The Worker and
 * `cloudflared` are stand-ins on this box (helpers.ts); nothing leaves it.
 */
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import { HostKeyFile } from "@cupola/module-lan";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { Fuzz } from "../../rpc-core/test/fuzz.ts";
import * as Relay from "../src/relay.ts";
import {
  type Reply,
  fakeCloudflared,
  generatedKey,
  GRANT,
  LABEL,
  lines,
  manager,
  ORIGIN,
  run,
  sameKey,
  stubWorker,
  supervisor,
  tempDir,
  token,
  until,
  untilReady,
  verify,
} from "./helpers.ts";

const remove = (dir: string): void => NodeFs.rmSync(dir, { recursive: true, force: true });
const exists = (path: string): boolean => NodeFs.existsSync(path);
const enable = (relay: Relay.Manager, grant: string, label: string) =>
  Effect.runPromise(Effect.result(relay.enable(grant, label)));
const setAllowed = (relay: Relay.Manager, allowed: boolean) =>
  Effect.runPromise(Effect.result(relay.setAllowed(allowed)));
const reason = (result: Result.Result<Relay.RelayView, Relay.EnableError>): string =>
  Result.isFailure(result) ? result.failure.reason : assert.fail("expected the grant to be refused");
const viewOf = <E>(result: Result.Result<Relay.RelayView, E>): Relay.RelayView =>
  Result.isSuccess(result) ? result.success : assert.fail(`expected a view, got ${JSON.stringify(result.failure)}`);

describe("the relay supervisor (crates/wonderd/src/relay.rs)", () => {
  /**
   * The D4 check: the argv and token-file mode `cloudflared` sees, a restart with a fresh token
   * after it exits, and a 410 turning the relay off with the stated message.
   */
  it("supervises_cloudflared_restarts_after_exit_and_turns_off_on_gone", async () => {
    const dir = tempDir();
    const stub = await stubWorker([
      token("token-one"),
      token("token-two"),
      [410, undefined, { error: "relay_gone", message: "Remote access is off." }],
    ]);
    try {
      const { binary, record } = fakeCloudflared(dir, 100);
      const key = generatedKey();
      const relay = supervisor(dir, binary, stub.base, key);
      const finished = await run(relay, "grant-secret").finished;

      const tokenFile = NodePath.join(dir, Relay.TOKEN_FILE);
      const expectedArgv = `tunnel|--no-autoupdate|run|--token-file|${tokenFile}`;
      assert.deepStrictEqual(
        lines(record),
        [`argv=${expectedArgv} mode=600 token=token-one`, `argv=${expectedArgv} mode=600 token=token-two`],
        "cloudflared runs once per token, restarted after exit",
      );

      assert.strictEqual(stub.requests.length, 3);
      for (const [index, [path, body]] of stub.requests.entries()) {
        assert.strictEqual(path, `connect ${LABEL}`);
        verify(sameKey(key), "relay-connect", LABEL, body);
        assert.strictEqual(body["grant"], index === 0 ? "grant-secret" : undefined, "only the first connect redeems the grant");
      }

      assert.deepStrictEqual(finished, {
        enabled: false,
        state: "off",
        label: undefined,
        origin: undefined,
        detail: Relay.OFF_MESSAGE,
      });
      assert.deepStrictEqual(Relay.readStatus(dir), finished);
      assert.isFalse(exists(tokenFile), "the token is deleted with the relay");
      assert.strictEqual(NodeFs.statSync(NodePath.join(dir, Relay.STATUS_FILE)).mode & 0o777, 0o600);
    } finally {
      await stub.close();
      remove(dir);
    }
  });

  it("waits_out_a_full_relay_and_drops_a_refused_grant", async () => {
    const dir = tempDir();
    const stub = await stubWorker([
      [403, undefined, { error: "invalid_grant" }],
      [503, 600, { error: "relay_full" }],
      token("token-one"),
    ]);
    try {
      const { binary, record } = fakeCloudflared(dir, undefined);
      const started = run(supervisor(dir, binary, stub.base, generatedKey()), "grant-secret");

      const seen: Array<string | undefined> = [];
      await until(
        () => {
          const status = Relay.readStatus(dir);
          if (seen.length === 0 || seen[seen.length - 1] !== status.detail) seen.push(status.detail);
          assert.strictEqual(status.state, "ready", `never ready: ${JSON.stringify(seen)}`);
        },
        10_000,
        1,
      );
      assert.include(seen, Relay.FULL_MESSAGE, `the full relay is reported: ${JSON.stringify(seen)}`);
      const ready = Relay.readStatus(dir);
      assert.isTrue(ready.enabled);
      assert.strictEqual(ready.origin, ORIGIN);
      assert.deepStrictEqual(
        stub.requests.map(([, body]) => body["grant"]),
        ["grant-secret", undefined, undefined],
      );

      await started.stop();
      const stopped = await started.finished;
      assert.notStrictEqual(stopped.state, "ready", "the tunnel is gone");
      assert.isTrue(stopped.enabled, "stopping Cupola keeps the relay turned on");
      assert.strictEqual(stopped.origin, ready.origin, "and its address");
      assert.deepStrictEqual(Relay.readStatus(dir), stopped);
      assert.strictEqual(stopped.state, "stopped");
      assert.strictEqual(stopped.detail, undefined);
      assert.isFalse(exists(NodePath.join(dir, Relay.TOKEN_FILE)));
      assert.strictEqual(lines(record).length, 1);
    } finally {
      await stub.close();
      remove(dir);
    }
  });

  /**
   * HUNT-RELAY finding 2: the Worker's reply names the address the daemon then trusts as the relay
   * origin. Only this label's own relay address is accepted: another host, a port, a path or plain
   * HTTP is a bad reply, retried without starting `cloudflared`.
   */
  it("an_origin_other_than_this_labels_own_address_is_not_adopted", async () => {
    const dir = tempDir();
    const bad = [
      "https://evil.example",
      "https://tailnet-host.tail1234.ts.net",
      "https://r-k7xq2abcdefghijklmnopqrstu.getcupola.app:8443",
      "https://r-k7xq2abcdefghijklmnopqrstu.getcupola.app/api",
      "http://r-k7xq2abcdefghijklmnopqrstu.getcupola.app",
      "https://r-zzzzzzzzzzzzzzzzzzzzzzzzzz.getcupola.app",
      "https://r-k7xq2abcdefghijklmnopqrstu.getcupola.app@evil.example",
      "https://r-k7xq2abcdefghijklmnopqrstu.",
      "https://localhost",
    ];
    const stub = await stubWorker([
      ...bad.map((origin) => [200, undefined, { token: "bad-token", origin }] as const),
      token("good-token"),
    ]);
    try {
      const { binary, record } = fakeCloudflared(dir, undefined);
      const started = run(supervisor(dir, binary, stub.base, generatedKey()), "grant-secret");
      await until(
        () => {
          const status = Relay.readStatus(dir);
          assert.isTrue(status.origin === undefined || status.origin === ORIGIN, `adopted ${String(status.origin)}`);
          assert.strictEqual(status.state, "ready", "never ready");
        },
        10_000,
        1,
      );
      await started.stop();
      await started.finished;
      const runs = lines(record);
      assert.strictEqual(runs.length, 1, runs.join("\n"));
      assert.include(runs[0], "token=good-token");
    } finally {
      await stub.close();
      remove(dir);
    }
  });
});

describe("the relay manager (crates/wonderd/src/relay.rs)", () => {
  /**
   * The owner's setting gates the tunnel: a grant is refused (and nothing reaches the Worker or
   * starts `cloudflared`) until the owner allows the relay; then it starts, the daemon trusts the
   * relay origin, and turning it off stops `cloudflared` and forgets the token. (Rust also released
   * the address at the service; off now keeps the label so `cupola relay on` reconnects without a
   * phone, W18-FIX-RELAY-RESUME.)
   */
  it("the_owners_setting_gates_the_tunnel_and_off_stops_it", async () => {
    const dir = tempDir();
    const stub = await stubWorker([token("token-one")]);
    const { binary, record } = fakeCloudflared(dir, undefined);
    const { relay, close } = await manager(dir, Relay.Cloudflared.at(binary), stub.base);
    try {
      assert.strictEqual(reason(await enable(relay, GRANT, LABEL)), "NotAllowed");
      assert.strictEqual(reason(await enable(relay, "short", LABEL)), "Invalid");
      assert.strictEqual(reason(await enable(relay, GRANT, "UPPER")), "Invalid");
      assert.strictEqual(stub.requests.length, 0);
      assert.isFalse(exists(record), "cloudflared never started");
      assert.strictEqual(Relay.relayOrigin(dir), undefined);

      const waiting = viewOf(await setAllowed(relay, true));
      assert.isTrue(waiting.allowed && !waiting.enabled);
      assert.strictEqual(waiting.detail, Relay.WAITING_MESSAGE);
      assert.strictEqual(stub.requests.length, 0, "no grant yet");

      viewOf(await enable(relay, GRANT, LABEL));
      await untilReady(dir);
      assert.strictEqual(Relay.relayOrigin(dir), ORIGIN);
      assert.strictEqual(Relay.view(dir).origin, ORIGIN);

      const off = viewOf(await setAllowed(relay, false));
      assert.deepStrictEqual(off, { allowed: false, enabled: false, state: "off", origin: undefined, detail: undefined });
      assert.strictEqual(Relay.relayOrigin(dir), undefined, "no longer trusted");
      assert.isFalse(exists(NodePath.join(dir, Relay.TOKEN_FILE)));
      assert.deepStrictEqual(stub.requests.map(([path]) => path), [`connect ${LABEL}`], "nothing released at the service");
      assert.strictEqual(stub.requests[0]![1]["grant"], GRANT);
      const key = await Effect.runPromise(HostKeyFile.loadOrCreateHostKey(dir));
      verify(key, "relay-connect", LABEL, stub.requests[0]![1]);
      assert.strictEqual(Relay.readStatus(dir).label, LABEL, "the label is kept for relay on");
      assert.strictEqual(lines(record).length, 1);
      assert.strictEqual(reason(await enable(relay, GRANT, LABEL)), "NotAllowed");
    } finally {
      await close();
      await stub.close();
      remove(dir);
    }
  });

  /** A restarted daemon reconnects at the same address without a grant, only while the owner allows the relay. */
  it("a_restarted_daemon_reconnects_without_a_grant_only_when_allowed", async () => {
    const dir = tempDir();
    const stub = await stubWorker([token("token-two")]);
    const { binary } = fakeCloudflared(dir, undefined);
    await Effect.runPromise(
      Relay.writeStatus(dir, { enabled: true, state: "stopped", label: LABEL, origin: ORIGIN, detail: undefined }),
    );
    // The owner turned it off. (Rust read a missing settings file as off too; here a folder from
    // before the file existed counts as allowed: "an update keeps a relay that was on" below.)
    await Effect.runPromise(Relay.writeSettings(dir, { allowed: false }));
    const { relay, close } = await manager(dir, Relay.Cloudflared.at(binary), stub.base);
    try {
      await Effect.runPromise(relay.resume);
      // Rust waits 50 ms and looks; here nothing was started at all, so there is nothing to wait for.
      assert.isFalse(await Effect.runPromise(relay.running), "not allowed");
      assert.strictEqual(stub.requests.length, 0, "not allowed");

      await Effect.runPromise(Relay.writeSettings(dir, { allowed: true }));
      await Effect.runPromise(relay.resume);
      await untilReady(dir);
      assert.strictEqual(stub.requests.length, 1);
      assert.strictEqual(stub.requests[0]![0], `connect ${LABEL}`);
      assert.isFalse("grant" in stub.requests[0]![1]);
      await Effect.runPromise(relay.shutdown);
      const stopped = Relay.readStatus(dir);
      assert.isTrue(stopped.enabled, "a daemon stop keeps the relay on");
      assert.strictEqual(stopped.state, "stopped");
    } finally {
      await close();
      await stub.close();
      remove(dir);
    }
  });

  /**
   * Without `cloudflared` the relay says what to install and keeps its address; once it is
   * installed, `cupola relay on` (the owner's setting again) finds it and starts the tunnel
   * without a new grant.
   */
  it("installing_cloudflared_then_relay_on_starts_the_tunnel", async () => {
    const dir = tempDir();
    const bin = NodePath.join(dir, "bin");
    NodeFs.mkdirSync(bin);
    const stub = await stubWorker([token("token-one"), token("token-two")]);
    const { relay, close } = await manager(dir, Relay.Cloudflared.search([bin]), stub.base);
    try {
      viewOf(await setAllowed(relay, true));
      viewOf(await enable(relay, GRANT, LABEL));
      await until(() => assert.strictEqual(Relay.readStatus(dir).state, "unavailable", JSON.stringify(Relay.readStatus(dir))));
      const missing = Relay.readStatus(dir);
      assert.strictEqual(missing.detail, Relay.NO_CLOUDFLARED_MESSAGE);
      assert.isTrue(missing.enabled, "the address is kept for the retry");
      assert.strictEqual(missing.label, LABEL);
      assert.strictEqual(Relay.view(dir).detail, Relay.NO_CLOUDFLARED_MESSAGE);

      const { record } = fakeCloudflared(bin, undefined);
      viewOf(await setAllowed(relay, true));
      await untilReady(dir);
      assert.strictEqual(lines(record).length, 1);
      assert.strictEqual(stub.requests.length, 2);
      assert.strictEqual(stub.requests[0]![1]["grant"], GRANT);
      assert.isFalse("grant" in stub.requests[1]![1], "no new grant needed");
      await Effect.runPromise(relay.shutdown);
    } finally {
      await close();
      await stub.close();
      remove(dir);
    }
  });
});

describe("the relay across an update and `cupola relay on` (W18-FIX-RELAY-RESUME)", () => {
  /**
   * A data folder whose relay was on before `relay-settings.json` existed: the host's start counts
   * it as allowed, writes the file once and reconnects without a grant. A folder whose relay is off,
   * or whose label is not one the service issues, gets no file.
   */
  it("an update keeps a relay that was on before the settings file existed", async () => {
    const dir = tempDir();
    const stub = await stubWorker([token("token-after-update")]);
    const { binary, record } = fakeCloudflared(dir, undefined);
    await Effect.runPromise(
      Relay.writeStatus(dir, { enabled: true, state: "stopped", label: LABEL, origin: ORIGIN, detail: undefined }),
    );
    const settings = NodePath.join(dir, Relay.SETTINGS_FILE);
    assert.isFalse(exists(settings));
    const { relay, close } = await manager(dir, Relay.Cloudflared.at(binary), stub.base);
    try {
      await Effect.runPromise(relay.resume);
      await untilReady(dir);
      assert.deepStrictEqual(Relay.readSettings(dir), { allowed: true });
      assert.strictEqual(NodeFs.statSync(settings).mode & 0o777, 0o600);
      assert.deepStrictEqual(stub.requests.map(([path]) => path), [`connect ${LABEL}`]);
      assert.isFalse("grant" in stub.requests[0]![1]);
      assert.strictEqual(lines(record).length, 1);
      await Effect.runPromise(relay.shutdown);
    } finally {
      await close();
      await stub.close();
      remove(dir);
    }

    for (const status of [
      { enabled: false, state: "off", label: undefined, origin: undefined, detail: undefined },
      { enabled: true, state: "stopped", label: "NOT-A-LABEL", origin: ORIGIN, detail: undefined },
    ] as const) {
      const other = tempDir();
      try {
        await Effect.runPromise(Relay.writeStatus(other, status));
        const { relay: idle, close: closeIdle } = await manager(other, Relay.Cloudflared.none(), "http://127.0.0.1:1");
        await Effect.runPromise(idle.resume);
        assert.isFalse(exists(NodePath.join(other, Relay.SETTINGS_FILE)), JSON.stringify(status));
        assert.isFalse(await Effect.runPromise(idle.running));
        await closeIdle();
      } finally {
        remove(other);
      }
    }
    // An owner's explicit "off" is never overridden.
    const off = tempDir();
    try {
      await Effect.runPromise(Relay.writeStatus(off, { enabled: true, state: "stopped", label: LABEL, origin: ORIGIN, detail: undefined }));
      await Effect.runPromise(Relay.writeSettings(off, { allowed: false }));
      const { relay: idle, close: closeIdle } = await manager(off, Relay.Cloudflared.none(), "http://127.0.0.1:1");
      await Effect.runPromise(idle.resume);
      assert.deepStrictEqual(Relay.readSettings(off), { allowed: false });
      assert.isFalse(await Effect.runPromise(idle.running));
      await closeIdle();
    } finally {
      remove(off);
    }
  });

  /** `cupola relay on` starts a relay that is on with a label and not running, without a host restart; `off` stops it and `on` brings it back. */
  it("relay on starts the stopped tunnel without a restart, off stops it and on restarts it", async () => {
    const dir = tempDir();
    const stub = await stubWorker([token("token-on"), token("token-again"), token("token-granted")]);
    const { binary, record } = fakeCloudflared(dir, undefined);
    await Effect.runPromise(
      Relay.writeStatus(dir, { enabled: true, state: "stopped", label: LABEL, origin: ORIGIN, detail: undefined }),
    );
    await Effect.runPromise(Relay.writeSettings(dir, { allowed: false }));
    const { relay, close } = await manager(dir, Relay.Cloudflared.at(binary), stub.base);
    try {
      await Effect.runPromise(relay.resume);
      assert.isFalse(await Effect.runPromise(relay.running), "the owner turned it off");
      viewOf(await setAllowed(relay, true));
      assert.isTrue(await Effect.runPromise(relay.running), "relay on started the supervisor");
      await untilReady(dir);
      assert.deepStrictEqual(stub.requests.map(([path]) => path), [`connect ${LABEL}`]);
      assert.strictEqual(lines(record).length, 1);

      const off = viewOf(await setAllowed(relay, false));
      assert.deepStrictEqual(off, { allowed: false, enabled: false, state: "off", origin: undefined, detail: undefined });
      assert.isFalse(await Effect.runPromise(relay.running));
      assert.strictEqual(Relay.relayOrigin(dir), undefined, "not trusted while off");

      // On again: the same address, no grant, no host restart.
      const on = viewOf(await setAllowed(relay, true));
      assert.isTrue(on.state === "starting" || on.state === "ready", JSON.stringify(on));
      assert.notStrictEqual(on.detail, Relay.WAITING_MESSAGE, "not waiting for a phone");
      await untilReady(dir);
      assert.deepStrictEqual(stub.requests.map(([path]) => path), [`connect ${LABEL}`, `connect ${LABEL}`]);
      assert.isFalse("grant" in stub.requests[1]![1]);
      assert.strictEqual(lines(record).length, 2);
      assert.strictEqual(Relay.relayOrigin(dir), ORIGIN);

      // A phone's grant while it runs replaces the supervisor; the answer says the new one starts, not the old one's "stopped".
      const granted = viewOf(await enable(relay, GRANT, LABEL));
      assert.isTrue(granted.state === "starting" || granted.state === "ready", JSON.stringify(granted));
      await untilReady(dir);
      assert.strictEqual(stub.requests[2]![1]["grant"], GRANT);
      await Effect.runPromise(relay.shutdown);
    } finally {
      await close();
      await stub.close();
      remove(dir);
    }
  });

  /**
   * The owner's MacBook (2026-11-27): its data folder was replaced by one with another host key but
   * the old `relay.json`, so every signed connect got `403 invalid_proof`, which the supervisor used
   * to retry each minute behind "Can't reach Cupola's relay service". Now the refusal stops the
   * supervisor with what the owner can do, keeps the relay on, and never starts `cloudflared`.
   */
  it("a label that belongs to another host key says so and stops asking", async () => {
    const dir = tempDir();
    const stub = await stubWorker([[403, undefined, { error: "invalid_proof" }]]);
    try {
      const { binary, record } = fakeCloudflared(dir, undefined);
      const started = run(supervisor(dir, binary, stub.base, generatedKey()), undefined);
      const finished = await started.finished;
      assert.deepStrictEqual(finished, {
        enabled: true,
        state: "unavailable",
        label: LABEL,
        origin: undefined,
        detail: Relay.KEY_MISMATCH_MESSAGE,
      });
      assert.strictEqual(stub.requests.length, 1, "asked once");
      assert.isFalse(exists(record), "cloudflared never started");
    } finally {
      await stub.close();
      remove(dir);
    }
  });
});

describe("the relay service's client (crates/wonderd/src/relay.rs)", () => {
  it("disable_treats_an_already_gone_host_as_done", async () => {
    const stub = await stubWorker([
      [410, undefined, { error: "relay_gone" }],
      [503, 60, { error: "temporarily_unavailable" }],
    ]);
    try {
      const key = generatedKey();
      const worker = new Relay.Worker(stub.base);
      const first = await Effect.runPromise(Effect.result(worker.disable(key, "label")));
      assert.isTrue(Result.isSuccess(first));
      const second = await Effect.runPromise(Effect.result(worker.disable(key, "label")));
      assert.strictEqual(Result.isFailure(second) ? second.failure.message : undefined, Relay.RETRYING_MESSAGE);
      verify(key, "relay-disable", "label", stub.requests[0]![1]);
    } finally {
      await stub.close();
    }
  });

  it("a Retry-After is whole seconds as Rust's `u64` reads them, or nothing", () => {
    for (const [header, expected] of [
      ["600", 600_000],
      [" 0 ", 0],
      ["+5", 5000],
      ["18446744073709551615", 18446744073709551615 * 1000],
      ["18446744073709551616", undefined],
      ["-1", undefined],
      ["1.5", undefined],
      ["Wed, 21 Oct 2026 07:28:00 GMT", undefined],
      ["", undefined],
      [undefined, undefined],
    ] as const) {
      assert.strictEqual(Relay.retryAfterMs(header), expected, String(header));
    }
  });

  it("a relay service that cannot be asked at all is retried in a minute, as an unreachable one is", async () => {
    const key = generatedKey();
    // No address (a host in tests, `Environment::disabled`), and one nothing listens on.
    for (const base of ["", "http://127.0.0.1:1"]) {
      const worker = new Relay.Worker(base);
      assert.deepStrictEqual(await Effect.runPromise(worker.connect(key, LABEL, undefined)), { _tag: "Retry", afterMs: 60_000 }, base);
      const released = await Effect.runPromise(Effect.result(worker.disable(key, LABEL)));
      assert.strictEqual(Result.isFailure(released) ? released.failure.message : undefined, Relay.RETRYING_MESSAGE, base);
    }
  });

  it("every refusal of a connect says what the owner can do, and only a fixable one is retried", async () => {
    const key = generatedKey();
    // A service clock far behind this one: the refusal is the clock's, retried, never the key's.
    const offClock = "Thu, 01 Jan 2026 00:00:00 GMT";
    const cases: ReadonlyArray<readonly [Reply, Relay.Connected]> = [
      [[403, undefined, { error: "invalid_proof" }], { _tag: "Refused", detail: Relay.KEY_MISMATCH_MESSAGE }],
      [[403, undefined, { error: "grant_required" }], { _tag: "Refused", detail: Relay.GRANT_REQUIRED_MESSAGE }],
      [[403, undefined, { error: "replayed_proof" }], { _tag: "Retry", afterMs: 1000 }],
      [[429, 60, { error: "rate_limited" }], { _tag: "Retry", afterMs: 60_000 }],
      [[503, 60, { error: "relay_unavailable" }], { _tag: "Retry", afterMs: 60_000 }],
      [[400, undefined, { error: "invalid_request" }], { _tag: "Retry", afterMs: 60_000, detail: Relay.refusedMessage(400, "invalid_request") }],
      [[410, undefined, { error: "relay_gone" }], { _tag: "Gone" }],
    ];
    const stub = await stubWorker(cases.map(([reply]) => reply));
    try {
      const worker = new Relay.Worker(stub.base);
      for (const [reply, expected] of cases) {
        assert.deepStrictEqual(await Effect.runPromise(worker.connect(key, LABEL, undefined)), expected, JSON.stringify(reply));
      }
      const clock = await stubWorker([[403, undefined, { error: "invalid_proof" }, { date: offClock }]]);
      try {
        const skewed = await Effect.runPromise(new Relay.Worker(clock.base).connect(key, LABEL, undefined));
        assert.strictEqual(skewed._tag, "Retry");
        assert.match(skewed._tag === "Retry" ? (skewed.detail ?? "") : "", /clock is off by about [0-9]+ minutes/);
      } finally {
        await clock.close();
      }
    } finally {
      await stub.close();
    }
  });

  it("worker_host_key_is_the_raw_point", () => {
    const key = generatedKey();
    const encoded = Relay.workerHostKey(key);
    assert.strictEqual(encoded.length, 87);
    const point = Buffer.from(encoded, "base64url");
    assert.strictEqual(point[0], 0x04);
    const spki = Buffer.from(key.publicKeySpki());
    assert.isTrue(spki.subarray(spki.length - point.length).equals(point));
  });
});

describe("the relay address (crates/wonderd/src/relay.rs)", () => {
  /**
   * Property: every spelling of the relay address a client can send (case, trailing dot, a port)
   * is recognised, and no other host is.
   */
  it("every_spelling_of_the_relay_address_is_refused_and_no_other", () => {
    const fuzz = new Fuzz(0x4e1a7n);
    const relay = "r-k7xq2.getcupola.app";
    for (let round = 0; round < 5_000; round += 1) {
      let host = [...relay].map((char) => (fuzz.below(2) === 0 ? char.toUpperCase() : char)).join("");
      if (fuzz.below(2) === 0) host += ".";
      if (fuzz.below(2) === 0) host += `:${fuzz.below(65_536)}`;
      assert.isTrue(Relay.refuses(relay, host, "/pair"), host);
      assert.isFalse(Relay.refuses(relay, host, "/api/v1/rpc/sealed"));
      // Anything else: a different label, or noise around the name.
      const other = `${fuzz.text(4)}${host}${fuzz.text(4)}`;
      if (Relay.authorityHost(other) !== relay) assert.isFalse(Relay.refuses(relay, other, "/pair"), other);
    }
  });

  /**
   * The relay address serves sealed RPC and nothing else: every route a phone could use in
   * plaintext (pairing, events, artifacts, plain RPC) is refused there, and served as before on
   * every other address.
   */
  it("relay_address_serves_only_sealed_rpc", () => {
    const relay = "r-k7xq2.getcupola.app";
    const paths = [
      "/pair",
      "/readyz",
      "/healthz",
      "/api/v1/mcp",
      "/api/v1/rpc",
      "/api/v1/rpc/sealed/",
      "/api/v1/rpc/sealedx",
      "/api/v1/pairing/code",
      "/api/v1/pairing/claim",
      "/api/v1/pairing/session",
      "/api/v1/host/proof",
      "/api/v1/host/status",
      "/api/v1/events",
      "/api/v1/artifacts/a1/download",
      "/",
    ];
    for (const host of [
      "r-k7xq2.getcupola.app",
      "R-K7XQ2.getcupola.app",
      "r-k7xq2.getcupola.app:443",
      "r-k7xq2.getcupola.app.",
      "R-K7XQ2.GETCUPOLA.APP.:443",
    ]) {
      assert.isFalse(Relay.refuses(relay, host, Relay.SEALED_PATH), host);
      for (const path of paths) assert.isTrue(Relay.refuses(relay, host, path), `${host}${path}`);
    }
    for (const host of ["wonder.example.ts.net", "127.0.0.1:3777", "[::1]:3777", "r-k7xq2.getcupola.app.evil.example"]) {
      for (const path of [...paths, Relay.SEALED_PATH]) assert.isFalse(Relay.refuses(relay, host, path), `${host}${path}`);
    }
    assert.isFalse(Relay.refuses(undefined, "r-k7xq2.getcupola.app", "/pair"));
    assert.isFalse(Relay.refuses(relay, undefined, "/pair"));
  });
});
