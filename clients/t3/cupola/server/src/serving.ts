/**
 * "T3's server is serving": its unauthenticated descriptor answers.
 *
 * T3 holds every HTTP request until its startup is ready for commands (`layerCommandReadiness` in
 * T3's server.ts), which is after its startup recovery has ended the runs it found "running". So an
 * answer here also means that recovery is over, and nothing of T3's start will write to a thread
 * behind the caller's back.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { FetchHttpClient, HttpClient } from "effect/http";

/** The unauthenticated descriptor T3's desktop app polls to learn its backend is up. */
export const READINESS_PATH = "/.well-known/t3/environment";

/** Ends once `origin` answers the descriptor; fails when it has not within 3 minutes. */
export const waitUntilServing = Effect.fn("cupola.waitUntilServing")(function* (origin: string) {
  const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
  yield* client.get(new URL(READINESS_PATH, origin)).pipe(
    Effect.timeout(Duration.seconds(1)),
    Effect.retry(Schedule.spaced(Duration.millis(100))),
    Effect.timeout(Duration.minutes(3)),
  );
}, Effect.provide(FetchHttpClient.layer));
