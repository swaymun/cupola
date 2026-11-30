// @effect-diagnostics globalFetchInEffect:off -- T3's own sign-in routes on loopback, called as its desktop app calls them.
/**
 * The owner's session on T3's server in this process, over loopback, for one subscription:
 * `orchestration.subscribeShell`. It signs in the way T3's desktop app does (the rotating
 * bootstrap token, a bearer token, a WebSocket ticket) and feeds every item to `onItem`.
 * When the connection ends it waits and connects again; the server may not be up yet at start.
 *
 * Nothing of T3's hosted services is involved: the address is always `127.0.0.1`.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

export interface ShellClientOptions {
  /** T3's loopback port. */
  readonly port: number;
  /** The secret the rotating desktop bootstrap token is derived from, when there is one. */
  readonly bootstrapSecret: string | undefined;
  /** The fixed desktop bootstrap token otherwise. */
  readonly bootstrapToken: string | undefined;
  readonly onItem: (item: unknown) => Effect.Effect<void>;
}

/** How long to wait before connecting again. */
export const RECONNECT_DELAY = Duration.seconds(5);
const REQUEST_TIMEOUT_MS = 30_000;
const REQUEST_ID = "1";

class ShellClientError extends Schema.TaggedError<ShellClientError>()("ShellClientError", {
  step: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const decodeJson = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));
const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? (value as { readonly [key: string]: unknown })[name] : undefined;

const postJson = (step: string, url: string, init: RequestInit) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, {
        ...init,
        method: "POST",
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
      return { ok: response.ok, text: await response.text() };
    },
    catch: (cause) => new ShellClientError({ step, cause }),
  }).pipe(
    Effect.flatMap((answer) =>
      answer.ok ? Effect.succeed(decodeJson(answer.text)) : Effect.fail(new ShellClientError({ step })),
    ),
  );

/** Exchanges the desktop bootstrap token for an owner access token. */
const exchange = Effect.fn("push.shellClient.exchange")(function* (origin: string, options: ShellClientOptions) {
  const token =
    options.bootstrapSecret === undefined
      ? options.bootstrapToken
      : yield* currentDesktopBootstrapToken(options.bootstrapSecret, yield* Clock.currentTimeMillis).pipe(
          Effect.provide(NodeCrypto.layer),
        );
  if (token === undefined) return yield* new ShellClientError({ step: "no bootstrap credential" });
  const session = yield* postJson("token", `${origin}/oauth/token`, {
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: token,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }),
  });
  const accessToken = field(Option.getOrUndefined(session), "access_token");
  if (typeof accessToken !== "string") return yield* new ShellClientError({ step: "token answer" });
  return accessToken;
});

/**
 * The owner session every shell client of one T3 server shares. T3 keeps one active
 * desktop-bootstrap session per subject (`replaceActiveForSubjectAndMethod`), so each exchange
 * revokes the previous token: clients that each signed in (push, Mac dialogs, the terminal's Projects)
 * revoked one another in turn, and T3 logged "Session token revoked" at every reconnect.
 */
const sessions = new Map<string, string>();
const exchanging = Semaphore.makeUnsafe(1);

/**
 * The shared access token for `origin`. Given the token a client found rejected, exchanges again
 * only if no other client has already replaced it.
 */
const ownerToken = (origin: string, options: ShellClientOptions, rejected?: string) =>
  Semaphore.withPermit(
    exchanging,
    Effect.suspend(() => {
      const held = sessions.get(origin);
      if (held !== undefined && held !== rejected) return Effect.succeed(held);
      return exchange(origin, options).pipe(Effect.tap((token) => Effect.sync(() => sessions.set(origin, token))));
    }),
  );

const ticketFor = (origin: string, accessToken: string) =>
  postJson("ticket", `${origin}/api/auth/websocket-ticket/rpc`, {
    headers: { authorization: `Bearer ${accessToken}` },
  }).pipe(
    Effect.flatMap((issued) => {
      const ticket = field(Option.getOrUndefined(issued), "ticket");
      return typeof ticket === "string" ? Effect.succeed(ticket) : Effect.fail(new ShellClientError({ step: "ticket answer" }));
    }),
  );

/** The WebSocket ticket of the shared owner session (cupola/server README, "Run it"). */
const signIn = Effect.fn("push.shellClient.signIn")(function* (origin: string, options: ShellClientOptions) {
  const accessToken = yield* ownerToken(origin, options);
  const first = yield* Effect.result(ticketFor(origin, accessToken));
  if (Result.isSuccess(first)) return first.success;
  // Revoked or expired (T3 restarted, or something else exchanged the bootstrap token): once more.
  return yield* ticketFor(origin, yield* ownerToken(origin, options, accessToken));
});

/**
 * One connection: the subscription's items until the stream or the socket ends. Each chunk is
 * acknowledged after its items were handled, which is what lets the server send the next.
 */
const subscribe = (origin: string, ticket: string, options: ShellClientOptions) =>
  Effect.callback<void, ShellClientError>((resume) => {
    const url = new URL("/ws", origin.replace(/^http/, "ws"));
    url.searchParams.set("orchestrationProtocol", "2");
    url.searchParams.set("wsTicket", ticket);
    const socket = new WebSocket(url);
    let handling: Promise<void> = Promise.resolve();
    const handle = (item: unknown) => Effect.suspend(() => options.onItem(item));
    socket.addEventListener("open", () => {
      socket.send(
        JSON.stringify({
          _tag: "Request",
          id: REQUEST_ID,
          tag: "orchestration.subscribeShell",
          payload: { omitIdleSubagents: true },
          headers: [],
        }),
      );
    });
    socket.addEventListener("message", (event) => {
      // One frame carries one message, or several in an array.
      const decoded = Option.getOrUndefined(decodeJson(String(event.data)));
      for (const message of Array.isArray(decoded) ? (decoded as ReadonlyArray<unknown>) : [decoded]) {
        if (field(message, "requestId") !== REQUEST_ID) continue;
        const tag = field(message, "_tag");
        if (tag === "Chunk") {
          const values = field(message, "values");
          const items = Array.isArray(values) ? (values as ReadonlyArray<unknown>) : [];
          handling = handling
            .then(() => Effect.runPromise(Effect.forEach(items, handle, { discard: true })))
            .then(
              () => {
                if (socket.readyState === WebSocket.OPEN) {
                  socket.send(JSON.stringify({ _tag: "Ack", requestId: REQUEST_ID }));
                }
              },
              // An item that could not be handled ends this connection; the next one starts from a snapshot.
              () => socket.close(),
            );
        } else if (tag === "Exit" || tag === "Defect") {
          socket.close();
        }
      }
    });
    socket.addEventListener("close", () => resume(Effect.void));
    socket.addEventListener("error", () => resume(Effect.fail(new ShellClientError({ step: "socket" }))));
    return Effect.sync(() => socket.close());
  });

/** Runs until interrupted. */
export const runShellClient = (options: ShellClientOptions): Effect.Effect<never> => {
  const origin = `http://127.0.0.1:${options.port}`;
  const once = signIn(origin, options).pipe(
    Effect.flatMap((ticket) => subscribe(origin, ticket, options)),
    Effect.ignore,
  );
  return Effect.forever(once.pipe(Effect.andThen(Effect.sleep(RECONNECT_DELAY))));
};
