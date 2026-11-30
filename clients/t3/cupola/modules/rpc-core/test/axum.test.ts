// @effect-diagnostics nodeBuiltinImport:off -- reads the recorded requests and answers beside this file.
/**
 * Not a Rust test: a differential check. test/axum.answers.json is what the Rust host answered to
 * each raw request of test/axum.requests.json (recorded 2026-11-17); the port must answer the same
 * status, contract headers and body, key order included. Ten answers were re-made from this host
 * when typed reading moved to Effect Schema (README.md, "Typed reading is Effect Schema"): the
 * words of a wrong-shape refusal, and `[null]` as a body for a struct. It covers what the
 * oracle scenarios do not: unknown paths and methods, `allow`, HEAD, axum's own extractor
 * refusals (JSON, query, path, WebSocket handshake headers), body limits, and the origin and
 * credential rules of the middleware for every kind of route.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import * as Devices from "../../devices/src/index.ts";
import * as Events from "../../events/src/index.ts";
import * as HostStatus from "../../host-status/src/index.ts";
import * as Pairing from "../../pairing/src/index.ts";
import * as Voice from "../../voice/src/index.ts";
import * as RpcCore from "../src/index.ts";
import { makeTestHost } from "../src/testing.ts";
import { exchange, requestText, shape, type WireCase, type WireShape } from "./wire.ts";

const read = <T>(name: string): T =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(import.meta.dirname, name), "utf8")) as T;

describe("the Rust host's answers to raw requests (recorded)", () => {
  it("every recorded request gets the Rust host's status, headers and body", async () => {
    const requests = read<ReadonlyArray<WireCase>>("axum.requests.json");
    const answers = read<ReadonlyArray<WireShape>>("axum.answers.json");
    assert.strictEqual(requests.length, answers.length);
    assert.isAtLeast(requests.length, 100);
    // The recorder's host: tests/oracle/tools/host.ts, with `/bin/false` as its Codex.
    const host = await makeTestHost({
      modules: [RpcCore.layer, Pairing.layer, HostStatus.layer, Devices.layer, Events.layer, Voice.layerVoiceMode],
      config: {
        loopbackCapability: "cap",
        publicOrigin: "https://oracle-host.invalid",
        systemHostName: "Oracle Host",
        codexBin: "/bin/false",
      },
    });
    try {
      const { port } = await host.listen();
      const different: string[] = [];
      for (const [index, request] of requests.entries()) {
        const got = shape(await exchange(port, requestText(request, port)));
        const want = answers[index]!;
        if (JSON.stringify(got) !== JSON.stringify(want)) {
          different.push(
            `${request.method} ${request.path} ${JSON.stringify(request.headers ?? {})}\n  rust ${JSON.stringify(want)}\n  port ${JSON.stringify(got)}`,
          );
        }
      }
      assert.deepStrictEqual(different, []);
    } finally {
      await host.close();
    }
  });
});
