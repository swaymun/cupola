/**
 * Helpers of the control and signaling test translations (supervisor_tests of
 * crates/wonderd/src/computer_sessions.rs): a test that plays the helper by answering the
 * commands the host queues for it, and the HTTP contract check.
 */
import { Serde } from "@cupola/module-rpc-core";
import type { ComputerSessions } from "@cupola/store";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { validateHttpContract } from "./httpContract.ts";
import type { Channel } from "../src/channel.ts";
import { nowMillis, textAt } from "../src/state.ts";
import type { HelperCommand } from "../src/supervisor.ts";
import { type Fixture, json, session } from "./support.ts";

export type ControlCommand = Extract<HelperCommand, { readonly _tag: "Control" }>;

/** `let Some(HelperCommand::Control { .. }) = … else { panic!(..) }` */
export function control(command: HelperCommand | undefined, missing = "missing helper request"): ControlCommand {
  if (command === undefined || command._tag !== "Control") throw new Error(missing);
  return command;
}

/** `response.send(Ok(json!(…)))` */
export const answer = (command: ControlCommand, plain: unknown): boolean =>
  command.response.send(Result.succeed(json(plain)));

/** `params["key"]` of a helper request, as plain data. */
export function param(command: ControlCommand, key: string): unknown {
  const plain = Serde.toPlain(command.params);
  return plain !== null && typeof plain === "object" ? (plain as { readonly [key: string]: unknown })[key] : undefined;
}

/** `requests.recv().await`, bounded as the Rust tests bound it (`timeout(Duration::from_secs(60), …)`). */
export const nextCommand = (requests: Channel<HelperCommand>): Promise<HelperCommand | undefined> =>
  Effect.runPromise(requests.recv.pipe(Effect.timeout("60 seconds")));

export interface Worker<T> {
  /** `worker.await.unwrap()`: what `play` returned. */
  readonly done: Promise<T>;
  /** `worker.abort()`: stops waiting for the next command. */
  readonly abort: () => Promise<void>;
}

/**
 * `tokio::spawn(async move { while let Some(command) = requests.recv().await { … } })`: answers
 * each queued command with `play` until it returns something other than undefined, the channel
 * closes, or the worker is aborted.
 */
export function playHelper<T = void>(
  requests: Channel<HelperCommand>,
  play: (command: HelperCommand) => T | undefined | Promise<T | undefined>,
): Worker<T | undefined> {
  let aborted = false;
  let waiting: Fiber.Fiber<HelperCommand | undefined> | undefined;
  const done = (async (): Promise<T | undefined> => {
    while (!aborted) {
      waiting = Effect.runFork(requests.recv);
      const exit = await Effect.runPromise(Fiber.await(waiting));
      if (!Exit.isSuccess(exit) || exit.value === undefined) return undefined;
      const result = await play(exit.value);
      if (result !== undefined) return result;
    }
    return undefined;
  })();
  return {
    done,
    abort: async () => {
      aborted = true;
      if (waiting !== undefined) await Effect.runPromise(Fiber.interrupt(waiting));
      await done;
    },
  };
}

/**
 * `loop { tokio::select! { reply = &mut call => break reply, Some(command) = requests.recv() => … } }`:
 * plays the helper only until `call` answers, and leaves later commands in the queue.
 */
export async function serveUntil<T>(
  requests: Channel<HelperCommand>,
  call: Promise<T>,
  play: (command: HelperCommand) => void | Promise<void>,
): Promise<T> {
  const finished = call.then((value) => ({ finished: true as const, value }));
  for (;;) {
    const waiting = Effect.runFork(requests.recv);
    const next = await Promise.race([
      finished,
      Effect.runPromise(Fiber.await(waiting)).then((exit) => ({ finished: false as const, exit })),
    ]);
    if (next.finished) {
      await Effect.runPromise(Fiber.interrupt(waiting));
      const exit = await Effect.runPromise(Fiber.await(waiting));
      // A command taken in the same turn the call answered is still the helper's to answer.
      if (Exit.isSuccess(exit) && exit.value !== undefined) await play(exit.value);
      return next.value;
    }
    if (!Exit.isSuccess(next.exit) || next.exit.value === undefined) {
      throw new Error("the helper's command channel closed before the call answered");
    }
    await play(next.exit.value);
  }
}

/** Lets queued work run without a clock: several turns of the event loop. */
export async function turns(count = 20): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Whether a promise has settled, read after the event loop had its turns. */
export function watch<T>(promise: Promise<T>): { readonly finished: () => boolean } {
  let finished = false;
  void promise.then(
    () => {
      finished = true;
    },
    () => {
      finished = true;
    },
  );
  return { finished: () => finished };
}

/** A struct the module answers with, as the JSON a phone reads (`serde_json::to_value(&answer)`). */
export function wire(value: Serde.Writable): unknown {
  return JSON.parse(Serde.toStringOrdered(value));
}

/**
 * crates/wonderd/src/test_support.rs assert_http_contract: `value` against `$defs/<definition>` of
 * packages/protocol/schemas/wonder-http-v1.json, with the validator the host-status tests use.
 */
export const assertHttpContract = (definition: string, value: unknown): void =>
  validateHttpContract(definition, value);

/** `Utc::now()` and that time plus `seconds`, as the store's timestamps. */
export async function stamps(fx: Fixture, seconds: number): Promise<{ readonly now: string; readonly later: string }> {
  const millis = await fx.run(nowMillis);
  return { now: textAt(millis), later: textAt(millis + seconds * 1000) };
}

/** The live session most control tests start from: `session()` on this host, state `live`. */
export const liveSession = (
  fx: Fixture,
  overrides: Partial<ComputerSessions.ComputerSessionCreate> = {},
): ComputerSessions.ComputerSessionCreate =>
  session({ hostInstallationId: fx.state.hostInstallationId, state: "live", ...overrides });

/** `ComputerControlLeaseCreate` for `create`'s session. */
export async function leaseFor(
  fx: Fixture,
  create: ComputerSessions.ComputerSessionCreate,
  id: string,
  clientRequestId: string,
  seconds: number,
  overrides: Partial<ComputerSessions.ComputerControlLeaseCreate> = {},
): Promise<ComputerSessions.ComputerControlLeaseCreate> {
  const { now, later } = await stamps(fx, seconds);
  return {
    id,
    clientRequestId,
    sessionId: create.id,
    ownerDeviceId: create.ownerDeviceId,
    hostInstallationId: create.hostInstallationId,
    conversationId: create.conversationId,
    sessionGeneration: create.generation,
    sourceId: Option.none(),
    geometryRevision: 0,
    now,
    expiresAt: later,
    ...overrides,
  };
}
