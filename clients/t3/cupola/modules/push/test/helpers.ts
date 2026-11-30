// @effect-diagnostics globalDate:off -- a phone signs with its own wall clock.
// @effect-diagnostics nodeBuiltinImport:off -- local stand-ins for the push service, and SHA-256 for a device's signature.
/**
 * What the Rust tests of push.rs share: the fixture host with an owner's phone, a queued push
 * (`queued_push`), local stand-ins for the push service, and a device's signature over an action.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { actionBodySha256 } from "@cupola/module-relay/signedAction";
import { makeTestHost, type TestHost } from "@cupola/module-rpc-core/testing";
import { Devices, Push } from "@cupola/store";
import { p256 } from "@noble/curves/p256";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { type Delivery, makeDelivery, PushPreviewUnavailable, PushSources } from "../src/delivery.ts";
import { layerFetch } from "../src/transport.ts";

export const CONVERSATION = "d19b0f7e-97bb-45d7-8206-324a62386dd9";

/** The chat tables and other groups' state the Rust fixture had, as a test sets them. */
export interface TestSources {
  readonly muted: Set<string>;
  /** `ALTER TABLE project_conversations RENAME …` in the Rust test: the chat cannot be read. */
  unavailable: boolean;
  readonly replies: Map<string, string>;
}

export const testSources = (): TestSources => ({ muted: new Set(), unavailable: false, replies: new Map() });

const sourcesService = (sources: TestSources): PushSources["Service"] => {
  const check = <A>(value: () => A) =>
    Effect.suspend(() =>
      sources.unavailable
        ? Effect.fail(new PushPreviewUnavailable({ reason: "no such table: project_conversations" }))
        : Effect.succeed(value()),
    );
  return PushSources.of({
    muted: Effect.fn("PushSources.muted")((conversationId: string) => check(() => sources.muted.has(conversationId))),
    title: Effect.fn("PushSources.title")((_conversationId: string) => check(() => Option.none<string>())),
    reply: Effect.fn("PushSources.reply")((sourceKey: string) =>
      check(() => Option.fromUndefinedOr(sources.replies.get(sourceKey))),
    ),
    takeoverPreview: Effect.fn("PushSources.takeoverPreview")((_sourceKey: string) => Effect.succeedNone),
    macDialogCount: Effect.succeed(0),
  });
};

export interface Fixture {
  readonly host: TestHost;
  readonly sources: TestSources;
  readonly delivery: Delivery;
  readonly store: Push.PushStore["Service"];
  readonly devices: Devices.DeviceStore["Service"];
  /** Rows of a raw query, as the Rust tests read them with `sqlx::query_as`. */
  readonly rows: <Row extends object>(query: string) => Promise<ReadonlyArray<Row>>;
  readonly execute: (query: string) => Promise<void>;
}

/** crates/wonderd/src/ingestion.rs tests::fixture, as far as push reads it: a host and the owner's phone. */
export async function fixture(): Promise<Fixture> {
  const host = await makeTestHost();
  const sources = testSources();
  const { store, devices, delivery } = await host.run(
    Effect.gen(function* () {
      const store = yield* Push.PushStore;
      const devices = yield* Devices.DeviceStore;
      yield* devices.upsertOwnerDevice("owner", "owner", "{}", "now");
      const delivery = yield* makeDelivery.pipe(
        Effect.provide(layerFetch),
        Effect.provideService(PushSources, sourcesService(sources)),
      );
      return { store, devices, delivery };
    }),
  );
  const rows = <Row extends object>(query: string) =>
    host.run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<Row>(query)));
  return {
    host,
    sources,
    delivery,
    store,
    devices,
    rows,
    execute: async (query) => {
      await rows(query);
    },
  };
}

/** crates/wonderd/src/push.rs tests::queued_push */
export async function queuedPush(endpoint: string): Promise<Fixture> {
  const made = await fixture();
  await made.host.run(
    Effect.gen(function* () {
      yield* made.store.registerPush("owner", "local", endpoint, "local-secret");
      made.sources.replies.set("external:codex:retry:completed", "Private reply");
      yield* made.store.enqueueExternalPush("codex:retry:completed", CONVERSATION, "completed", Option.some("Private reply"));
      yield* made.store.distributePush;
    }),
  );
  return made;
}

/** `state.store.next_push().await.unwrap().unwrap()` */
export async function claimNext(made: Fixture): Promise<Push.PushDelivery> {
  const next = await made.host.run(made.store.nextPush);
  if (Option.isNone(next)) throw new Error("no delivery is due");
  return next.value;
}

export const nextIsNone = async (made: Fixture): Promise<boolean> => Option.isNone(await made.host.run(made.store.nextPush));

export interface FakeService {
  readonly endpoint: string;
  readonly requests: () => number;
  /** What the stand-in found wrong with a request it was sent. */
  readonly problems: ReadonlyArray<string>;
  readonly close: () => Promise<void>;
}

const listen = (server: NodeNet.Server): Promise<string> =>
  new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(`http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`);
    });
  });

const closeServer = (server: NodeNet.Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => resolve());
    if (server instanceof NodeHttp.Server) server.closeAllConnections();
  });

/** crates/wonderd/src/push.rs tests::fake_send_service: `/send` answers `status` and checks what it was sent. */
export async function fakeSendService(status: number): Promise<FakeService> {
  let requests = 0;
  const problems: string[] = [];
  const server = NodeHttp.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const body = JSON.parse(text) as Record<string, unknown>;
      if (request.method !== "POST" || !/^\/v1\/registrations\/[^/]+\/send$/.test(request.url ?? "")) {
        problems.push(`unexpected request ${request.method} ${request.url}`);
      }
      if (request.headers["authorization"] !== "Bearer local-secret") problems.push("authorization");
      if (Object.keys(body).length !== 3) problems.push(`body has ${Object.keys(body).length} fields`);
      if (text.includes("Private reply")) problems.push("the reply left the computer unsealed");
      if (typeof body["eventId"] !== "string" || typeof body["routeId"] !== "string") problems.push("ids");
      if (body["kind"] !== "completed") problems.push("kind");
      requests += 1;
      response.statusCode = status;
      response.end();
    });
  });
  const endpoint = await listen(server);
  return { endpoint, requests: () => requests, problems, close: () => closeServer(server) };
}

/** A push service that reads each `/send` request in full and then closes without answering. */
export async function disconnectingService(): Promise<FakeService> {
  let requests = 0;
  const problems: string[] = [];
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let received = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      const head = received.indexOf("\r\n\r\n");
      if (head < 0) return;
      const lines = received.subarray(0, head).toString("latin1").split("\r\n");
      if (!(lines[0] ?? "").startsWith("POST /v1/registrations/local/send ")) problems.push(lines[0] ?? "");
      const length = Number(
        lines.find((line) => line.toLowerCase().startsWith("content-length:"))?.slice("content-length:".length).trim() ?? "0",
      );
      if (received.length - head - 4 < length) return;
      requests += 1;
      // Close after receiving the request, without an HTTP response.
      socket.destroy();
    });
  });
  const endpoint = await listen(server);
  return {
    endpoint,
    requests: () => requests,
    problems,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await closeServer(server);
    },
  };
}

/** crates/wonderd/src/push.rs tests::fake_status_service: `/status` answers what the test set. */
export async function fakeStatusService(reply: { status: number; body: unknown }, bearer: string): Promise<FakeService> {
  let requests = 0;
  const problems: string[] = [];
  const server = NodeHttp.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      if (!/^\/v1\/registrations\/[^/]+\/status$/.test(request.url ?? "")) problems.push(`unexpected ${request.url}`);
      if (request.headers["authorization"] !== `Bearer ${bearer}`) problems.push("authorization");
      requests += 1;
      response.statusCode = reply.status;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(reply.body));
    });
  });
  const endpoint = await listen(server);
  return { endpoint, requests: () => requests, problems, close: () => closeServer(server) };
}

/** The signed-action fields a device adds to a request: its signature over the action's transcript. */
export function signAction(
  signer: { readonly scalar: Uint8Array; readonly deviceId: string; readonly sessionBinding: string },
  hostInstallationId: string,
  action: string,
  target: string,
  body: ReadonlyArray<string>,
  options: { readonly actionNonce?: string; readonly issuedAtMs?: number } = {},
): { readonly actionNonce: string; readonly issuedAtMs: number; readonly signature: string } {
  const actionNonce = options.actionNonce ?? NodeCrypto.randomUUID();
  const issuedAtMs = options.issuedAtMs ?? Date.now();
  // crates/wonder-api/src/pairing.rs ActionTranscript::to_bytes, written out as the device writes it.
  const transcript = [
    "wonder-action-v1",
    action,
    target,
    actionBodySha256(body),
    actionNonce,
    signer.sessionBinding,
    signer.deviceId,
    hostInstallationId,
    String(issuedAtMs),
    "active",
  ].join("\n");
  const signature = p256
    .sign(NodeCrypto.createHash("sha256").update(transcript, "utf8").digest(), signer.scalar, { lowS: false })
    .toCompactRawBytes();
  return { actionNonce, issuedAtMs, signature: Buffer.from(signature).toString("base64url") };
}
