// @effect-diagnostics nodeBuiltinImport:off -- the browser permission prompt is a helper child process.
/**
 * The route handlers of group `computer-screens`, from crates/wonderd/src/computer_sessions.rs:
 * `window_sources`, `simulator_sources`, `ask_browser_permission`, and the remote screens
 * (`remote_streams`, `allow_remote_stream`, `decline_remote_stream`, `stop_remote_stream`,
 * `remote_stream_frame`). Each takes its extractors as arguments, as the Rust handler does.
 */
import type * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { Helper, Sessions, type State as ComputerState } from "@cupola/module-computer-sessions";
import { Http, Origins } from "@cupola/module-rpc-core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { ALL_WINDOWS, discoverSources, validSourceApp } from "./discovery.ts";
import * as Permissions from "./permissions.ts";
import type { Screens } from "./state.ts";
import type { View } from "./streams.ts";

type AppState = ComputerState.AppState;
type Device = Http.AuthenticatedDevice | undefined;
type Answer = Effect.Effect<Http.HostResponse>;

/** How long the Automation prompt may wait for the person at the Mac. */
export const BROWSER_PERMISSION_WAIT = Duration.seconds(120);

/** serde_urlencoded's words for a `u64` it cannot read (`u64::from_str`). */
function parseU64(text: string): Result.Result<bigint, string> {
  if (text === "") return Result.fail("cannot parse integer from empty string");
  if (!/^\+?[0-9]+$/.test(text) || text === "+") return Result.fail("invalid digit found in string");
  const value = BigInt(text.startsWith("+") ? text.slice(1) : text);
  return value > (1n << 64n) - 1n ? Result.fail("number too large to fit in target type") : Result.succeed(value);
}

/** serde_urlencoded's words for a `bool` (`bool::from_str`). */
function parseBool(text: string): Result.Result<boolean, string> {
  if (text === "true") return Result.succeed(true);
  if (text === "false") return Result.succeed(false);
  return Result.fail("provided string was not `true` or `false`");
}

/**
 * axum `Query<T>` for a flat struct: the pairs in order, a repeated known field refused, unknown
 * fields ignored, then the required fields that are missing.
 */
function readQuery<T extends Record<string, unknown>>(
  query: string | undefined,
  fields: { readonly [K in keyof T]: (text: string) => Result.Result<T[K], string> },
  required: ReadonlyArray<keyof T & string> = [],
): Http.Extracted<Partial<T>> {
  const found: Partial<T> = {};
  const seen = new Set<string>();
  for (const [name, text] of Http.queryPairs(query)) {
    if (!Object.hasOwn(fields, name)) continue;
    if (seen.has(name)) return Result.fail(Http.queryRejected(`duplicate field \`${name}\``));
    seen.add(name);
    const parsed = fields[name as keyof T](text);
    if (Result.isFailure(parsed)) return Result.fail(Http.queryRejected(parsed.failure));
    found[name as keyof T] = parsed.success;
  }
  for (const name of required) {
    if (!seen.has(name)) return Result.fail(Http.queryRejected(`missing field \`${name}\``));
  }
  return Result.succeed(found);
}

/** crates/wonderd/src/computer_sessions.rs WindowSourceQuery */
export interface WindowSourceQuery {
  readonly apps: string | undefined;
  readonly macDialogs: boolean;
  /** Chrome's ID for the tab an agent's Claude in Chrome tools named. */
  readonly browserTab: bigint | undefined;
}

export function windowSourceQuery(query: string | undefined): Http.Extracted<WindowSourceQuery> {
  const read = readQuery<{ apps: string; macDialogs: boolean; browserTab: bigint }>(query, {
    apps: Result.succeed,
    macDialogs: parseBool,
    browserTab: parseU64,
  });
  return Result.map(read, (found) => ({
    apps: found.apps,
    macDialogs: found.macDialogs ?? false,
    browserTab: found.browserTab,
  }));
}

/** crates/wonderd/src/computer_sessions.rs RemoteFrameQuery */
export interface RemoteFrameQuery {
  readonly after: bigint | undefined;
}

export function remoteFrameQuery(query: string | undefined): Http.Extracted<RemoteFrameQuery> {
  return Result.map(readQuery<{ after: bigint }>(query, { after: parseU64 }), (found) => ({ after: found.after }));
}

/** `owner_device(authenticated)?` as an answer. */
const withOwner = (authenticated: Device, handle: (device: Http.AuthenticatedDevice) => Answer): Answer => {
  const owner = Sessions.ownerDevice(authenticated);
  return Result.isFailure(owner) ? Effect.succeed(owner.failure) : handle(owner.success);
};

/** The answer while the Mac's dialogs are being checked. */
export const CHECKING_MAC_DIALOGS = "Checking the computer's dialogs.";

/** crates/wonderd/src/computer_sessions.rs window_sources */
export function windowSources(state: AppState, screens: Screens, authenticated: Device, query: WindowSourceQuery): Answer {
  return withOwner(authenticated, () => {
    if (query.macDialogs) {
      // A check that cannot finish says why; one still running (bounded by the watcher's
      // first-snapshot timeout) says it is checking.
      const unavailable = screens.macDialogsUnavailable();
      if (unavailable !== undefined) return Effect.succeed(Http.text(503, unavailable));
      const snapshot = screens.observeMacDialogs();
      return Effect.succeed(
        snapshot === undefined ? Http.text(503, CHECKING_MAC_DIALOGS) : Http.jsonValue(200, snapshot),
      );
    }
    let apps: ReadonlyArray<string>;
    if (query.apps === undefined) {
      apps = [ALL_WINDOWS];
    } else {
      apps = query.apps.split(",");
      if (apps.length > 8 || apps.some((app) => !validSourceApp(app))) {
        return Effect.succeed(Http.text(400, "Invalid app selection"));
      }
    }
    return discoverSources(state, screens.discovery, apps, query.browserTab);
  });
}

/**
 * crates/wonderd/src/computer_sessions.rs simulator_sources: native discovery shares one bounded
 * helper process per host; it neither starts capture nor acquires input control.
 */
export function simulatorSources(state: AppState, screens: Screens, authenticated: Device): Answer {
  return withOwner(authenticated, () => discoverSources(state, screens.discovery, [], undefined));
}

/** Starts the prompt; undefined when it could not be started. */
function spawnPrompt(state: AppState, binary: string): Effect.Effect<NodeChildProcess.ChildProcess | undefined> {
  return Effect.callback<NodeChildProcess.ChildProcess | undefined>((resume) => {
    let child: NodeChildProcess.ChildProcess;
    try {
      child = Helper.helperProcess(state.config, binary, ["--automation", "com.google.Chrome", "--ask"], {
        stdio: "ignore",
      });
    } catch {
      return resume(Effect.undefined);
    }
    child.on("error", () => resume(Effect.undefined));
    child.once("spawn", () => resume(Effect.succeed(child)));
  });
}

/** Waits for the prompt's process to end. */
const exited = (child: NodeChildProcess.ChildProcess): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    if (child.exitCode !== null || child.signalCode !== null) return resume(Effect.void);
    child.once("exit", () => resume(Effect.void));
  });

/**
 * crates/wonderd/src/computer_sessions.rs ask_browser_permission. The owner asked from the phone
 * to let Cupola read Chrome's windows: shows the macOS Automation prompt on the Mac, which only
 * the person there can answer. One prompt at a time; a second tap while it is up changes nothing.
 */
export function askBrowserPermission(state: AppState, screens: Screens, authenticated: Device): Answer {
  return withOwner(authenticated, () =>
    Effect.gen(function* () {
      const binary = state.config.platform === "macos" ? state.config.computerUseBin : undefined;
      if (binary === undefined) return Http.text(503, "Computer use is not set up");
      if (!screens.browserPermissionAsking) {
        screens.browserPermissionAsking = true;
        const child = yield* spawnPrompt(state, binary);
        if (child === undefined) {
          screens.browserPermissionAsking = false;
          return Http.text(503, "Computer use is not set up");
        }
        // The prompt waits for the person at the Mac; stop waiting after two minutes.
        yield* Effect.forkDetach(
          Effect.timeoutOption(exited(child), BROWSER_PERMISSION_WAIT).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                screens.browserPermissionAsking = false;
              }),
            ),
          ),
        );
      }
      return Http.jsonValue(202, { state: "asked" });
    }),
  );
}

/** crates/wonderd/src/computer_sessions.rs remote_streams: remote screens agents added or asked to add, oldest first. */
export function remoteStreams(screens: Screens, authenticated: Device): Answer {
  return withOwner(authenticated, () =>
    Effect.map(screens.streams.views(), (views) => Http.jsonValue(200, { streams: views.map((view) => view.wire) })),
  );
}

/** crates/wonderd/src/computer_sessions.rs stream_answer */
function streamAnswer(view: View | undefined): Http.HostResponse {
  return view === undefined
    ? Http.text(404, "This remote screen has ended.")
    : Http.jsonValue(200, { state: view.wire.state, stream: view.wire });
}

/** crates/wonderd/src/computer_sessions.rs allow_remote_stream: the agent's waiting call connects. */
export function allowRemoteStream(screens: Screens, authenticated: Device, id: string): Answer {
  return withOwner(authenticated, () => Effect.map(screens.streams.allow(id), streamAnswer));
}

/** crates/wonderd/src/computer_sessions.rs decline_remote_stream: the agent's call returns `declined`. */
export function declineRemoteStream(screens: Screens, authenticated: Device, id: string): Answer {
  return withOwner(authenticated, () => Effect.map(screens.streams.decline(id), streamAnswer));
}

/** crates/wonderd/src/computer_sessions.rs stop_remote_stream: answers once the connection is closed. */
export function stopRemoteStream(screens: Screens, authenticated: Device, id: string): Answer {
  return withOwner(authenticated, () => Effect.map(screens.streams.stop(id), streamAnswer));
}

/**
 * crates/wonderd/src/computer_sessions.rs remote_stream_frame: the latest picture as JSON like a
 * simulator screenshot, or only its sequence number when the viewer already has it (`?after=N`);
 * 404 until the first picture exists.
 */
export function remoteStreamFrame(screens: Screens, authenticated: Device, id: string, query: RemoteFrameQuery): Answer {
  return withOwner(authenticated, () =>
    Effect.map(screens.streams.frame(id), (frame) => {
      if (frame === undefined) return Http.text(404, "No picture yet.");
      if (query.after === frame.sequence) {
        return Http.jsonValue(200, { id, sequence: frame.sequence, imageBase64: null });
      }
      return Http.jsonValue(200, {
        id,
        sequence: frame.sequence,
        mimeType: "image/jpeg",
        byteCount: frame.jpeg.length,
        width: frame.width,
        height: frame.height,
        sha256: frame.sha256,
        imageBase64: Buffer.from(frame.jpeg).toString("base64"),
      });
    }),
  );
}

declare const __CUPOLA_RELEASE_VERSION__: string | undefined;

/**
 * Whether Screen Recording and Accessibility apply here: on a Mac. A host run from source (never a
 * release, which defines `__CUPOLA_RELEASE_VERSION__`) with `CUPOLA_TEST_MAC_PERMISSIONS=1` answers
 * as a Mac would, from the helper `WONDER_COMPUTER_USE_BIN` names, so the browser tests on Linux can
 * show the Mac's section (clients/chrome/tests/browser/screen-sharing.spec.ts).
 */
export function macPermissionsApply(config: ComputerState.ComputerConfigShape): boolean {
  if (config.platform === "macos") return true;
  const fromSource = typeof __CUPOLA_RELEASE_VERSION__ === "undefined" || __CUPOLA_RELEASE_VERSION__ === "";
  return fromSource && config.env["CUPOLA_TEST_MAC_PERMISSIONS"] === "1";
}

/**
 * The opener of a host that only answers as a Mac (`CUPOLA_TEST_MAC_PERMISSIONS=1` on Linux or
 * Windows): never `open`, which is another program there. It appends each pane's address to the file
 * `CUPOLA_TEST_MAC_PERMISSIONS_OPENED` names, or refuses when none is named. Undefined on a Mac.
 */
export function testOpener(config: ComputerState.ComputerConfigShape): ((url: string) => Permissions.Steps<void>) | undefined {
  if (config.platform === "macos" || !macPermissionsApply(config)) return undefined;
  const file = config.env["CUPOLA_TEST_MAC_PERMISSIONS_OPENED"];
  // eslint-disable-next-line require-yield -- runs no program.
  return function* (url: string): Permissions.Steps<void> {
    if (file === undefined || file === "") throw new Permissions.PermissionsError("System Settings opens only on a Mac.");
    NodeFS.appendFileSync(file, `${url}\n`);
  };
}

/** What the host's helper is run with: its environment, and the helper itself (permissions.ts `helperProgram`). */
const permissionsEnv = (config: ComputerState.ComputerConfigShape): Permissions.Env => ({
  ...Helper.helperEnv(config),
  WONDER_COMPUTER_USE_BIN: config.computerUseBin ?? "",
});

/** The host is what was started: "the program Cupola was started from (not Cupola.app)". */
const HOST = { subject: "Cupola" } as const;

const failure = (error: unknown): string =>
  error instanceof Permissions.PermissionsError ? error.message : "Cupola could not ask this computer for its permissions.";

/** The words for a paired device that is not on the computer asking to open System Settings there. */
export const OPEN_ON_THE_COMPUTER = "Open System Settings from Cupola on the Mac itself.";

/**
 * Whether a paired device is on the computer itself: its request arrived on the host's loopback route (the Cupola extension's sealed channel on
 * 127.0.0.1/localhost/[::1]; the router sets `matchedOrigin` to that route only for a sealed call it
 * accepted there, and a home network or relay request carries its own route instead). The same test
 * `POST /api/v1/pairing/local` makes.
 */
const atTheComputer = (caller: Http.Authority): boolean =>
  caller.matchedOrigin !== undefined && Origins.isLoopbackRouteOrigin(caller.matchedOrigin);

/**
 * `GET /api/v1/computer/permissions`: Screen Recording and Accessibility for the program macOS holds
 * responsible for this host, as `cupola permissions status --json` says them (`checkedFor`,
 * `screenRecording`, `accessibility`), with `applies: true`. When the helper cannot say, both are
 * null and `reason` says why; on a computer that is not a Mac, `applies: false` and `reason`.
 */
export function permissionsStatus(config: ComputerState.ComputerConfigShape, caller: Http.Authority): Answer {
  return withOwner(caller.device, () => {
    if (!macPermissionsApply(config)) return Effect.succeed(Http.jsonValue(200, { applies: false, reason: Permissions.NOT_A_MAC }));
    return Effect.promise(() =>
      Permissions.runAsync(Permissions.readPermissions(permissionsEnv(config), undefined, HOST)).then(
        (report) => Http.jsonValue(200, { applies: true, ...report }),
        (error: unknown) =>
          Http.jsonValue(200, { applies: true, checkedFor: null, screenRecording: null, accessibility: null, reason: failure(error) }),
      ),
    );
  });
}

/**
 * `POST /api/v1/computer/permissions/{permission}/open` (`screenRecording` or `accessibility`), for
 * a paired device on the computer only (`atTheComputer`; a phone or another computer is refused with 403;
 * the CLI calls permissions.ts itself, so the loopback capability gets 401 here as on every computer route): shows macOS's prompts for Cupola, which add it to both lists, and opens
 * System Settings at that permission's pane on the Mac, as `cupola permissions grant` does for each
 * missing one (permissions.ts `grantPermissions`). Answers what it opened and the grants as read.
 */
export function openPermission(config: ComputerState.ComputerConfigShape, screens: Screens, caller: Http.Authority, permission: string): Answer {
  return withOwner(caller.device, () => {
    if (!atTheComputer(caller)) return Effect.succeed(Http.text(403, OPEN_ON_THE_COMPUTER));
    if (!Permissions.isPermission(permission)) return Effect.succeed(Http.text(404, "No such permission."));
    if (!macPermissionsApply(config)) return Effect.succeed(Http.text(409, Permissions.NOT_A_MAC));
    return Effect.promise(() =>
      Permissions.runAsync(Permissions.grantPermissions(permissionsEnv(config), undefined, [permission], HOST, screens.openSettings)).then(
        (report) => Http.jsonValue(200, { applies: true, ...report }),
        (error: unknown) => Http.text(503, failure(error)),
      ),
    );
  });
}
