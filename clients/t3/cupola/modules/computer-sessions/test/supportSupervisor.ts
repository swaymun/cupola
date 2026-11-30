// @effect-diagnostics nodeBuiltinImport:off -- helper scripts and their side files for tests.
/**
 * The helpers of `supervisor_tests` (crates/wonderd/src/computer_sessions.rs, from
 * `startup_replies` on) that several translated tests share: scripted `/bin/sh` helpers, the
 * view a phone opens through `create`, and the waits on the supervisor's one helper slot.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { Serde } from "@cupola/module-rpc-core";
import { ComputerSessions } from "@cupola/store";
import { assert } from "@effect/vitest";
import type * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { create } from "../src/sessions.ts";
import type { AppState } from "../src/state.ts";
import type { ComputerSessionSupervisor, SupervisorStartError, ViewTimings } from "../src/supervisor.ts";
import * as Wire from "../src/wire.ts";
import { assertHttpContract } from "./httpContract.ts";
import {
  device,
  eventually,
  type Fixture,
  type Reply,
  reply,
  request,
  script,
  session,
  type StoredComputerSession,
  useHelper,
} from "./support.ts";

/** `tokio::task::yield_now()` a few times: lets fibers and I/O callbacks that are ready run. */
export async function settle(rounds = 20): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** `.unwrap()` on a supervisor start. */
export function started(result: Result.Result<void, SupervisorStartError>): void {
  assert.isTrue(Result.isSuccess(result), `the helper did not start: ${JSON.stringify(result)}`);
}

/** supervisor_tests `startup_replies`: capabilities, prepare and pick replies for a fixture helper session. */
export function startupReplies(sessionId: string): [string, string, string] {
  const status = {
    state: "awaitingSource",
    sessionID: sessionId,
    generation: 1,
    sourceID: null,
    geometryRevision: 0,
  };
  return [
    JSON.stringify({ id: 1, result: { protocolVersion: 1 } }),
    JSON.stringify({ id: 2, result: { status } }),
    JSON.stringify({ id: 3, result: { status } }),
  ];
}

/** supervisor_tests `startup_helper`: a shell helper that answers the three startup requests, then runs `rest`. */
export function startupHelper(
  directory: string,
  name: string,
  replies: readonly [string, string, string],
  rest: string,
): string {
  const lines = [
    "#!/bin/sh",
    `echo $$ > '${NodePath.join(directory, `${name}.pid`)}'`,
    "read first",
    String.raw`printf '%s\n' '${replies[0]}'`,
    "read second",
    String.raw`printf '%s\n' '${replies[1]}'`,
    "read third",
    String.raw`printf '%s\n' '${replies[2]}'`,
    rest,
    "",
  ];
  return script(directory, name, lines.join("\n"));
}

/** supervisor_tests `WAITS_FOR_STOP` */
export const WAITS_FOR_STOP = 'while IFS= read -r line; do case "$line" in *stop*) exit 0;; esac; done';

/** supervisor_tests `until_slot_empty` */
export async function untilSlotEmpty(supervisor: ComputerSessionSupervisor, limit: Duration.Input): Promise<void> {
  await eventually("the computer view slot to be freed", () => supervisor.active === undefined, limit);
}

/**
 * supervisor_tests `ended_records`. The Rust test reads `logs/test.jsonl`; the port keeps the
 * daemon's records in `state.logger.records`, so this is each `computer_session_ended` record as
 * the log line would hold it: its fields, with `severity` and `event` beside them.
 */
// oxlint-disable-next-line typescript/no-explicit-any -- test assertions index into arbitrary JSON, as `serde_json::Value` indexing does.
export function endedRecords(state: AppState): Array<any> {
  return state.logger.records
    .filter((record) => record.event === "computer_session_ended")
    .map((record) => ({
      ...(JSON.parse(Serde.toStringSorted(record.fields)) as object),
      severity: record.severity,
      event: record.event,
    }));
}

/**
 * supervisor_tests `viewer_helper`: a helper that stays up until stopped and logs each stop. With
 * `captureState` it reports that capture state for its own session.
 */
export function viewerHelper(directory: string, name: string, captureState: string): string {
  const stops = NodePath.join(directory, `${name}.stops`);
  const capabilities = JSON.stringify({
    id: 1,
    result: {
      protocolVersion: 1,
      control: {
        available: true,
        provider: "core-graphics-v1",
        requiresAccessibility: true,
        windowControlAvailable: false,
      },
    },
  });
  const status = (id: number, reason: string): string =>
    `{"id":${id},"result":{"status":{"state":"${captureState}","reason":"${reason}","sessionID":"%s","generation":1,"sourceID":null,"geometryRevision":0}}}`;
  const lines = [
    "#!/bin/sh",
    "read first",
    String.raw`printf '%s\n' '${capabilities}'`,
    "read second",
    String.raw`sid=$(printf '%s' "$second" | sed -n 's/.*"sessionID":"\([^"]*\)".*/\1/p')`,
    String.raw`printf '${status(2, "first_failure")}\n' "$sid"`,
    "read third",
    String.raw`printf '${status(3, "second_failure")}\n' "$sid"`,
    `while IFS= read -r line; do case "$line" in *stop*) echo "$sid" >> '${stops}'; exit 0;; esac; done`,
    "",
  ];
  return script(directory, `${name}.sh`, lines.join("\n"));
}

/** supervisor_tests `open_view`: a phone opening the host view through `create`. */
export async function openView(
  fx: Fixture,
  deviceId: string,
  requestId: string,
  extra: { readonly [key: string]: unknown } = {},
): Promise<Reply> {
  const value = {
    clientRequestId: requestId,
    conversationId: ComputerSessions.HOST_VIEW_CONVERSATION_ID,
    hostInstallationId: fx.state.hostInstallationId,
    ...extra,
  };
  assertHttpContract("startComputerSessionRequest", value);
  return reply(await fx.run(create(fx.state, device(deviceId), request(Wire.StartRequest, value))));
}

/** supervisor_tests `durable` */
export async function durable(fx: Fixture, id: string): Promise<StoredComputerSession> {
  return Option.getOrThrow(await fx.run(fx.state.store.computerSession(id)));
}

/** supervisor_tests `session_state` */
export async function sessionState(fx: Fixture, id: string): Promise<string> {
  return (await durable(fx, id)).state;
}

/** supervisor_tests `active_helper` */
export const activeHelper = (state: AppState): string | undefined => state.supervisor.active?.sessionId;

/** supervisor_tests `wait_until_control_capable` */
export async function waitUntilControlCapable(state: AppState): Promise<void> {
  await eventually("the helper to report control", () => state.supervisor.controlCapable, { seconds: 30 });
}

/** supervisor_tests `poll_as_phone`: the phone's `signal_poll` marks the viewer active on every request. */
export function pollAsPhone(supervisor: ComputerSessionSupervisor): boolean {
  const helper = supervisor.active;
  if (helper === undefined) return false;
  helper.viewerActivity.trySend(true);
  return true;
}

/**
 * supervisor_tests `start_view_without_frames`: a helper that accepts the pick (status
 * `stateName`) and then never sends a frame, started with the given clocks for a window the
 * phone polls.
 */
export async function startViewWithoutFrames(
  fx: Fixture,
  stateName: string,
  timings: ViewTimings,
): Promise<StoredComputerSession> {
  const replies = startupReplies("fake-session");
  const status = {
    state: stateName,
    sessionID: "fake-session",
    generation: 1,
    sourceID: stateName === "awaitingSource" ? null : "app:w#1",
    geometryRevision: 0,
  };
  replies[1] = JSON.stringify({ id: 2, result: { status } });
  replies[2] = JSON.stringify({ id: 3, result: { accepted: true, action: "pick", status } });
  useHelper(fx.state, startupHelper(fx.directory, "no-frame-helper", replies, WAITS_FOR_STOP));
  const create =
    stateName === "awaitingSource"
      ? session()
      : session({ sourceId: Option.some("app:w#1"), sourceKind: Option.some("window") });
  const stored = await fx.run(fx.state.store.insertComputerSession(create));
  started(await fx.run(fx.state.supervisor.startWithTimings(fx.state, stored, timings)));
  return stored;
}

/** supervisor_tests `peer_state_event` */
export function peerStateEvent(stored: StoredComputerSession, peerState: string): unknown {
  return {
    event: "signal.peerState",
    sessionID: stored.id,
    generation: stored.generation,
    peerRevision: "peer",
    state: peerState,
  };
}

/** Lines of a file, or none when it does not exist yet (`read_to_string(..).unwrap_or_default().lines()`). */
export function linesOf(path: string): ReadonlyArray<string> {
  if (!NodeFS.existsSync(path)) return [];
  return NodeFS.readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "");
}

/** `crate::platform::process_alive`: signal 0 reaches the process. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
