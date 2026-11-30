// @effect-diagnostics nodeBuiltinImport:off -- the host's own HTTP request to T3 on loopback, and the audio's SHA-256.
/**
 * T3's voice input for a paired device, through `http.request` (docs/protocol/RPC.md, "HTTP
 * through `http.request`"). T3's web app dictates into its composer over T3's HTTP voice routes
 * (`/api/voice/…`: status, models, transcribe); a Cupola tab has no server to ask, so the
 * extension's worker asks the paired computer, and the computer asks T3 on loopback.
 * `/api/v1/t3/voice/<rest>` is T3's `/api/voice/<rest>`, query unchanged.
 *
 * - Access is T3's: the host calls T3 with a T3 session it holds for the device (subject
 *   `cupola-device:<id>`, T3's standard client scopes, the same subject the t3-socket module's
 *   sessions have, so revoking the device ends this one too), and T3 checks its own scopes.
 *   The device never holds a T3 credential; nothing of the device's request but the path, the
 *   query, the content type and the body reaches T3.
 * - Only a sealed call from a paired device reaches it; plain HTTP keeps its 404.
 * - A recording (`transcribe`, `cloud/<provider>/transcribe`) is larger than one sealed request,
 *   so the device sends it in chunks (`AudioChunk`) that the host stages per device and recording
 *   and posts to T3 whole, after checking its SHA-256, when the last one arrives. Staged audio is
 *   held in memory only and dropped after the post or after `IDLE_LIMIT_MS` without a chunk.
 * - Audio is transcribed where T3 transcribes it: on this computer with the model chosen in
 *   Voice settings, or by the cloud provider the owner set up in T3 with their own key.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import { Http, Router } from "@cupola/module-rpc-core";
import { AuthStandardClientScopes } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ServerSecretStore from "t3/src/auth/ServerSecretStore.ts";
import * as SessionStore from "t3/src/auth/SessionStore.ts";
import * as ServerConfig from "t3/src/config.ts";
import * as ServerEnvironment from "t3/src/environment/ServerEnvironment.ts";
import * as SqlitePersistence from "t3/src/persistence/Sqlite.ts";

/** The device's paths, and T3's they stand for. */
export const HOST_PREFIX = "/api/v1/t3/voice/";
export const T3_PREFIX = "/api/voice/";

/** One chunk of a recording: what fits in one sealed request with room for its JSON. */
export const MAX_CHUNK_BYTES = 96 * 1024;
/** One recording: T3's own limit (five minutes of 16 kHz float samples) with its options. */
export const MAX_RECORDING_BYTES = 16_000 * 4 * 5 * 60 + 128_000 + 4;
/** Staged audio is dropped this long after its last chunk. */
export const IDLE_LIMIT_MS = 60_000;
/** Recordings one device may have staged at once. */
export const MAX_STAGED_PER_DEVICE = 2;
/** How long T3 has to answer: a model download is the longest, a transcription next. */
export const DOWNLOAD_LIMIT_MS = 15 * 60_000;
export const TRANSCRIBE_LIMIT_MS = 3 * 60_000;
export const CALL_LIMIT_MS = 30_000;
/** The largest answer the host passes on (a model list with benchmarks is the largest). */
export const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

export const errorCodes = {
  /** The chunk's `offset` is not what the host holds; resume from `staged`. */
  offset: "voice_upload_offset",
  /** The whole recording's SHA-256 is not the one the device named. */
  integrity: "voice_upload_integrity",
  tooLarge: "voice_upload_too_large",
  busy: "voice_upload_busy",
  unavailable: "t3_unavailable",
} as const;

/** One chunk of a recording, the body of a `transcribe` call. */
export const AudioChunk = Schema.Struct({
  offset: Schema.Number,
  totalBytes: Schema.Number,
  sha256: Schema.String,
  contentType: Schema.String,
  /** The chunk's bytes in base64; empty asks only how much the host holds. */
  chunk: Schema.String,
});
export type AudioChunk = typeof AudioChunk.Type;
const decodeChunk = Schema.decodeUnknownResult(Schema.fromJsonString(AudioChunk));

/** What the host needs of T3: where its HTTP listens and a bearer token for a device. */
export class T3Voice extends Context.Service<
  T3Voice,
  {
    readonly origin: string;
    /** A valid T3 bearer token for the device; `fresh` issues a new one. */
    readonly tokenFor: (deviceId: string, fresh: boolean) => Effect.Effect<string, T3SessionUnavailable>;
  }
>()("@cupola/module-voice/t3Voice") {}

/** T3 issued no session for the device. */
export class T3SessionUnavailable extends Schema.TaggedError<T3SessionUnavailable>()("T3SessionUnavailable", {
  reason: Schema.String,
}) {}

type Fetched =
  | { readonly _tag: "Answered"; readonly status: number; readonly contentType: string | undefined; readonly body: Uint8Array }
  | { readonly _tag: "TooLarge" }
  | { readonly _tag: "Unavailable"; readonly reason: string };

/** One request to T3 on loopback, read to its end or to `MAX_ANSWER_BYTES`, within `limitMs`. */
export const callT3 = (input: {
  readonly origin: string;
  readonly method: string;
  readonly pathAndQuery: string;
  readonly token: string;
  readonly contentType?: string | undefined;
  readonly body?: Uint8Array | undefined;
  readonly limitMs: number;
}): Effect.Effect<Fetched> =>
  Effect.callback<Fetched>((resume) => {
    let settled = false;
    const settle = (fetched: Fetched): void => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(fetched));
    };
    const headers: Record<string, string> = { authorization: `Bearer ${input.token}`, "accept-encoding": "identity" };
    if (input.body !== undefined) {
      headers["content-type"] = input.contentType ?? "application/octet-stream";
      headers["content-length"] = String(input.body.length);
    }
    const sent = NodeHttp.request(new URL(input.pathAndQuery, input.origin), { method: input.method, agent: false, headers }, (response) => {
      const chunks: Array<Buffer> = [];
      let length = 0;
      response.on("data", (chunk: Buffer) => {
        length += chunk.length;
        if (length > MAX_ANSWER_BYTES) {
          settle({ _tag: "TooLarge" });
          sent.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () =>
        settle({
          _tag: "Answered",
          status: response.statusCode ?? 0,
          contentType: response.headers["content-type"],
          body: new Uint8Array(Buffer.concat(chunks)),
        }),
      );
      response.on("error", (error) => settle({ _tag: "Unavailable", reason: error.message }));
    });
    sent.on("error", (error) => settle({ _tag: "Unavailable", reason: error.message }));
    sent.end(input.body === undefined ? undefined : Buffer.from(input.body));
    return Effect.sync(() => {
      settled = true;
      sent.destroy();
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(input.limitMs),
      orElse: () => Effect.succeed<Fetched>({ _tag: "Unavailable", reason: `no answer within ${input.limitMs} ms` }),
    }),
  );

const refusal = (status: number, code: string, detail: string, extra: Record<string, number> = {}): Http.HostResponse =>
  Http.setHeader(Http.json(status, { detail, ...extra }), "x-wonder-error", code);

interface Staged {
  readonly deviceId: string;
  readonly totalBytes: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly chunks: Array<Uint8Array>;
  length: number;
  touchedAt: number;
}

/** How long T3 may take for one route. */
const limitFor = (rest: string): number =>
  rest === "models/download" ? DOWNLOAD_LIMIT_MS : rest.endsWith("transcribe") || rest === "post-process" ? TRANSCRIBE_LIMIT_MS : CALL_LIMIT_MS;

export const makeRoutes = Effect.gen(function* () {
  const t3 = yield* T3Voice;
  const staged = new Map<string, Staged>();

  /** T3's answer for the device, issuing the device a new T3 session once if T3 no longer knows it. */
  const forward = Effect.fnUntraced(function* (
    deviceId: string,
    method: string,
    rest: string,
    query: string | undefined,
    contentType: string | undefined,
    body: Uint8Array | undefined,
  ) {
    const pathAndQuery = `${T3_PREFIX}${rest}${query === undefined ? "" : `?${query}`}`;
    let fetched: Fetched = { _tag: "Unavailable", reason: "no T3 session" };
    for (const fresh of [false, true]) {
      const token = yield* Effect.result(t3.tokenFor(deviceId, fresh));
      if (Result.isFailure(token)) {
        fetched = { _tag: "Unavailable", reason: token.failure.reason };
        break;
      }
      fetched = yield* callT3({ origin: t3.origin, method, pathAndQuery, token: token.success, contentType, body, limitMs: limitFor(rest) });
      if (fetched._tag !== "Answered" || fetched.status !== 401) break;
    }
    switch (fetched._tag) {
      case "TooLarge":
        return refusal(502, errorCodes.unavailable, "The computer's answer was too large to send.");
      case "Unavailable":
        yield* Effect.logWarning("T3 did not answer a voice request.", { route: `${method} ${T3_PREFIX}${rest}`, reason: fetched.reason });
        return refusal(503, errorCodes.unavailable, "The computer's chat service didn't answer. Try again.");
    }
    return {
      status: fetched.status,
      headers: fetched.contentType === undefined ? [] : [["content-type", fetched.contentType]],
      body: fetched.body,
    } satisfies Http.HostResponse;
  });

  /** The paired device a sealed call came from, or the answer that refuses it. */
  const deviceOf = (context: Router.RouteContext): string | Http.HostResponse =>
    context.request.sealedCall !== true || context.authority.device === undefined
      ? Http.status(404)
      : context.authority.device.deviceId;

  const restOf = (context: Router.RouteContext): string => context.request.path.slice(HOST_PREFIX.length);

  /** Any voice route but a recording: the body (JSON) and query go to T3 as they came. */
  const plain: Router.Handler = Effect.fnUntraced(function* (context) {
    const device = deviceOf(context);
    if (typeof device !== "string") return device;
    const hasBody = context.request.method !== "GET" && context.request.body.length > 0;
    return yield* forward(
      device,
      context.request.method,
      restOf(context),
      context.request.query,
      hasBody ? (context.request.headers["content-type"] ?? "application/json") : undefined,
      hasBody ? context.request.body : undefined,
    );
  });

  const dropIdle = (now: number): void => {
    for (const [key, entry] of staged) if (now - entry.touchedAt >= IDLE_LIMIT_MS) staged.delete(key);
  };

  /** A recording, one chunk per call; the last one posts it to T3 and answers T3's answer. */
  const recording: Router.Handler = Effect.fnUntraced(function* (context) {
    const device = deviceOf(context);
    if (typeof device !== "string") return device;
    const decoded = decodeChunk(new TextDecoder().decode(context.request.body));
    if (Result.isFailure(decoded)) return Http.setHeader(Http.status(400), "x-cupola-invalid-params", "a recording's chunk is { offset, totalBytes, sha256, contentType, chunk }");
    const chunk = decoded.success;
    const bytes = new Uint8Array(Buffer.from(chunk.chunk, "base64"));
    if (
      !Number.isSafeInteger(chunk.totalBytes) ||
      chunk.totalBytes <= 0 ||
      chunk.totalBytes > MAX_RECORDING_BYTES ||
      bytes.length > MAX_CHUNK_BYTES ||
      !/^[0-9a-f]{64}$/.test(chunk.sha256)
    ) {
      return refusal(413, errorCodes.tooLarge, "This recording is longer than the computer takes.");
    }
    const now = yield* Clock.currentTimeMillis;
    dropIdle(now);
    const rest = restOf(context);
    const key = `${device}\n${rest}\n${context.request.query ?? ""}\n${chunk.sha256}`;
    let entry = staged.get(key);
    if (entry === undefined) {
      if ([...staged.values()].filter((other) => other.deviceId === device).length >= MAX_STAGED_PER_DEVICE) {
        return refusal(429, errorCodes.busy, "Another recording is still being sent. Try again in a moment.");
      }
      entry = { deviceId: device, totalBytes: chunk.totalBytes, sha256: chunk.sha256, contentType: chunk.contentType, chunks: [], length: 0, touchedAt: now };
      staged.set(key, entry);
    }
    if (chunk.offset !== entry.length || entry.length + bytes.length > entry.totalBytes) {
      return refusal(409, errorCodes.offset, "Send the recording from where the computer is.", { staged: entry.length });
    }
    if (bytes.length > 0) {
      entry.chunks.push(bytes);
      entry.length += bytes.length;
    }
    entry.touchedAt = now;
    if (entry.length < entry.totalBytes) return Http.json(202, { staged: entry.length });
    staged.delete(key);
    const whole = new Uint8Array(Buffer.concat(entry.chunks));
    if (NodeCrypto.createHash("sha256").update(whole).digest("hex") !== entry.sha256) {
      return refusal(422, errorCodes.integrity, "The recording changed while it was sent. Record it again.");
    }
    return yield* forward(device, "POST", rest, context.request.query, entry.contentType, whole);
  });

  return { plain, recording };
});

/** T3's voice routes under `HOST_PREFIX`, as T3's `EnvironmentHttpApi` voice group names them. */
export const routes = (h: { readonly plain: Router.Handler; readonly recording: Router.Handler }): ReadonlyArray<Router.Route> => [
  { method: "GET", path: `${HOST_PREFIX}status`, handler: h.plain },
  { method: "GET", path: `${HOST_PREFIX}models`, handler: h.plain },
  { method: "POST", path: `${HOST_PREFIX}models/{action}`, handler: h.plain },
  { method: "POST", path: `${HOST_PREFIX}acceleration`, handler: h.plain },
  { method: "POST", path: `${HOST_PREFIX}model-unload-timeout`, handler: h.plain },
  { method: "POST", path: `${HOST_PREFIX}post-process`, handler: h.plain },
  { method: "POST", path: `${HOST_PREFIX}transcribe`, handler: h.recording },
  { method: "GET", path: `${HOST_PREFIX}cloud/keys`, handler: h.plain },
  { method: "GET", path: `${HOST_PREFIX}cloud/openrouter/models`, handler: h.plain },
  { method: "POST", path: `${HOST_PREFIX}cloud/{provider}/key`, handler: h.plain },
  { method: "POST", path: `${HOST_PREFIX}cloud/{provider}/transcribe`, handler: h.recording },
];

/** The routes over a given T3 (tests pass a scripted one). */
export const layerOver = <E, R>(t3: Layer.Layer<T3Voice, E, R>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* Router.HostRouter;
      const handlers = yield* makeRoutes;
      for (const route of routes(handlers)) yield* router.add(route);
    }),
  ).pipe(Layer.provide(t3));

/** The subject of a paired device's T3 session (t3-socket `dialer.ts` `sessionSubject`). */
export const sessionSubject = (deviceId: string): string => `cupola-device:${deviceId}`;

/** T3 in this process: its loopback HTTP, and sessions from T3's own `SessionStore`. */
export const layerT3 = Layer.effect(
  T3Voice,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const sessions = yield* SessionStore.SessionStore;
    const held = new Map<string, string>();
    const issuing = yield* Semaphore.make(1);
    const tokenFor = (deviceId: string, fresh: boolean) =>
      Semaphore.withPermit(issuing)(
        Effect.gen(function* () {
          const known = held.get(deviceId);
          if (!fresh && known !== undefined && Result.isSuccess(yield* Effect.result(sessions.verify(known)))) return known;
          const issued = yield* sessions
            .issue({
              method: "bearer-access-token",
              subject: sessionSubject(deviceId),
              scopes: AuthStandardClientScopes,
              client: { label: "Cupola voice input", deviceType: "desktop" },
            })
            .pipe(Effect.mapError(() => new T3SessionUnavailable({ reason: "no T3 session could be issued for the device" })));
          held.set(deviceId, issued.token);
          return issued.token;
        }),
      );
    return T3Voice.of({ origin: `http://127.0.0.1:${config.port}`, tokenFor });
  }),
).pipe(
  Layer.provide(SessionStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(SqlitePersistence.layerConfig),
);

/** The t3-socket module's switch: T3 inside the sealed channel (`CUPOLA_T3_SOCKET=0` turns it off). */
export const enabledIn = (env: Record<string, string | undefined>): boolean => env["CUPOLA_T3_SOCKET"] !== "0";

export const layer = Layer.unwrap(Effect.sync(() => (enabledIn(process.env) ? layerOver(layerT3) : Layer.empty)));
