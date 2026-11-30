// @effect-diagnostics nodeBuiltinImport:off -- the host's own HTTP request to T3 on loopback.
/**
 * T3's attachment uploads through `http.request` (docs/protocol/RPC.md, "HTTP through
 * `http.request`", Uploads). T3 takes an upload as one POST to the signed URL from
 * `attachments.createUploadUrl`; a sealed request carries at most 128 KiB of it, so the host
 * stages the chunks and posts the whole file to T3 when the last one arrives.
 * `POST /api/v1/t3/attachments/upload/<token>` is T3's `POST /api/attachments/upload/<token>`.
 *
 * - Access is T3's: the signed token is the credential (T3 checks its signature, expiry, size and
 *   the attachment it names). The host sends T3 the path, the query, `Content-Type` and the bytes,
 *   and nothing of the device's.
 * - Only a sealed call reaches it; plain HTTP keeps its 404.
 * - Before T3 sees a byte the host checks the file is whole (`sha256`), at most 50 MiB, and, for a
 *   type with a known format (a picture, sound, movie, PDF, archive), that the body is that format
 *   (`mime.ts`), so a script named a picture is refused here.
 * - Staged bytes are per device and upload path, held in memory, and dropped after the post, after
 *   10 minutes without a chunk (T3's upload link lifetime) and when the device is revoked.
 * - The last chunk's answer (T3's, or the host's refusal of the whole file) is kept for
 *   `FINISHED_TTL_MS`: a device whose answer was lost sends that chunk again, or asks with an empty
 *   one at the end, and gets the same answer instead of starting the file over.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import { Http, Router, State, UploadHeaders } from "@cupola/module-rpc-core";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";

import { T3Origin } from "./assets.ts";
import * as Mime from "./mime.ts";

/** The device's path, and the T3 path it stands for. */
export const ROUTE = "/api/v1/t3/attachments/upload/{token}";
export const T3_PREFIX = "/api/attachments/upload/";

/** One chunk: the sealed channel's chunk limit. */
export const MAX_CHUNK_BYTES = 128 * 1024;
/** One file: T3's file limit (T3 checks its 10 MiB picture limit itself). */
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
/** Staged bytes are dropped this long after their last chunk: T3's upload link lifetime. */
export const IDLE_LIMIT_MS = 10 * 60_000;
/** Uploads one device may have staged at once (T3's web app sends three at a time). */
export const MAX_STAGED_PER_DEVICE = 4;
/** A staged upload with no chunk for this long gives its place to a new one when the device is at its limit. */
export const ABANDONED_AFTER_MS = 30_000;
/** How long T3 has to take the whole file. */
export const POST_LIMIT_MS = 60_000;
/** How long the answer to a finished upload is kept for a device that asks again. */
export const FINISHED_TTL_MS = 2 * 60_000;
/** Finished answers kept per device; the oldest goes first. */
export const MAX_FINISHED_PER_DEVICE = 16;

export const errorCodes = {
  /** The chunk's `offset` is not the staged length; resume from `staged`. */
  offset: "upload_offset",
  /** The whole file's SHA-256 is not the one the upload named. */
  integrity: "upload_integrity",
  /** The body is not the format its type promises. */
  typeMismatch: "upload_type_mismatch",
  /** Larger than a chunk or a file may be, or more bytes than the upload named. */
  tooLarge: "upload_too_large",
  /** This device has too many uploads staged; finish or wait for one. */
  busy: "upload_busy",
  unavailable: "t3_unavailable",
} as const;

interface Staged {
  readonly deviceId: string;
  readonly totalBytes: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly chunks: Array<Uint8Array>;
  length: number;
  touchedAt: number;
  /** The whole file is on its way to T3: no chunk is taken meanwhile. */
  posting: boolean;
}

/** The answer to an upload whose last chunk arrived, for a device that asks again. */
interface Finished {
  readonly deviceId: string;
  readonly totalBytes: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly at: number;
  readonly response: Http.HostResponse;
}

type Posted =
  | { readonly _tag: "Answered"; readonly status: number; readonly contentType: string | undefined; readonly body: Uint8Array }
  | { readonly _tag: "Unavailable"; readonly reason: string };

/** One POST of the whole file to T3, answered within `POST_LIMIT_MS`. T3's answers are short. */
export const postToT3 = (origin: string, pathAndQuery: string, contentType: string, body: Uint8Array): Effect.Effect<Posted> =>
  Effect.callback<Posted>((resume) => {
    let settled = false;
    const settle = (posted: Posted): void => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(posted));
    };
    const sent = NodeHttp.request(
      new URL(pathAndQuery, origin),
      { method: "POST", agent: false, headers: { "content-type": contentType, "content-length": String(body.length) } },
      (response) => {
        const chunks: Array<Buffer> = [];
        let length = 0;
        response.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length <= 64 * 1024) chunks.push(chunk);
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
      },
    );
    sent.on("error", (error) => settle({ _tag: "Unavailable", reason: error.message }));
    sent.end(body);
    return Effect.sync(() => {
      settled = true;
      sent.destroy();
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(POST_LIMIT_MS),
      orElse: () => Effect.succeed<Posted>({ _tag: "Unavailable", reason: `no answer within ${POST_LIMIT_MS} ms` }),
    }),
  );

/** A refusal: its code in `x-wonder-error` (`errorCode`) and in the body, as the contract's vectors have it. */
const refusal = (status: number, code: string, extra: Readonly<Record<string, number>> = {}): Http.HostResponse =>
  Http.setHeader(Http.jsonValue(status, { error: code, ...extra }), "x-wonder-error", code);

const withStaged = (response: Http.HostResponse, staged: number): Http.HostResponse =>
  Http.setHeader(response, UploadHeaders.STAGED, String(staged));

const wholeNumber = (text: string | undefined): number | undefined =>
  text !== undefined && /^(0|[1-9][0-9]{0,15})$/.test(text) ? Number(text) : undefined;

/** A header value T3 can be sent as `Content-Type`: a type and subtype, with printable parameters. */
const CONTENT_TYPE = /^[A-Za-z0-9!#$&^_.+-]{1,127}\/[A-Za-z0-9!#$&^_.+-]{1,127}(;[\x20-\x7e]{0,120})?$/;

export const makeRoute = Effect.gen(function* () {
  const origin = yield* T3Origin;
  const state = yield* State.HostState;
  const staging = new Map<string, Staged>();
  const finished = new Map<string, Finished>();

  // A revoked device's staged bytes go with it.
  const revocations = yield* PubSub.subscribe(state.revocations);
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.map(PubSub.take(revocations), (deviceId) => {
        for (const [key, staged] of staging) if (staged.deviceId === deviceId) staging.delete(key);
        for (const [key, done] of finished) if (done.deviceId === deviceId) finished.delete(key);
      }),
    ),
  );

  const handler: Router.Handler = Effect.fnUntraced(function* ({ request, params, authority }) {
    // Only inside the sealed channel, as RPC.md says; plain HTTP keeps its 404.
    const deviceId = authority.device?.deviceId;
    if (request.sealedCall !== true || deviceId === undefined) return Http.status(404);
    const offset = wholeNumber(request.headers[UploadHeaders.OFFSET]);
    const totalBytes = wholeNumber(request.headers[UploadHeaders.TOTAL]);
    const sha256 = request.headers[UploadHeaders.SHA256];
    const contentType = request.headers["content-type"];
    if (offset === undefined || totalBytes === undefined || sha256 === undefined) {
      return Http.setHeader(Http.status(400), UploadHeaders.INVALID_PARAMS, "an attachment upload needs upload");
    }
    if (!/^[0-9a-f]{64}$/.test(sha256) || contentType === undefined || !CONTENT_TYPE.test(contentType)) {
      return Http.setHeader(
        Http.status(400),
        UploadHeaders.INVALID_PARAMS,
        "upload needs sha256 as 64 lowercase hex characters and a contentType",
      );
    }
    if (totalBytes > MAX_TOTAL_BYTES || request.body.length > MAX_CHUNK_BYTES) return refusal(413, errorCodes.tooLarge);

    const now = yield* Clock.currentTimeMillis;
    for (const [key, staged] of staging) {
      if (!staged.posting && now - staged.touchedAt > IDLE_LIMIT_MS) staging.delete(key);
    }
    const path = `${T3_PREFIX}${params["token"]}`;
    const pathAndQuery = request.query === undefined ? path : `${path}?${request.query}`;
    const key = `${deviceId}\n${pathAndQuery}`;
    for (const [doneKey, done] of finished) if (now - done.at > FINISHED_TTL_MS) finished.delete(doneKey);
    let staged = staging.get(key);
    // The same file's last chunk again, or an empty ask at its end, after the answer went out: that answer.
    const done = finished.get(key);
    if (
      staged === undefined &&
      done !== undefined &&
      done.totalBytes === totalBytes &&
      done.sha256 === sha256 &&
      done.contentType === contentType &&
      offset + request.body.length === totalBytes
    ) {
      return done.response;
    }
    if (done !== undefined && staged === undefined && offset === 0) finished.delete(key);
    // A first chunk naming another file starts over; the same file again resumes from `staged`.
    if (
      staged !== undefined &&
      !staged.posting &&
      offset === 0 &&
      (staged.totalBytes !== totalBytes || staged.sha256 !== sha256 || staged.contentType !== contentType)
    ) {
      staging.delete(key);
      staged = undefined;
    }
    if (staged === undefined) {
      if (offset !== 0) return withStaged(refusal(409, errorCodes.offset, { staged: 0 }), 0);
      const held = [...staging].filter(([, other]) => other.deviceId === deviceId);
      if (held.length >= MAX_STAGED_PER_DEVICE) {
        // An upload the device walked away from (a removed attachment) gives up its place; one
        // that is still sending chunks keeps it.
        const abandoned = held
          .filter(([, other]) => !other.posting && now - other.touchedAt > ABANDONED_AFTER_MS)
          .sort(([, left], [, right]) => left.touchedAt - right.touchedAt)[0];
        if (abandoned === undefined) return refusal(429, errorCodes.busy);
        staging.delete(abandoned[0]);
      }
      staged = { deviceId, totalBytes, sha256, contentType, chunks: [], length: 0, touchedAt: now, posting: false };
      staging.set(key, staged);
    }
    if (
      staged.posting ||
      offset !== staged.length ||
      staged.totalBytes !== totalBytes ||
      staged.sha256 !== sha256 ||
      staged.contentType !== contentType
    ) {
      return withStaged(refusal(409, errorCodes.offset, { staged: staged.length }), staged.length);
    }
    if (staged.length + request.body.length > totalBytes) {
      staging.delete(key);
      return refusal(413, errorCodes.tooLarge);
    }
    staged.chunks.push(request.body);
    staged.length += request.body.length;
    staged.touchedAt = now;
    if (staged.length < totalBytes) return withStaged(Http.status(202), staged.length);

    // The last chunk: check the whole file, then T3 gets it in one POST.
    staged.posting = true;
    const file = new Uint8Array(Buffer.concat(staged.chunks));
    const posting = staged;
    const drop = Effect.sync(() => {
      if (staging.get(key) === posting) staging.delete(key);
    });
    /**
     * The whole upload's answer, kept for a device that asks again (`FINISHED_TTL_MS` from now),
     * then the staged bytes dropped: an ask in between finds one or the other, never neither.
     */
    const finish = (response: Http.HostResponse) =>
      Effect.flatMap(Clock.currentTimeMillis, (at) => {
        const held = [...finished].filter(([, other]) => other.deviceId === deviceId).sort(([, left], [, right]) => left.at - right.at);
        for (const [oldKey] of held.slice(0, Math.max(0, held.length - MAX_FINISHED_PER_DEVICE + 1))) finished.delete(oldKey);
        finished.set(key, { deviceId, totalBytes, sha256, contentType, at, response });
        return Effect.as(drop, response);
      });
    if (NodeCrypto.createHash("sha256").update(file).digest("hex") !== sha256) {
      return yield* finish(refusal(422, errorCodes.integrity));
    }
    if (Mime.promisesFormat(contentType)) {
      const verdict = Mime.check(contentType, file);
      if (verdict._tag === "Mismatch") {
        yield* Effect.logWarning("Refused an upload whose body does not match its type.", {
          declared: verdict.declared,
          found: verdict.found,
        });
        return yield* finish(refusal(415, errorCodes.typeMismatch));
      }
    }
    const posted = yield* Effect.onInterrupt(postToT3(origin.url, pathAndQuery, contentType, file), () => drop);
    if (posted._tag === "Unavailable") {
      yield* drop;
      yield* Effect.logWarning("T3 did not take an attachment upload.", { reason: posted.reason });
      // Not kept: T3 did not answer, so a device that asks again starts the file over.
      return refusal(503, errorCodes.unavailable);
    }
    // T3's own answer to the whole upload: 204, or its status and sentence.
    const answer = Http.status(posted.status);
    return yield* finish({
      ...answer,
      body: posted.body,
      headers: posted.contentType === undefined || posted.body.length === 0 ? [] : [["content-type", posted.contentType]],
    } satisfies Http.HostResponse);
  });
  return { handler, staged: () => staging.size, finished: () => finished.size };
});
