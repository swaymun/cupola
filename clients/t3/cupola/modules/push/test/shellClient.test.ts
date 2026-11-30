// @effect-diagnostics nodeBuiltinImport:off -- a loopback HTTP stand-in for T3's sign-in routes.
// @effect-diagnostics globalDate:off -- waits on real sign-ins with a wall-clock deadline.
// @effect-diagnostics globalTimers:off -- polls the stand-in's counts.
/**
 * The shell clients of one T3 server share one owner session. T3 keeps one active
 * desktop-bootstrap session per subject: each token exchange revokes the token before it. The
 * stand-in below does the same, so clients that each exchanged would see their tickets refused
 * ("Session token revoked." in T3's log, every reconnect).
 */
import * as NodeHttp from "node:http";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { runShellClient } from "../src/shellClient.ts";

interface Auth {
  readonly port: number;
  /** Token exchanges, refused tickets and issued tickets so far. */
  readonly counts: { exchanges: number; refused: number; tickets: number };
  /** An exchange from outside the shell clients (another app with the bootstrap token). */
  readonly exchangeElsewhere: () => void;
  readonly close: () => Promise<void>;
}

/** T3's `/oauth/token` and `/api/auth/websocket-ticket/rpc` with `replaceActiveForSubjectAndMethod`. */
const startAuth = async (): Promise<Auth> => {
  const counts = { exchanges: 0, refused: 0, tickets: 0 };
  let active = "";
  let issued = 0;
  const exchange = () => {
    issued += 1;
    active = `token-${issued}`;
    return active;
  };
  const server = NodeHttp.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      // A reply after a turn of the event loop, as a database write would be.
      setImmediate(() => {
        if (request.url === "/oauth/token") {
          counts.exchanges += 1;
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: exchange() }));
        } else if (request.url === "/api/auth/websocket-ticket/rpc") {
          if (request.headers.authorization === `Bearer ${active}`) {
            counts.tickets += 1;
            response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ticket: `ticket-${counts.tickets}` }));
          } else {
            counts.refused += 1;
            response.writeHead(401).end("Session token revoked.");
          }
        } else response.writeHead(404).end();
      });
    });
  });
  // No WebSocket here: each client's socket fails and it waits RECONNECT_DELAY before the next round.
  server.on("upgrade", (_request, socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    counts,
    exchangeElsewhere: () => void exchange(),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
};

/** Starts `count` shell clients on `auth`, waits until each holds a ticket, then stops them. */
const signInAll = async (auth: Auth, count: number): Promise<void> => {
  const before = auth.counts.tickets;
  const fibers = Array.from({ length: count }, () =>
    Effect.runFork(runShellClient({ port: auth.port, bootstrapSecret: undefined, bootstrapToken: "bootstrap", onItem: () => Effect.void })),
  );
  const deadline = Date.now() + 4_000;
  while (auth.counts.tickets - before < count && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  await Promise.all(fibers.map((fiber) => Effect.runPromise(Fiber.interrupt(fiber))));
};

describe("shell clients sign in to T3 once (push, Mac dialogs, dev preview)", () => {
  it("three clients at once share one exchange, and no ticket is refused", { timeout: 10_000 }, async () => {
    const auth = await startAuth();
    try {
      await signInAll(auth, 3);
      assert.deepStrictEqual(auth.counts, { exchanges: 1, refused: 0, tickets: 3 });
    } finally {
      await auth.close();
    }
  });

  it("a token revoked elsewhere is exchanged again once, not by every client", { timeout: 10_000 }, async () => {
    const auth = await startAuth();
    try {
      await signInAll(auth, 1);
      auth.exchangeElsewhere();
      await signInAll(auth, 2);
      assert.deepStrictEqual(auth.counts, { exchanges: 2, refused: 2, tickets: 3 });
    } finally {
      await auth.close();
    }
  });
});
