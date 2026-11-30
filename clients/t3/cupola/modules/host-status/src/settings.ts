// @effect-diagnostics nodeBuiltinImport:off -- Settings runs Cupola's own CLI, the same code as `cupola setup` and `cupola status --check`.
/**
 * Settings for this computer, for Cupola for Chrome's Settings (docs/cupola-settings-map.md): every
 * `cupola setup` setting and `cupola status --check`, through the host's authenticated routes. The
 * host runs Cupola's CLI for each (`CUPOLA_CLI`, which the supervisor sets), so Settings and the
 * terminal share one `setup`, one set of checks and one way to open macOS's settings:
 *
 * | Route | Runs | Answer |
 * | --- | --- | --- |
 * | `GET /api/v1/host/settings` | `cupola __host-settings` | the settings and how they stand (cli/src/hostSettings.ts `HostSettings`) |
 * | `PUT /api/v1/host/settings` | `cupola __host-settings apply ID <setup flags>`, detached | `202 {id, state: "applying"}`; the record shows in `lastChange` |
 * | `GET /api/v1/host/checks` | `cupola status --check --json` | `{ok, checks: [{id, status, summary, fix, action}]}` |
 * | `POST /api/v1/host/checks/fix` | `{"action": "permissions"}`: `cupola permissions grant --json` | `{opened}` |
 * | `PUT /api/v1/host/relay` | `{"allowed": bool}`: `cupola relay on\|off --json` | the relay's view, as `GET /api/v1/relay` |
 *
 * A change may restart this host (a changed setting, the login service), so it runs detached: in
 * its own systemd scope when this host runs under systemd, so stopping the service does not stop
 * it. Only the owner at the computer may use these (`atComputer.ts`).
 */
import * as NodeChild from "node:child_process";
import * as NodeCrypto from "node:crypto";

import { Decode, Http, Router } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { atComputer, NOT_AT_COMPUTER } from "./atComputer.ts";

export type Env = Readonly<Record<string, string | undefined>>;

/** What a change from Settings may set: `cupola setup`'s settings, with the login service both ways. */
export const SettingsChangeRequest = Decode.strict({
  name: Decode.option(Schema.String),
  tunnel: Decode.option(Schema.Literals(["tailscale", "none"])),
  origin: Decode.option(Schema.String),
  httpsPort: Decode.option(Schema.Number),
  computer: Decode.option(Schema.Boolean),
  lan: Decode.option(Schema.Literals(["on", "off"])),
  lanPort: Decode.option(Schema.Number),
  autostart: Decode.option(Schema.Boolean),
});
export type SettingsChangeRequest = Schema.Schema.Type<typeof SettingsChangeRequest>;

const FixRequest = Decode.strict({ action: Schema.Literals(["permissions"]) });
const RelayRequest = Decode.strict({ allowed: Schema.Boolean });

/** The CLI's `--json` refusal (`{error: {message}}`) as plain words, else undefined. */
const refusalOf = (value: unknown): string | undefined => {
  const error = (value as Fields | null)?.["error"] as Fields | undefined;
  if (error === undefined) return undefined;
  return typeof error["message"] === "string" ? error["message"] : "Cupola on the computer refused this.";
};

/** When this host was started without its CLI (a test's bare server): Settings says so instead of guessing. */
export const NO_CLI = "This Cupola was started without its settings tool, so its settings can't be changed here. Use `cupola setup` on the computer.";

const port = (value: number | undefined): boolean => value === undefined || (Number.isInteger(value) && value >= 1 && value <= 65535);

/**
 * The `cupola setup` flags for a change, or the plain sentence that refuses it. `setup` checks them
 * again; these are the refusals Settings can say without a round trip.
 */
export function setupFlags(change: SettingsChangeRequest): Array<string> | string {
  const flags: Array<string> = [];
  if (change.name !== undefined) {
    const name = change.name.trim();
    if (name === "" || [...name].length > 64 || /\p{Cc}/u.test(name)) return "Keep the name to 1 to 64 characters on one line.";
    flags.push("--name", name);
  }
  if (change.tunnel !== undefined) flags.push("--tunnel", change.tunnel);
  if (change.origin !== undefined) {
    if (!/^https:\/\/[^\s/]+\/?$/.test(change.origin)) return "Enter the address as https://name.example.com.";
    flags.push("--origin", change.origin);
  }
  if (change.tunnel === "none" && change.origin === undefined) return "Enter the https address devices use.";
  if (!port(change.httpsPort) || !port(change.lanPort)) return "A port is a whole number from 1 to 65535.";
  if (change.httpsPort !== undefined) flags.push("--https-port", String(change.httpsPort));
  if (change.computer !== undefined) flags.push(change.computer ? "--computer" : "--no-computer");
  if (change.lanPort !== undefined && change.lan !== "on") return "Choose a port for same Wi-Fi connections when you turn them on.";
  if (change.lan !== undefined) flags.push("--lan", change.lan);
  if (change.lanPort !== undefined) flags.push("--lan-port", String(change.lanPort));
  if (change.autostart !== undefined) flags.push(change.autostart ? "--autostart" : "--no-autostart");
  if (flags.length === 0) return "Nothing to change.";
  return flags;
}

/** `CUPOLA_CLI`: the supervisor's `[node, cli]`. */
export function cliCommand(env: Env): ReadonlyArray<string> | undefined {
  try {
    const parsed: unknown = JSON.parse(env["CUPOLA_CLI"] ?? "");
    return Array.isArray(parsed) && parsed.length >= 2 && parsed.every((part) => typeof part === "string" && part !== "") ? (parsed as Array<string>) : undefined;
  } catch {
    return undefined;
  }
}

/** Runs the CLI and reads its one JSON answer (stdout), whatever its exit code says. */
function runJson(cli: ReadonlyArray<string>, args: ReadonlyArray<string>, env: Env): Promise<unknown> {
  return new Promise((resolve, reject) => {
    NodeChild.execFile(
      cli[0]!,
      [...cli.slice(1), ...args],
      { env: { ...env }, timeout: 60_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        const line = stdout.trim().split("\n").at(-1) ?? "";
        try {
          resolve(JSON.parse(line));
        } catch {
          reject(error ?? new Error("Cupola's settings tool gave no answer."));
        }
      },
    );
  });
}

/** An environment variable name systemd accepts. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Starts the CLI so it outlives this host: detached, and under systemd (`INVOCATION_ID`: a service
 * runs this host) in its own scope, since stopping the service stops every process in its group.
 */
export function startDetached(cli: ReadonlyArray<string>, args: ReadonlyArray<string>, env: Env, platform: NodeJS.Platform = process.platform): Promise<void> {
  let program = cli[0]!;
  let argv = [...cli.slice(1), ...args];
  const clean = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  if (platform === "linux" && (env["INVOCATION_ID"] ?? "") !== "") {
    const setenv = Object.entries(clean)
      .filter(([name]) => ENV_NAME.test(name) && name !== "INVOCATION_ID")
      .map(([name, value]) => `--setenv=${name}=${value}`);
    argv = ["--user", "--scope", "--quiet", "--collect", ...setenv, "--", program, ...argv];
    program = "systemd-run";
  }
  return new Promise((resolve, reject) => {
    const child = NodeChild.spawn(program, argv, { env: clean, stdio: "ignore", detached: true, windowsHide: true });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

/** One check of `cupola status --check`, as Settings shows it. */
export interface SettingsCheck {
  readonly id: string;
  readonly status: "ok" | "warning" | "failed" | "unavailable";
  readonly summary: string;
  /** What to do in plain words; never a command where `action` is a button. */
  readonly fix: string | null;
  /** The fix as a button: a change of a setting, or opening macOS's settings. */
  readonly action: { readonly kind: "autostart" | "permissions"; readonly label: string } | null;
}

const NEEDS_PERSON = /^Needs the person: /;

/**
 * A check of `cupola status --check` for Settings: where the fix is a button, the button and words
 * without a command; where it is not, the CLI's own instruction (the person's part without its
 * "Needs the person" label, which is for agents).
 */
export function settingsCheck(check: { readonly id: string; readonly status: SettingsCheck["status"]; readonly summary: string; readonly fix: string | null }): SettingsCheck {
  const base = { id: check.id, status: check.status, summary: check.summary, fix: check.fix?.replace(NEEDS_PERSON, "") ?? null, action: null };
  if (check.status === "ok") {
    // "Same Wi-Fi connections are off (`cupola setup --lan on` turns them on)": the switch is in Phones and browsers.
    return check.id === "home-network" ? { ...base, summary: check.summary.replace(/ \(`cupola setup --lan on` turns them on\)$/, "") } : base;
  }
  switch (check.id) {
    case "service":
      return { ...base, summary: "Cupola doesn't start by itself after this computer restarts", fix: "Turn on Start Cupola when you sign in, so it is ready after a restart.", action: { kind: "autostart", label: "Start when I sign in" } };
    case "computer-screen-recording":
    case "computer-accessibility":
      return { ...base, fix: "Allow Cupola in System Settings → Privacy & Security on the computer.", action: { kind: "permissions", label: "Open System Settings" } };
    case "providers":
      return { ...base, fix: base.fix?.replace(/, then run `cupola status --check` again\.$/, ", then check again.") ?? null };
    default:
      return base;
  }
}

type Fields = Readonly<Record<string, unknown>>;

function checksFrom(answer: unknown): { readonly ok: boolean; readonly checks: ReadonlyArray<SettingsCheck> } | undefined {
  const checks = (answer as Fields | null)?.["checks"];
  if (!Array.isArray(checks)) return undefined;
  const shown = checks.flatMap((entry: Fields) =>
    typeof entry?.["id"] === "string" && typeof entry["summary"] === "string" && ["ok", "warning", "failed", "unavailable"].includes(entry["status"] as string)
      ? [settingsCheck({ id: entry["id"], status: entry["status"] as SettingsCheck["status"], summary: entry["summary"], fix: typeof entry["fix"] === "string" ? entry["fix"] : null })]
      : [],
  );
  return { ok: shown.every((check) => check.status !== "failed"), checks: shown };
}

const NO_STORE: Http.HeaderList = [["cache-control", "no-store"]];
const encoder = new TextEncoder();
/** A JSON answer as the CLI wrote it (already plain JSON), never cached. */
const answer = (status: number, value: unknown): Http.HostResponse => ({
  status,
  headers: [["content-type", "application/json"], ...NO_STORE],
  body: encoder.encode(JSON.stringify(value)),
});
const failure = (error: unknown): Http.HostResponse =>
  Http.text(503, `Cupola couldn't read this computer's settings: ${error instanceof Error ? error.message : String(error)}`);

const routes = Effect.fn("settings.routes")(function* (env: Env) {
    const router = yield* Router.HostRouter;
    const cli = cliCommand(env);
    /** Every route: the owner at the computer, and a host that has its CLI. */
    const guarded =
      (handler: (context: Router.RouteContext, cli: ReadonlyArray<string>) => Effect.Effect<Http.HostResponse>): Router.Handler =>
      (context) => {
        if (!atComputer(context.authority)) return Effect.succeed(Http.text(403, NOT_AT_COMPUTER));
        // 501, not 503: asking again will not help, so Settings offers no Try again.
        if (cli === undefined) return Effect.succeed(Http.text(501, NO_CLI));
        return handler(context, cli);
      };

    yield* router.add({
      method: "GET",
      path: "/api/v1/host/settings",
      handler: guarded((_, cli) =>
        Effect.promise(() =>
          runJson(cli, ["__host-settings"], env).then(
            (settings) => answer(200, settings),
            failure,
          ),
        ),
      ),
    });

    yield* router.add({
      method: "PUT",
      path: "/api/v1/host/settings",
      handler: guarded(({ request }, cli) => {
        const body = Http.jsonBody(request, SettingsChangeRequest);
        if (Result.isFailure(body)) return Effect.succeed(body.failure);
        const flags = setupFlags(body.success);
        if (typeof flags === "string") return Effect.succeed(Http.text(400, flags));
        const id = NodeCrypto.randomUUID();
        return Effect.promise(() =>
          startDetached(cli, ["__host-settings", "apply", id, ...flags], env).then(
            () => Http.json(202, { id, state: "applying" }, NO_STORE),
            (error: unknown) => Http.text(503, `The change could not be started: ${error instanceof Error ? error.message : String(error)}`),
          ),
        );
      }),
    });

    yield* router.add({
      method: "GET",
      path: "/api/v1/host/checks",
      handler: guarded((_, cli) =>
        Effect.promise(() =>
          runJson(cli, ["status", "--check", "--json"], env).then((status) => {
            const checks = checksFrom(status);
            return checks === undefined ? failure(new Error("the checks did not answer")) : answer(200, checks);
          }, failure),
        ),
      ),
    });

    // `cupola relay on|off`: the relay's own settings route answers the loopback capability only.
    yield* router.add({
      method: "PUT",
      path: "/api/v1/host/relay",
      handler: guarded(({ request }, cli) => {
        const body = Http.jsonBody(request, RelayRequest);
        if (Result.isFailure(body)) return Effect.succeed(body.failure);
        return Effect.promise(() =>
          runJson(cli, ["relay", body.success.allowed ? "on" : "off", "--json"], env).then((shown) => {
            const refused = refusalOf(shown);
            return refused === undefined ? answer(200, shown) : Http.text(409, refused);
          }, failure),
        );
      }),
    });

    yield* router.add({
      method: "POST",
      path: "/api/v1/host/checks/fix",
      handler: guarded(({ request }, cli) => {
        const body = Http.jsonBody(request, FixRequest);
        if (Result.isFailure(body)) return Effect.succeed(body.failure);
        return Effect.promise(() =>
          runJson(cli, ["permissions", "grant", "--json"], env).then((granted) => {
            const refused = refusalOf(granted);
            return refused === undefined ? answer(200, { opened: (granted as Fields)["opened"] ?? [] }) : Http.text(409, refused);
          }, failure),
        );
      }),
    });
});

export const layerWith = (env: Env) => Layer.effectDiscard(routes(env));
export const layer = Layer.unwrap(Effect.sync(() => layerWith(process.env)));
