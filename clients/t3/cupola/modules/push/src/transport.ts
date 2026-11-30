// @effect-diagnostics globalFetchInEffect:off -- the push service is called as reqwest called it: one plain POST, no redirects.
/**
 * The HTTP client of crates/wonderd/src/push.rs (`client()`): a 15 second limit on the whole
 * exchange and no redirects followed. A seam, so tests can count what was sent.
 */
import { Serde } from "@cupola/module-rpc-core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** A request that is ready to send (`RequestBuilder::build` succeeded). */
export interface PushRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface PushAnswer {
  readonly status: number;
  /** The body as text when it was asked for and could be read. */
  readonly body: Option.Option<string>;
}

/** crates/wonderd/src/push.rs client(): `timeout(Duration::from_secs(15))` */
export const TIMEOUT_MS = 15_000;

/**
 * `client().post(url).bearer_auth(secret).json(&body).build()`: none when the address or the
 * secret cannot be written as a request (reqwest refuses them before anything is sent).
 */
export function buildRequest(url: string, bearer: string, body: Serde.Writable): Option.Option<PushRequest> {
  // `HeaderValue`: visible ASCII, space and tab only (and bytes above 0x7f, which a secret never has).
  if (!URL.canParse(url) || !/^[\t\x20-\x7e]*$/.test(bearer)) return Option.none();
  return Option.some({
    url,
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: Serde.toStringSorted(body),
  });
}

/** No answer came: refused, cut off, or over the time limit. */
class PushTransportError extends Schema.TaggedError<PushTransportError>()("PushTransportError", {
  cause: Schema.Defect(),
}) {}

export class PushTransport extends Context.Service<
  PushTransport,
  {
    /**
     * Sends the request. None when no answer came (refused, cut off, or over the time limit),
     * which reqwest reports as an error. `readBody` waits for the answer's body too.
     */
    readonly execute: (request: PushRequest, readBody: boolean) => Effect.Effect<Option.Option<PushAnswer>>;
  }
>()("@cupola/module-push/transport/PushTransport") {}

const execute = (request: PushRequest, readBody: boolean): Effect.Effect<Option.Option<PushAnswer>> =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(request.url, {
        method: "POST",
        headers: request.headers,
        body: request.body,
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      if (!readBody) {
        await response.body?.cancel();
        return { status: response.status, body: Option.none<string>() };
      }
      const text = await response.text().then(Option.some, () => Option.none<string>());
      return { status: response.status, body: text };
    },
    catch: (cause) => new PushTransportError({ cause }),
  }).pipe(Effect.option);

export const layerFetch = Layer.succeed(PushTransport, PushTransport.of({ execute }));
