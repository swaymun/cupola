// @effect-diagnostics nodeBuiltinImport:off -- the installation id file, the host name and SHA-256 are plain Node.
/**
 * What the Rust host keeps in `AppState` for the session core, and how `main.rs` fills it at start:
 * the data folder, the owner's loopback capability, the public origin, the installation id, this
 * run's event epoch, the revocation broadcast and the sealed handshake places.
 *
 * Ported from crates/wonderd/src/main.rs and the fields of crates/wonderd/src/lib.rs AppState that
 * the ported groups read. Groups that are not ported yet appear as seams with an "off" default
 * (`RelayRoute`, `HomeRoutes`): the group's own unit provides the real one.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { Sync } from "@cupola/store";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";

/** The Cupola for Chrome extension's ID, fixed by the `key` in its manifest. crates/wonderd/src/lib.rs CUPOLA_EXTENSION_ID */
export const CUPOLA_EXTENSION_ID = "opdmahlgoaegonlapbkioboiecjngegb";

/**
 * The Chrome Web Store item's ID, which the Store assigns at the first upload. Empty until then; once
 * set, every host trusts it with no `extensionIds` setting (distribution/chrome-store/ID-PLAN.md).
 */
export const STORE_EXTENSION_ID = "";

declare const __CUPOLA_RELEASE_VERSION__: string | undefined;

/** A source checkout started as a named release (tests, a preview host); a packaged host ignores it. */
function sourceReleaseVersion(): string | undefined {
  const named = typeof process === "undefined" ? undefined : process.env["CUPOLA_SOURCE_RELEASE_VERSION"];
  return named !== undefined && /^[0-9][A-Za-z0-9.+-]{0,63}$/.test(named) ? named : undefined;
}

/**
 * The Cupola release this host is: the build's version (`WONDER_BUILD_VERSION`, e.g. `2.0.6`), which
 * every packager defines as `__CUPOLA_RELEASE_VERSION__` (distribution/macos/app/bundle.mjs,
 * cli/vite.config.ts, scripts/windows/t3-package.ts). Undefined when the host runs from a source
 * checkout: that is no release, has no place in the release feed and is never offered an update
 * (unless it was started as one, `CUPOLA_SOURCE_RELEASE_VERSION=2.0.6`).
 */
export const PACKAGED_VERSION: string | undefined =
  typeof __CUPOLA_RELEASE_VERSION__ !== "undefined" && __CUPOLA_RELEASE_VERSION__ !== "" ? __CUPOLA_RELEASE_VERSION__ : sourceReleaseVersion();

/**
 * What this host calls itself wherever a version is shown or compared (crates/wonderd/src/lib.rs
 * RELEASE_VERSION): its release's version. From source it is the Rust crate's own `0.1.0` (the Rust
 * constant without `WONDER_RELEASE_VERSION`), which the oracle's recordings hold; that is a
 * placeholder, not a release, so nothing compares it with the feed (`PACKAGED_VERSION`).
 */
export const RELEASE_VERSION: string = PACKAGED_VERSION ?? "0.1.0";

export class HostStartError extends Schema.TaggedError<HostStartError>()("HostStartError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/** crates/wonderd/src/lib.rs is_extension_id: 32 letters `a`–`p`. */
export function isExtensionId(id: string): boolean {
  return /^[a-p]{32}$/.test(id);
}

/**
 * The extension IDs a host trusts with no configuration: Cupola for Chrome's, and the Store item's
 * when `storeId` is set. An empty or malformed `storeId` adds nothing.
 */
export function builtInExtensionIds(storeId: string = STORE_EXTENSION_ID): ReadonlyArray<string> {
  return isExtensionId(storeId) && storeId !== CUPOLA_EXTENSION_ID
    ? [CUPOLA_EXTENSION_ID, storeId]
    : [CUPOLA_EXTENSION_ID];
}

/**
 * crates/wonderd/src/lib.rs extension_ids_from. The owner's extra extension IDs from
 * `WONDER_EXTENSION_IDS` (comma or whitespace separated); anything else is dropped.
 */
export function extensionIdsFrom(value: string | undefined): ReadonlyArray<string> {
  const ids: string[] = [];
  for (const id of (value ?? "").split(/[,\p{White_Space}]/u)) {
    if (isExtensionId(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** `std::env::consts::OS` for the platforms the host runs on. */
export function rustOsName(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return platform;
}

/**
 * crates/wonderd/src/lib.rs system_host_name (read once at start). The name chosen in the
 * settings (`cupola setup --name`, which the supervisor passes as `CUPOLA_HOST_NAME`) wins on every
 * system: the Rust host ignored it on macOS, so a Mac host named "LiveCheck" still called itself by
 * its ComputerName (FIX-HOST-LIVE). Otherwise as Rust: macOS asks `scutil` for the computer's name;
 * a headless host takes `WONDER_HOST_NAME`, else its hostname, else a fixed name.
 */
export function systemHostName(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): string {
  const configured = (env["CUPOLA_HOST_NAME"] ?? "").trim();
  if (configured !== "") return configured;
  if (platform === "darwin") {
    const scutil = NodeChildProcess.spawnSync("/usr/sbin/scutil", ["--get", "ComputerName"], {
      encoding: "utf8",
    });
    const name = scutil.status === 0 ? scutil.stdout.trim() : "";
    return name === "" ? "Mac" : name;
  }
  const chosen = (env["WONDER_HOST_NAME"] ?? "").trim();
  if (chosen !== "") return chosen;
  const hostname = NodeOS.hostname().trim();
  if (hostname !== "") return hostname;
  return platform === "win32" ? "Windows computer" : "Linux computer";
}

export interface HostConfigShape {
  /** `CUPOLA_DATA_DIR`, else `WONDER_DATA_DIR` (the CLI sets both to the same folder). */
  readonly dataDir: string;
  /** `WONDER_LOOPBACK_CAPABILITY`: the owner's credential on this computer. */
  readonly loopbackCapability: string;
  /** `WONDER_PUBLIC_ORIGIN`, default `https://wonder.invalid` (never a valid origin). */
  readonly publicOrigin: string;
  /** `WONDER_PUBLIC_ORIGIN_FILE`: the tunnel's status log, read on every request when set. */
  readonly publicOriginFile: string | undefined;
  readonly extensionIds: ReadonlyArray<string>;
  readonly systemHostName: string;
  /** `std::env::consts::OS`. */
  readonly platform: string;
  /** `WONDER_CODEX_BIN`, when the host was told which Codex to run. */
  readonly codexBin: string | undefined;
}

export class HostConfig extends Context.Service<HostConfig, HostConfigShape>()(
  "@cupola/module-rpc-core/state/HostConfig",
) {}

/** The Rust host's environment variables, as `main.rs` reads them. */
export function hostConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): HostConfigShape | HostStartError {
  const dataDir = [env["CUPOLA_DATA_DIR"], env["WONDER_DATA_DIR"]].find((value) => value !== undefined && value !== "");
  if (dataDir === undefined) {
    return new HostStartError({ reason: "CUPOLA_DATA_DIR is required" });
  }
  const loopbackCapability = env["WONDER_LOOPBACK_CAPABILITY"];
  if (loopbackCapability === undefined) {
    return new HostStartError({ reason: "WONDER_LOOPBACK_CAPABILITY is required" });
  }
  return {
    dataDir,
    loopbackCapability,
    publicOrigin: env["WONDER_PUBLIC_ORIGIN"] ?? "https://wonder.invalid",
    publicOriginFile: env["WONDER_PUBLIC_ORIGIN_FILE"],
    extensionIds: extensionIdsFrom(env["WONDER_EXTENSION_IDS"]),
    systemHostName: systemHostName(env),
    platform: rustOsName(),
    codexBin: env["WONDER_CODEX_BIN"],
  };
}

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** `uuid::Uuid::parse_str`, for the forms a stored id can take: hyphenated, or 32 hex digits. */
const isUuid = (value: string): boolean => UUID.test(value) || /^[0-9a-fA-F]{32}$/.test(value);

/**
 * crates/wonderd/src/main.rs persistent_host_installation_id. The id is made once and kept in
 * `host-installation-id`; a file that holds anything else stops the host, never a silent new id
 * (paired phones know the old one).
 */
export function persistentHostInstallationId(dataDir: string): Effect.Effect<string, HostStartError> {
  const path = NodePath.join(dataDir, "host-installation-id");
  const read = (): string | undefined => {
    try {
      return NodeFS.readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const stored = (value: string): string => {
    const trimmed = value.trim();
    if (!isUuid(trimmed)) throw new HostStartError({ reason: "stored host installation id is invalid" });
    return trimmed;
  };
  return Effect.try({
    try: () => {
      const existing = read();
      if (existing !== undefined) return stored(existing);
      const generated = NodeCrypto.randomUUID();
      try {
        NodeFS.writeFileSync(path, `${generated}\n`, { flag: "wx" });
        return generated;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        return stored(NodeFS.readFileSync(path, "utf8"));
      }
    },
    catch: (cause) =>
      Schema.is(HostStartError)(cause)
        ? cause
        : new HostStartError({ reason: `host installation id: ${String(cause)}` }),
  });
}

/** crates/wonderd/src/rpc/server.rs MAX_OPEN_HANDSHAKES */
export const MAX_OPEN_HANDSHAKES = 32;
/** crates/wonderd/src/rpc/server.rs MAX_HANDSHAKES_PER_SOURCE */
export const MAX_HANDSHAKES_PER_SOURCE = 4;

/** One place held by a sealed handshake; `release` returns it (Rust: `Drop for HandshakeSlot`). */
export interface HandshakeSlot {
  readonly release: () => void;
}

/** The textual form Rust's `IpAddr` would group by: an IPv4 address, or an IPv6 /64. */
function handshakeSource(client: string | undefined): string | undefined {
  if (client === undefined) return undefined;
  const text = client.trim();
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (v4 !== null) {
    const parts = v4.slice(1).map(Number);
    // `Ipv4Addr::from_str` refuses a part above 255 and one with a leading zero.
    const plain = v4.slice(1).every((part) => part === String(Number(part)));
    return plain && parts.every((part) => part <= 255) ? parts.join(".") : undefined;
  }
  const groups = ipv6Groups(text);
  return groups === undefined ? undefined : `${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}

/** `Ipv6Addr::from_str`: eight 16-bit groups, `::` once, an IPv4 tail allowed; no zone, no brackets. */
function ipv6Groups(text: string): ReadonlyArray<number> | undefined {
  if (!/^[0-9a-fA-F:.]+$/.test(text) || !text.includes(":")) return undefined;
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parse = (half: string): number[] | undefined => {
    if (half === "") return [];
    const out: number[] = [];
    const parts = half.split(":");
    for (const [index, part] of parts.entries()) {
      if (part.includes(".")) {
        const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(part);
        if (v4 === null || index !== parts.length - 1) return undefined;
        const bytes = v4.slice(1).map(Number);
        if (bytes.some((byte) => byte > 255)) return undefined;
        out.push((bytes[0]! << 8) | bytes[1]!, (bytes[2]! << 8) | bytes[3]!);
      } else if (/^[0-9a-fA-F]{1,4}$/.test(part)) {
        out.push(Number.parseInt(part, 16));
      } else {
        return undefined;
      }
    }
    return out;
  };
  const head = parse(halves[0] ?? "");
  const tail = halves.length === 2 ? parse(halves[1] ?? "") : [];
  if (head === undefined || tail === undefined) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  if (head.length + tail.length > 7) return undefined;
  return [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => 0), ...tail];
}

/**
 * crates/wonderd/src/rpc/server.rs HandshakeSlots. Room for sealed handshakes still in progress.
 * They are unauthenticated, so they are capped; one client address (an IPv6 /64), named by the
 * relay's `CF-Connecting-IP`, may hold at most `MAX_HANDSHAKES_PER_SOURCE` of the places.
 */
export class HandshakeSlots {
  #room = MAX_OPEN_HANDSHAKES;
  readonly #sources = new Map<string, number>();

  /** crates/wonderd/src/rpc/server.rs HandshakeSlots::try_acquire */
  tryAcquire(client: string | undefined): HandshakeSlot | undefined {
    const source = handshakeSource(client);
    if (source !== undefined && (this.#sources.get(source) ?? 0) >= MAX_HANDSHAKES_PER_SOURCE) {
      return undefined;
    }
    if (this.#room === 0) return undefined;
    this.#room -= 1;
    if (source !== undefined) this.#sources.set(source, (this.#sources.get(source) ?? 0) + 1);
    let held = true;
    return {
      release: () => {
        if (!held) return;
        held = false;
        this.#room += 1;
        if (source === undefined) return;
        const left = (this.#sources.get(source) ?? 1) - 1;
        if (left <= 0) this.#sources.delete(source);
        else this.#sources.set(source, left);
      },
    };
  }

  /** Places free now, for tests. */
  get available(): number {
    return this.#room;
  }
}

export interface HostStateShape {
  readonly hostInstallationId: string;
  /** This run's event epoch: SHA-256 of the start time and a fresh UUID, in hex. */
  readonly hostEpoch: string;
  /** Milliseconds since the Unix epoch at start, as text. */
  readonly startedAt: string;
  /**
   * A revoked device's id, to every connection. Rust: a `broadcast` of capacity 64, where a device
   * connection that lagged ends itself; this one is unbounded, so no connection can miss its own.
   */
  readonly revocations: PubSub.PubSub<string>;
  readonly sealedHandshakes: HandshakeSlots;
}

export class HostState extends Context.Service<HostState, HostStateShape>()(
  "@cupola/module-rpc-core/state/HostState",
) {}

/** crates/wonderd/src/main.rs: the installation id, a new event epoch (stored), the broadcasts. */
export const makeHostState = Effect.gen(function* () {
  const config = yield* HostConfig;
  const sync = yield* Sync.SyncStore;
  yield* Effect.try({
    try: () => NodeFS.mkdirSync(config.dataDir, { recursive: true }),
    catch: (cause) => new HostStartError({ reason: `data folder: ${String(cause)}` }),
  });
  const hostInstallationId = yield* persistentHostInstallationId(config.dataDir);
  const startedAt = String(yield* Clock.currentTimeMillis);
  const hostEpoch = NodeCrypto.createHash("sha256")
    .update(`${startedAt}:${NodeCrypto.randomUUID()}`, "utf8")
    .digest("hex");
  yield* sync.startEventEpoch(hostEpoch);
  const revocations = yield* PubSub.unbounded<string>();
  return HostState.of({
    hostInstallationId,
    hostEpoch,
    startedAt,
    revocations,
    sealedHandshakes: new HandshakeSlots(),
  });
});

export const layerHostState = Layer.effect(HostState, Effect.orDie(makeHostState));

/**
 * The relay route (`crates/wonderd/src/relay.rs` relay_origin): the daemon's own relay tunnel
 * while it is on. The `relay` group owns it; until that port lands nothing starts a tunnel, so the
 * default says there is none.
 */
export class RelayRoute extends Context.Service<
  RelayRoute,
  { readonly origin: Effect.Effect<Option.Option<string>> }
>()("@cupola/module-rpc-core/state/RelayRoute") {}

export const layerNoRelay = Layer.succeed(RelayRoute, RelayRoute.of({ origin: Effect.succeedNone }));

/**
 * The home network listeners (`crates/wonderd/src/lan.rs` HomeRoutes): their origins and the key
 * pin they present. The `lan` group owns them; until its listener is ported there are none.
 */
export class HomeRoutes extends Context.Service<
  HomeRoutes,
  {
    readonly origins: Effect.Effect<ReadonlyArray<string>>;
    readonly hostKeyPin: Effect.Effect<Option.Option<string>>;
  }
>()("@cupola/module-rpc-core/state/HomeRoutes") {}

export const layerNoHomeRoutes = Layer.succeed(
  HomeRoutes,
  HomeRoutes.of({ origins: Effect.succeed([]), hostKeyPin: Effect.succeedNone }),
);
