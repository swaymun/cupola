// @effect-diagnostics nodeBuiltinImport:off -- asks logind and the user manager, as the Rust host does.
/**
 * Resolve a shared desktop at launch, not at service installation. A lingering user service
 * outlives graphical logins (and their display and authentication). logind chooses the owner's
 * active local session; the user manager carries the environment imported by that desktop. Never
 * change the host's own environment, or copy provider credentials from the manager to a helper.
 *
 * Ported from crates/wonderd/src/linux_desktop.rs.
 */
import * as NodeChildProcess from "node:child_process";

import { Serde } from "@cupola/module-rpc-core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

/** An environment by name; Rust keeps a `BTreeMap`, and no caller reads its order. */
export type Environment = Readonly<Record<string, string>>;

export const SESSION_KEYS: ReadonlyArray<string> = [
  "DISPLAY",
  "XAUTHORITY",
  "WAYLAND_DISPLAY",
  "XDG_SESSION_TYPE",
  "XDG_SESSION_ID",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
];

const without = (env: Environment, names: ReadonlyArray<string>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(name)));

/** crates/wonderd/src/linux_desktop.rs replace_session */
export function replaceSession(env: Environment, active: Environment): Environment {
  return { ...without(env, SESSION_KEYS), ...active };
}

export interface RefreshOptions {
  /** Where `loginctl` and `busctl` are looked up; the host's own `PATH` when left out. */
  readonly path?: string;
  /** The owner's user id; this process's when left out. */
  readonly uid?: string;
}

/**
 * crates/wonderd/src/linux_desktop.rs output: a command's standard output when it succeeded and
 * wrote at most 256 KiB of UTF-8; the command is ended when the wait is given up.
 */
function output(program: string, args: ReadonlyArray<string>, path: string | undefined): Effect.Effect<string | undefined> {
  return Effect.callback<string | undefined>((resume) => {
    const child = NodeChildProcess.execFile(
      program,
      [...args],
      {
        encoding: "buffer",
        maxBuffer: 256 * 1024,
        env: { ...process.env, ...(path === undefined ? {} : { PATH: path }) },
      },
      (error, stdout) => {
        if (error !== null) return resume(Effect.undefined);
        const text = stdout.toString("utf8");
        resume(Effect.succeed(Buffer.from(text, "utf8").equals(stdout) ? text : undefined));
      },
    );
    child.stdin?.end();
    return Effect.sync(() => void child.kill("SIGKILL"));
  });
}

/** crates/wonderd/src/linux_desktop.rs properties: `Name=value` lines. */
export function properties(text: string): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at >= 0) found.set(line.slice(0, at), line.slice(at + 1));
  }
  return found;
}

/** crates/wonderd/src/linux_desktop.rs session_environment */
export function sessionEnvironment(
  uid: string,
  id: string,
  session: ReadonlyMap<string, string>,
  manager: ReadonlyMap<string, string>,
): Environment {
  const env: Record<string, string> = {};
  if (
    session.get("User") !== uid ||
    session.get("Active") !== "yes" ||
    session.get("Remote") !== "no" ||
    session.get("Class") !== "user"
  ) {
    return env;
  }
  const kind = session.get("Type") ?? "";
  if (kind !== "x11" && kind !== "wayland") return env;
  env["XDG_SESSION_TYPE"] = kind;
  env["XDG_SESSION_ID"] = id;
  env["XDG_RUNTIME_DIR"] = `/run/user/${uid}`;
  env["DBUS_SESSION_BUS_ADDRESS"] = `unix:path=/run/user/${uid}/bus`;
  if (kind === "x11") {
    // Some login managers register the session before assigning its X address, so logind's
    // optional Display stays empty. Xsession imports the address and cookie into the user manager
    // once the server is ready.
    const display = session.get("Display") || manager.get("DISPLAY") || "";
    if (display.startsWith(":")) {
      env["DISPLAY"] = display;
      // Only take a cookie from the manager for this display. Wayland's stale Xwayland authority
      // and WAYLAND_DISPLAY must not survive.
      const authority = manager.get("XAUTHORITY");
      if (manager.get("DISPLAY") === display && authority !== undefined && authority !== "") {
        env["XAUTHORITY"] = authority;
      }
    }
  } else {
    const display = manager.get("WAYLAND_DISPLAY");
    if (display !== undefined && display !== "") env["WAYLAND_DISPLAY"] = display;
  }
  // Wayland intentionally has no DISPLAY: Xwayland is only a partial desktop.
  return env;
}

/** crates/wonderd/src/linux_desktop.rs active_environment: undefined when logind or the manager cannot be asked. */
const activeEnvironment = Effect.fn("linuxDesktop.activeEnvironment")(function* (options: RefreshOptions) {
  const uid = options.uid ?? String(process.getuid?.() ?? "");
  const display = ["show-user", uid, "--property=Display", "--value"];
  const first = yield* output("loginctl", display, options.path);
  if (first === undefined) return undefined;
  const id = first.trim();
  // A user manager can run before login and after logout. Its imported environment may still
  // name the previous desktop at both boundaries.
  if (id === "") return {} as Environment;
  const session = yield* output(
    "loginctl",
    [
      "show-session",
      id,
      "--property=User",
      "--property=Active",
      "--property=Remote",
      "--property=Type",
      "--property=Class",
      "--property=Display",
    ],
    options.path,
  );
  if (session === undefined) return undefined;
  // Read the manager's raw string array, not show-environment's shell quoting.
  const managerText = yield* output(
    "busctl",
    [
      "--user",
      "--json=short",
      "get-property",
      "org.freedesktop.systemd1",
      "/org/freedesktop/systemd1",
      "org.freedesktop.systemd1.Manager",
      "Environment",
    ],
    options.path,
  );
  if (managerText === undefined) return undefined;
  const parsed = Serde.parse(managerText);
  if (Result.isFailure(parsed)) return undefined;
  const value = parsed.success;
  const data =
    value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Serde.Float)
      ? (value as { readonly [key: string]: Serde.Value })["data"]
      : undefined;
  if (!Array.isArray(data)) return undefined;
  const manager = properties(
    (data as ReadonlyArray<Serde.Value>).filter((entry): entry is string => typeof entry === "string").join("\n"),
  );
  // A logout or switch during the waits must not apply the old session.
  const still = yield* output("loginctl", display, options.path);
  if (still === undefined) return undefined;
  if (still.trim() !== id) return {} as Environment;
  return sessionEnvironment(uid, id, properties(session), manager);
});

/**
 * crates/wonderd/src/linux_desktop.rs refresh. The environment a helper is launched from, with
 * the owner's current graphical login. No refresh for Cupola's private Xvfb: it has its own
 * display and cookie.
 */
export function refresh(env: Environment, options: RefreshOptions = {}): Effect.Effect<Environment> {
  const display = env["WONDER_COMPUTER_DISPLAY"];
  if (display === undefined || !display.startsWith(":")) return Effect.succeed(env);
  return Effect.map(Effect.timeoutOption(activeEnvironment(options), Duration.seconds(2)), (found) => {
    const active = Option.getOrUndefined(found);
    if (active !== undefined && Object.keys(active).length > 0) return replaceSession(env, active);
    // No usable graphical login also includes a successful but empty logind lookup. The display
    // and cookie belong to the owner's explicit WONDER_COMPUTER_DISPLAY choice, so they stay in
    // that case, just as when logind is unavailable. Only the markers of a saved login go: a
    // retry must not treat a leftover Wayland or x11 login as the current desktop after logout.
    const kind = env["XDG_SESSION_TYPE"];
    const graphical = kind === "wayland" || kind === "x11";
    return without(env, [...(graphical ? ["XDG_SESSION_TYPE"] : []), "XDG_SESSION_ID", "WAYLAND_DISPLAY"]);
  });
}
