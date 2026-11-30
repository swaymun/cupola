import * as Net from "node:net";
import * as Zlib from "node:zlib";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { bodyValue, Observations, recordedRequestHeaders } from "../src/observations.ts";
import { decodeFrames, encodeFrame, ObservedWebSocket, parseHead, watchUpgrades } from "../src/socket.ts";

const frame = (value: unknown) => JSON.stringify(value);

describe("observations as raw records", () => {
  it("writes a call, its answer and a pushed notification as the host's recorder does", () => {
    const observations = new Observations();
    const connection = {};
    observations.opened(connection, "rpc", "owner");
    observations.sent(connection, frame({ jsonrpc: "2.0", id: 1, method: "host.name" }));
    observations.received(connection, frame({ jsonrpc: "2.0", method: "event", params: { sequence: 4 } }));
    observations.received(connection, frame({ jsonrpc: "2.0", id: 1, result: { name: "Host" } }));
    observations.sent(connection, "not json");
    observations.sent(connection, frame({ jsonrpc: "2.0", method: "host.name" }));
    observations.received(connection, frame({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
    observations.closed(connection, true);
    expect(observations.lines().map((text) => JSON.parse(text))).toEqual([
      { seq: 1, kind: "connection.open", connection: 1, transport: "rpc", authority: "owner" },
      { seq: 2, kind: "rpc.call", connection: 1, id: 1, method: "host.name", params: null },
      { seq: 3, kind: "rpc.notify", connection: 1, method: "event", params: { sequence: 4 } },
      { seq: 4, kind: "rpc.result", connection: 1, id: 1, method: "host.name", result: { name: "Host" } },
      { seq: 5, kind: "rpc.invalid", connection: 1, text: "not json" },
      { seq: 6, kind: "rpc.invalid", connection: 1, frame: { jsonrpc: "2.0", method: "host.name" } },
      { seq: 7, kind: "rpc.error", connection: 1, id: null, method: null, error: { code: -32700, message: "Parse error" } },
      { seq: 8, kind: "connection.close", connection: 1 },
    ]);
  });

  it("writes keys sorted at every depth, which decides how the normalizer numbers placeholders", () => {
    const observations = new Observations();
    const connection = {};
    observations.opened(connection, "rpc", "owner");
    observations.sent(connection, frame({ jsonrpc: "2.0", id: 1, method: "pairing.offer" }));
    observations.received(connection, frame({ id: 1, result: { url: "u", humanCode: "h", nested: { b: 1, a: 2 } } }));
    expect(observations.lines()[2]).toBe(
      '{"connection":1,"id":1,"kind":"rpc.result","method":"pairing.offer","result":{"humanCode":"h","nested":{"a":2,"b":1},"url":"u"},"seq":3}',
    );
  });

  it("decodes the route answer an http.request carries, inflating a compressed body", () => {
    const observations = new Observations();
    const connection = {};
    observations.opened(connection, "rpc-sealed", "device");
    const body = Buffer.from(JSON.stringify({ name: "Host" }));
    observations.sent(connection, frame({ id: 1, method: "http.request", params: { method: "GET", path: "/api/v1/host/name" } }));
    observations.received(connection, frame({ id: 1, result: { status: 200, contentType: "application/json", body: body.toString("base64") } }));
    observations.sent(connection, frame({ id: 2, method: "http.request", params: { method: "GET", path: "/x", responseCompression: "deflate-raw" } }));
    observations.received(
      connection,
      frame({ id: 2, result: { status: 200, bodyEncoding: "deflate-raw", body: Zlib.deflateRawSync(body).toString("base64") } }),
    );
    const answers = observations.records.filter((record) => record.kind === "rpc.result").map((record) => record.http);
    expect(answers[0]).toEqual({
      method: "GET",
      path: "/api/v1/host/name",
      status: 200,
      contentType: "application/json",
      errorCode: null,
      bodyEncoding: null,
      body: { json: { name: "Host" } },
    });
    expect(answers[1]).toMatchObject({ bodyEncoding: "deflate-raw", body: { json: { name: "Host" } } });
  });

  it("forgets a sealed connection whose session the host refused", () => {
    const observations = new Observations();
    const refused = {};
    observations.opened(refused, "rpc-sealed", "device");
    observations.received(refused, frame({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "session" } }));
    observations.sent(refused, frame({ id: 1, method: "auth.challenge" }));
    observations.closed(refused, false);
    expect(observations.records).toEqual([]);
    // One the client closes itself, or one the host answered, did open.
    const quiet = {};
    observations.opened(quiet, "rpc-sealed", "device");
    observations.closed(quiet, true);
    expect(observations.records.map((record) => record.kind)).toEqual(["connection.open", "connection.close"]);
  });

  it("keeps the replay's own barrier calls and the helper's answers to the stop sequence out", () => {
    const observations = new Observations();
    const connection = {};
    observations.opened(connection, "rpc", "owner");
    observations.silently(() => observations.sent(connection, frame({ id: "barrier-1", method: "host.name" })));
    observations.received(connection, frame({ id: "barrier-1", result: { name: "Host" } }));
    observations.helper("helper", frame({ id: 98, method: "control.releaseAll" }));
    observations.helper("host", frame({ id: 98, result: {} }));
    observations.helper("host", frame({ event: "signal.offer" }));
    expect(observations.records.map((record) => [record.kind, record.to ?? null])).toEqual([
      ["connection.open", null],
      ["helper", "helper"],
      ["helper", "host"],
    ]);
  });

  it("records bodies and request headers by the recorder's rules", () => {
    expect(bodyValue(new Uint8Array())).toBeNull();
    expect(bodyValue(Buffer.from('{"a":1}'))).toEqual({ json: { a: 1 } });
    expect(bodyValue(Buffer.from("Cupola session required"))).toEqual({ text: "Cupola session required" });
    expect(bodyValue(new Uint8Array([0xff, 0xfe]))).toEqual({ bytes: 2, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(
      recordedRequestHeaders({ Cookie: "s=1", "X-Wonder-CSRF": "t", Origin: "https://o", "user-agent": "bun", "mcp-session-id": "m" }),
    ).toEqual({ cookie: "<present>", "x-wonder-csrf": "<present>", origin: "https://o", "mcp-session-id": "m" });
  });
});

describe("the observed WebSocket", () => {
  let server: Net.Server | undefined;
  afterEach(() => {
    watchUpgrades(undefined);
    server?.close();
  });

  it("frames what it sends and reads frames split or joined on the wire", () => {
    const text = encodeFrame(0x1, Buffer.from("hello"));
    const long = encodeFrame(0x2, Buffer.alloc(70_000, 7));
    const joined = Buffer.concat([text, long]);
    expect(decodeFrames(joined.subarray(0, 9))).toMatchObject({ frames: [] });
    const { frames, rest } = decodeFrames(joined);
    expect(rest.length).toBe(0);
    expect(frames.map((entry) => [entry.opcode, entry.payload.length])).toEqual([[1, 5], [2, 70_000]]);
    expect(frames[0]!.payload.toString()).toBe("hello");
    expect(parseHead("HTTP/1.1 101 Switching Protocols\r\nCache-Control: no-store\r\nVary: a\r\nVary: b")).toEqual({
      status: 101,
      headers: { "cache-control": "no-store", vary: ["a", "b"] },
    });
  });

  it("reports the upgrade answer's status and headers, which a standard WebSocket hides", async () => {
    const seen: Array<{ status: number; path: string; headers: unknown; request: unknown }> = [];
    watchUpgrades({
      httpStarted: () => 0,
      http: (exchange) =>
        seen.push({ status: exchange.status, path: exchange.path, headers: exchange.responseHeaders, request: exchange.requestHeaders }),
    });
    server = Net.createServer((socket) => {
      socket.once("data", () => {
        socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\ncache-control: no-store\r\n\r\n");
        // An unmasked text frame from the host, then its close.
        socket.write(Buffer.from([0x81, 0x02, 0x68, 0x69, 0x88, 0x00]));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as Net.AddressInfo;
    const socket = new ObservedWebSocket(`ws://127.0.0.1:${port}/api/v1/rpc?x=1`, { headers: { origin: "chrome-extension://abc" } });
    const messages: unknown[] = [];
    socket.onmessage = (event) => messages.push(event.data);
    await new Promise<void>((resolve) => (socket.onclose = () => resolve()));
    expect(messages).toEqual(["hi"]);
    expect(seen).toEqual([
      {
        status: 101,
        path: "/api/v1/rpc?x=1",
        headers: { upgrade: "websocket", "cache-control": "no-store" },
        request: { host: `127.0.0.1:${port}`, upgrade: "websocket", origin: "chrome-extension://abc" },
      },
    ]);
  });
});
