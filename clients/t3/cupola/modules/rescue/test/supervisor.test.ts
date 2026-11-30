// @effect-diagnostics nodeBuiltinImport:off -- loopback sockets stand in for the daemon, as in the Rust tests.
/**
 * crates/wonderd/src/headless/rescue.rs `mod tests`: the watchdog tests, under their Rust names.
 * The others run the whole `cupola start` supervisor process, which is not part of this port
 * (README "Rust tests").
 */
import * as NodeNet from "node:net";

import { assert, describe, it } from "@effect/vitest";

import { probe, Watchdog, type WatchdogEvent, type WatchdogPolicy } from "../src/supervisor.ts";

/** A port nothing listens on: bound, read, and closed again. */
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });

/**
 * One poll at the fixture's clock `at`, then waits for the probe it started (a closed port refuses
 * at once) and returns what that said.
 */
async function round(watchdog: Watchdog, at: number): Promise<WatchdogEvent | undefined> {
  for (;;) {
    const event = watchdog.poll(at);
    if (event !== undefined) return event;
    const inFlight = watchdog.probeInFlight;
    if (inFlight === undefined) return undefined;
    await inFlight;
  }
}

describe("crates/wonderd/src/headless/rescue.rs", () => {
  it("rescue_watchdog_waits_out_startup_before_counting_failures", { timeout: 30_000 }, async () => {
    const closed = await freePort();
    const config = { listenAddr: `127.0.0.1:${closed}` };
    const policy: WatchdogPolicy = { intervalMs: 10_000, timeoutMs: 10_000, failures: 2, startupGraceMs: 40_000 };
    const watchdog = new Watchdog(policy, config, 0);
    // The fixture's clock, not the wall clock, decides what has elapsed.
    const start = 1_000_000;
    watchdog.restarted(start);
    const at = (seconds: number): number => start + seconds * 1000;
    for (const seconds of [1, 11, 21, 31]) assert.isUndefined(await round(watchdog, at(seconds)));
    assert.isFalse(watchdog.failing(), "counted a failure during startup grace");
    assert.isUndefined(await round(watchdog, at(41)));
    assert.isTrue(watchdog.failing());
    assert.strictEqual(await round(watchdog, at(51)), "wedged");
  });

  it("rescue_watchdog_ignores_a_ready_route_that_says_503", { timeout: 30_000 }, async () => {
    // Only an answer counts; the daemon's recovery 503s are not a wedge, and neither is its
    // readiness: the probe asks for liveness.
    const statuses = ["200 OK", "204 No Content", "503 Service Unavailable"];
    const requests: Array<string> = [];
    const server = NodeNet.createServer((socket) => {
      socket.once("data", (chunk: Buffer) => {
        requests.push(chunk.toString("latin1"));
        socket.end(`HTTP/1.1 ${statuses.shift() ?? "500 Internal Server Error"}\r\ncontent-length: 0\r\n\r\n`);
      });
    });
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        resolve(typeof address === "object" && address !== null ? address.port : 0);
      });
    });
    try {
      const address = { host: "127.0.0.1", port };
      assert.isTrue(await probe(address, 10_000));
      assert.isTrue(await probe(address, 10_000));
      assert.isFalse(await probe(address, 10_000));
      assert.strictEqual(requests.length, 3);
      for (const request of requests) assert.isTrue(request.startsWith("GET /healthz "), request);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
