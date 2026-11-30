// @effect-diagnostics nodeBuiltinImport:off -- the host's own HTTP request to T3 on loopback.
/**
 * T3's assets through `http.request` (docs/protocol/RPC.md, "HTTP through `http.request`"): a
 * paired device fetches the bytes behind a signed URL from T3's `assets.createUrl` inside the
 * sealed channel. `GET /api/v1/t3/assets/<token>/<file>` is T3's `GET /api/assets/<token>/<file>`.
 *
 * - Access is T3's: the signed token is the credential, T3 checks it (signature, expiry, the file
 *   it names), and the device mints it with `assets.createUrl` on its T3 socket. The host sends
 *   T3 nothing of the device's: no cookie, range or other header, only the path and query.
 * - Only a sealed call reaches it: the home network's plain HTTP gets the 404 it always did.
 * - A 200's body must match its `Content-Type` (`mime.ts`), or the device gets a 422
 *   `asset_type_mismatch` and none of the bytes. A body that matches carries
 *   `x-cupola-sha256`, the hex SHA-256 of exactly the bytes sent, which `http.request` answers as
 *   `sha256`: the device checks it before it shows or saves the file and keys its cache by it.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import { Http, Router, Server } from "@cupola/module-rpc-core";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as Mime from "./mime.ts";

/** The device's path, and the T3 path it stands for. */
export const ROUTE = "/api/v1/t3/assets/{token}/{file}";
export const T3_PREFIX = "/api/assets/";
/** The header carrying the body's SHA-256, answered by `http.request` as `sha256`. */
export const SHA256_HEADER = "x-cupola-sha256";
/** How long T3 has to send the whole asset. */
export const FETCH_LIMIT_MS = 30_000;

export const errorCodes = {
  /** T3 refused the token: tampered, expired, or the file is gone. Mint a new URL to retry. */
  notFound: "asset_not_found",
  typeMismatch: "asset_type_mismatch",
  unavailable: "t3_unavailable",
} as const;

/** Where T3's HTTP listens in this process: `http://127.0.0.1:<port>`. Tests pass their own. */
export class T3Origin extends Context.Service<T3Origin, { readonly url: string }>()(
  "@cupola/module-http-bridge/assets/T3Origin",
) {}

type Fetched =
  | {
      readonly _tag: "Answered";
      readonly status: number;
      readonly contentType: string | undefined;
      readonly contentEncoding: string | undefined;
      readonly body: Uint8Array;
    }
  | { readonly _tag: "TooLarge" }
  | { readonly _tag: "Unavailable"; readonly reason: string };

/** One GET to T3, read to its end or to `limit` bytes, within `FETCH_LIMIT_MS`. */
export const fetchFromT3 = (origin: string, pathAndQuery: string, limit: number): Effect.Effect<Fetched> =>
  Effect.callback<Fetched>((resume) => {
    let settled = false;
    const settle = (fetched: Fetched): void => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(fetched));
    };
    const url = new URL(pathAndQuery, origin);
    const sent = NodeHttp.request(url, { method: "GET", agent: false, headers: { "accept-encoding": "identity" } }, (response) => {
      const chunks: Array<Buffer> = [];
      let length = 0;
      response.on("data", (chunk: Buffer) => {
        length += chunk.length;
        if (length > limit) {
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
          contentEncoding: response.headers["content-encoding"],
          body: new Uint8Array(Buffer.concat(chunks)),
        }),
      );
      response.on("error", (error) => settle({ _tag: "Unavailable", reason: error.message }));
    });
    sent.on("error", (error) => settle({ _tag: "Unavailable", reason: error.message }));
    sent.end();
    return Effect.sync(() => {
      settled = true;
      sent.destroy();
    });
  }).pipe(
    // Interrupting the wait destroys the request (above).
    Effect.timeoutOrElse({
      duration: Duration.millis(FETCH_LIMIT_MS),
      orElse: () => Effect.succeed<Fetched>({ _tag: "Unavailable", reason: `no answer within ${FETCH_LIMIT_MS} ms` }),
    }),
  );

const refusal = (status: number, code: string, detail: string): Http.HostResponse =>
  Http.setHeader(Http.json(status, { detail }), "x-wonder-error", code);

export const makeRoute = Effect.gen(function* () {
  const origin = yield* T3Origin;
  const handler: Router.Handler = Effect.fnUntraced(function* ({ request, params }) {
    // Only inside the sealed channel, as RPC.md says; plain HTTP keeps its 404.
    if (request.sealedCall !== true) return Http.status(404);
    const path = `${T3_PREFIX}${params["token"]}/${params["file"]}`;
    const fetched = yield* fetchFromT3(
      origin.url,
      request.query === undefined ? path : `${path}?${request.query}`,
      Server.MAX_RESULT_BYTES,
    );
    switch (fetched._tag) {
      case "TooLarge":
        return Http.json(413, { detail: Server.TOO_LARGE_FOR_RELAY });
      case "Unavailable":
        yield* Effect.logWarning("T3 did not answer an asset request.", { reason: fetched.reason });
        return refusal(503, errorCodes.unavailable, "The computer's chat service didn't answer. Try again.");
    }
    if (fetched.status === 404) {
      return refusal(404, errorCodes.notFound, "This file link has expired or the file is gone. Open it again.");
    }
    if (fetched.status !== 200) {
      const answer = Http.status(fetched.status);
      return { ...answer, body: fetched.body, headers: fetched.contentType === undefined ? [] : [["content-type", fetched.contentType]] };
    }
    if (fetched.contentEncoding !== undefined && fetched.contentEncoding !== "identity") {
      return refusal(502, errorCodes.unavailable, "The computer sent this file in a form Cupola can't check.");
    }
    const verdict = Mime.check(fetched.contentType, fetched.body);
    if (verdict._tag === "Mismatch") {
      yield* Effect.logWarning("Refused a T3 asset whose body does not match its type.", {
        declared: verdict.declared,
        found: verdict.found,
      });
      return refusal(422, errorCodes.typeMismatch, "This file isn't the kind of file it says it is, so it wasn't opened.");
    }
    const sha256 = NodeCrypto.createHash("sha256").update(fetched.body).digest("hex");
    return {
      status: 200,
      headers: [
        ["content-type", fetched.contentType!],
        [SHA256_HEADER, sha256],
      ],
      body: fetched.body,
    } satisfies Http.HostResponse;
  });
  return handler;
});

/** For a test's scripted T3: an origin from a URL. */
export const originOf = (url: string): T3Origin["Service"] => T3Origin.of({ url });
