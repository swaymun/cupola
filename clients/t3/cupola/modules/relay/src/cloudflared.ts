// @effect-diagnostics nodeBuiltinImport:off -- the downloaded binary, its folders and the `tar` and version children are plain Node.
/**
 * The relay's own `cloudflared`: a pinned release that the host downloads into Cupola's data folder
 * after the owner agrees, checks against its SHA-256 and activates by rename.
 *
 * The approach, the pinned version and the release table (download URLs and checksums) are from T3
 * Code v0.1.9 (github.com/pingdotgg/t3code, commit 24e77473ecf41bc1f7142529c7911c1c1aae1d76,
 * `packages/shared/src/relayClient.ts`), MIT License, Copyright (c) 2026 T3 Tools Inc.; see
 * THIRD_PARTY_NOTICES.md. Only the connector download is taken: T3's hosted relay, sign-in and
 * telemetry are not.
 *
 * Differences from T3's: the lookup order is `WONDER_CLOUDFLARED`, then Cupola's managed copy, then
 * `PATH` and the package folders (as before); a `cloudflared` the owner installed is used at any
 * version (the Rust host never checked one); one host owns a data folder, so the install lock is a
 * semaphore in the process, not a lock folder; the download is capped at `MAX_DOWNLOAD_BYTES`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

/** The release Cupola downloads (T3 v0.1.9's `CLOUDFLARED_VERSION`). */
export const PINNED_VERSION = "2026.10.4";

/** One release file: where it is, its SHA-256 (hex) and whether it is the bare binary or a `.tgz` holding it. */
export interface ReleaseAsset {
  readonly url: string;
  readonly sha256: string;
  readonly archive: "binary" | "tgz";
}

const RELEASE = `https://github.com/cloudflare/cloudflared/releases/download/${PINNED_VERSION}`;

/** T3 v0.1.9 `CLOUDFLARED_RELEASE_ASSETS`, keyed by Node's `process.platform`-`process.arch`. */
export const RELEASE_ASSETS: Readonly<Record<string, ReleaseAsset>> = {
  "darwin-arm64": {
    url: `${RELEASE}/cloudflared-darwin-arm64.tgz`,
    sha256: "68b6bc4080ac1330234db2a9002d07f98b000537a1bd531a687b660d4160fa7f",
    archive: "tgz",
  },
  "darwin-x64": {
    url: `${RELEASE}/cloudflared-darwin-amd64.tgz`,
    sha256: "f11fbef4207d715892331917dafd437f032cf4b7137ed64dea3008338c1c613d",
    archive: "tgz",
  },
  "linux-arm64": {
    url: `${RELEASE}/cloudflared-linux-arm64`,
    sha256: "2b7203b4fb0ba28a0c1e12f8855ce2c25f76d266a8d5edafac5540b6812acff6",
    archive: "binary",
  },
  "linux-x64": {
    url: `${RELEASE}/cloudflared-linux-amd64`,
    sha256: "ae5e8add7884b0531d66bbca4570d1de491ff6da51e4ebe7eb160cdf241d9e42",
    archive: "binary",
  },
  "win32-x64": {
    url: `${RELEASE}/cloudflared-windows-amd64.exe`,
    sha256: "411b16d40c8d872243efeb52c550053d00af0a8a97fbb32e730fb8aba429eaa8",
    archive: "binary",
  },
  // Cloudflare publishes no Windows ARM64 build; Windows 11 on ARM runs the x64 one under emulation.
  "win32-arm64": {
    url: `${RELEASE}/cloudflared-windows-amd64.exe`,
    sha256: "411b16d40c8d872243efeb52c550053d00af0a8a97fbb32e730fb8aba429eaa8",
    archive: "binary",
  },
};

/** The release for this OS and processor, or undefined where Cloudflare publishes none. */
export const releaseAsset = (platform: string, arch: string): ReleaseAsset | undefined => RELEASE_ASSETS[`${platform}-${arch}`];

/** `cloudflared` or, on Windows, `cloudflared.exe`. */
export const executableName = (platform: string): string => (platform === "win32" ? "cloudflared.exe" : "cloudflared");

/** Where the host keeps managed releases: `<data>/tools/cloudflared/<version>/<platform>-<arch>/`. */
export const managedRoot = (dataDir: string): string => NodePath.join(dataDir, "tools", "cloudflared");

const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 600_000;
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const RENAME_RETRIES = 40;
const RENAME_RETRY_MS = 250;

const VERSION_PATTERN = /\b(\d{4})\.(\d{1,2})\.(\d+)\b/u;

/** T3 `parseCloudflaredVersionOutput`: `2026.10.4` from `cloudflared version 2026.10.4 (built …)`. */
export function parseVersion(text: string): string | undefined {
  const match = VERSION_PATTERN.exec(text);
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])].join(".");
}

/** T3 `compareCloudflaredVersions` */
export function compareVersions(left: string, right: string): number {
  const parts = (value: string) => (parseVersion(value) ?? "0.0.0").split(".").map(Number);
  const [a, b] = [parts(left), parts(right)];
  return a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
}

/** Why an install did not happen; `message` is plain words for the owner. */
export class InstallError extends Schema.TaggedError<InstallError>()("InstallError", {
  reason: Schema.Literals(["download_failed", "invalid_checksum", "unsupported_platform", "validation_failed", "write_failed"]),
  message: Schema.String,
}) {}

const isInstallError = Schema.is(InstallError);

/** `run()`, with a throw becoming an `InstallError` of `reason` whose message is `what: <the error>`. */
const attempt = <A>(reason: InstallError["reason"], what: string, run: () => A): Effect.Effect<A, InstallError> =>
  Effect.try({ try: run, catch: (cause) => new InstallError({ reason, message: `${what}: ${messageOf(cause)}` }) });

/** A `cloudflared` the relay can run, and where it came from. */
export interface Found {
  readonly path: string;
  /** `override`: `WONDER_CLOUDFLARED`; `managed`: downloaded by Cupola; `path`: installed by the owner. */
  readonly source: "override" | "managed" | "path";
  /** The release, for a managed copy (its folder's name); undefined otherwise. */
  readonly version: string | undefined;
}

function isExecutable(path: string, platform: string): boolean {
  try {
    const stat = NodeFs.statSync(path);
    return stat.isFile() && (platform === "win32" || (stat.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/** Runs `command args` and resolves its exit code and output; a child that does not end in `timeoutMs` is killed. */
function runChild(
  command: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
): Effect.Effect<{ readonly code: number | null; readonly stdout: string }> {
  return Effect.callback((resume) => {
    let stdout = "";
    const child = NodeChildProcess.spawn(command, [...args], { stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, killSignal: "SIGKILL" });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < 65_536) stdout += chunk;
    });
    child.stderr.resume();
    child.once("error", () => resume(Effect.succeed({ code: null, stdout })));
    child.once("close", (code) => resume(Effect.succeed({ code, stdout })));
    return Effect.sync(() => {
      child.kill("SIGKILL");
    });
  });
}

/** What the host knows about `cloudflared` for the relay. */
export interface Installer {
  /** The pinned release for this computer, or undefined where Cloudflare publishes none. */
  readonly asset: ReleaseAsset | undefined;
  /** The newest managed copy not newer than the pin (a newer one may belong to a newer Cupola). */
  readonly managed: () => Found | undefined;
  /**
   * Downloads the pinned release, checks its SHA-256, runs `cloudflared version` to confirm the
   * release and renames it into place. A pinned copy already in place is returned as it is.
   */
  readonly install: Effect.Effect<Found, InstallError>;
  /** Removes managed releases older than the pin except the newest of them (T3 `pruneManagedVersions`). */
  readonly prune: Effect.Effect<void>;
  /** Whether an install runs now, and why the last one failed (cleared by the next attempt). */
  readonly progress: () => { readonly installing: boolean; readonly failure: InstallError | undefined };
}

export interface InstallerOptions {
  readonly dataDir: string;
  readonly platform: string;
  readonly arch: string;
  readonly asset: ReleaseAsset | undefined;
}

/** T3 `makeCloudflaredRelayClient`, for one data folder. */
export const makeInstaller = Effect.fn("cloudflared.makeInstaller")(function* (options: InstallerOptions) {
  const { dataDir, platform, arch, asset } = options;
  const semaphore = yield* Semaphore.make(1);
  const root = managedRoot(dataDir);
  const name = executableName(platform);
  const pathFor = (version: string) => NodePath.join(root, version, `${platform}-${arch}`, name);
  const pinnedPath = pathFor(PINNED_VERSION);
  const fail = (reason: InstallError["reason"], message: string) => new InstallError({ reason, message });

  /** Managed releases older than the pin, newest first. */
  const olderVersions = (): ReadonlyArray<string> => {
    let entries: ReadonlyArray<string>;
    try {
      entries = NodeFs.readdirSync(root);
    } catch {
      return [];
    }
    return entries
      .filter((entry) => /^\d{4}\.\d{1,2}\.\d+$/.test(entry) && compareVersions(entry, PINNED_VERSION) < 0)
      .sort((left, right) => compareVersions(right, left));
  };

  const managed = (): Found | undefined => {
    for (const version of [PINNED_VERSION, ...olderVersions()]) {
      const path = pathFor(version);
      if (isExecutable(path, platform)) return { path, source: "managed", version };
    }
    return undefined;
  };

  const download = Effect.fn("cloudflared.download")(function* (release: ReleaseAsset) {
    const bytes = yield* Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const response = yield* http.execute(HttpClientRequest.get(release.url));
      if (response.status !== 200) return yield* fail("download_failed", `the download answered HTTP ${response.status}`);
      const length = Number(response.headers["content-length"] ?? "0");
      if (length > MAX_DOWNLOAD_BYTES) return yield* fail("download_failed", "the download is larger than expected");
      const body = new Uint8Array(yield* response.arrayBuffer);
      if (body.length > MAX_DOWNLOAD_BYTES) return yield* fail("download_failed", "the download is larger than expected");
      return body;
    }).pipe(
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provide(FetchHttpClient.layer),
      Effect.timeoutOrElse({
        duration: DOWNLOAD_TIMEOUT_MS,
        orElse: () => Effect.fail(fail("download_failed", "the download took longer than 10 minutes")),
      }),
      Effect.mapError((cause) =>
        isInstallError(cause) ? cause : fail("download_failed", "Cloudflare's download could not be reached"),
      ),
    );
    const checksum = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
    if (checksum !== release.sha256.toLowerCase()) {
      return yield* fail("invalid_checksum", "the download does not match the checksum Cupola expects, so it was not installed");
    }
    return bytes;
  });

  /** Renames, retrying while Windows holds the file (a scanner, or the old connector starting). */
  const rename = (from: string, to: string): Effect.Effect<void, InstallError> =>
    attempt("write_failed", "the download could not be put in place", () => NodeFs.renameSync(from, to)).pipe(
      Effect.retry({
        times: RENAME_RETRIES,
        schedule: Schedule.spaced(RENAME_RETRY_MS),
        while: (error) => platform === "win32" && /\b(EPERM|EBUSY|EACCES)\b/.test(error.message),
      }),
    );

  const installLocked = Effect.fn("cloudflared.install")(function* () {
    if (isExecutable(pinnedPath, platform)) return { path: pinnedPath, source: "managed", version: PINNED_VERSION } satisfies Found;
    if (asset === undefined) {
      return yield* fail("unsupported_platform", `Cloudflare publishes no cloudflared for ${platform}-${arch}`);
    }
    const folder = NodePath.dirname(pinnedPath);
    const staging = yield* attempt("write_failed", "Cupola's tools folder could not be written", () => {
      NodeFs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      return NodeFs.mkdtempSync(NodePath.join(folder, ".install-"));
    });
    return yield* Effect.gen(function* () {
      const bytes = yield* download(asset);
      const executable = NodePath.join(staging, name);
      yield* attempt("write_failed", "the download could not be saved", () =>
        NodeFs.writeFileSync(asset.archive === "tgz" ? NodePath.join(staging, "cloudflared.tgz") : executable, bytes, { mode: 0o600 }),
      );
      if (asset.archive === "tgz") {
        const extracted = yield* runChild("tar", ["-xzf", NodePath.join(staging, "cloudflared.tgz"), "-C", staging], VERSION_PROBE_TIMEOUT_MS * 6);
        if (extracted.code !== 0 || !NodeFs.existsSync(executable)) return yield* fail("write_failed", "the download could not be unpacked");
      }
      if (platform !== "win32") {
        yield* attempt("write_failed", "the download could not be made runnable", () => NodeFs.chmodSync(executable, 0o755));
      }
      // A mislabeled file would otherwise be downloaded again at every start.
      const probed = yield* runChild(executable, ["version"], VERSION_PROBE_TIMEOUT_MS);
      const version = probed.code === 0 ? parseVersion(probed.stdout) : undefined;
      if (version !== PINNED_VERSION) {
        return yield* fail(
          "validation_failed",
          version === undefined ? "the downloaded cloudflared did not run" : `the downloaded cloudflared is version ${version}, not ${PINNED_VERSION}`,
        );
      }
      // Into place by rename: a connector already running from the old file keeps it open.
      yield* rename(executable, pinnedPath);
      return { path: pinnedPath, source: "managed", version: PINNED_VERSION } satisfies Found;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          NodeFs.rmSync(staging, { recursive: true, force: true });
        }),
      ),
    );
  });

  // The newest older release stays, for a rollback to a Cupola that pinned it.
  const prune = Effect.suspend(() =>
    Effect.forEach(olderVersions().slice(1), (version) =>
      Effect.try({
        try: () => NodeFs.rmSync(NodePath.join(root, version), { recursive: true, force: true }),
        catch: messageOf,
      }).pipe(
        // Windows cannot remove a connector another process still runs; the next prune tries again.
        Effect.catch((error) => Effect.logDebug("relay_cloudflared_prune_failed").pipe(Effect.annotateLogs({ version, error }))),
      ),
    { discard: true }),
  );

  let installing = 0;
  let failure: InstallError | undefined;
  const install = Effect.suspend(() => {
    installing += 1;
    failure = undefined;
    return semaphore.withPermits(1)(installLocked()).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => {
          failure = error;
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          installing -= 1;
        }),
      ),
    );
  });
  const installer: Installer = { asset, managed, install, prune, progress: () => ({ installing: installing > 0, failure }) };
  return installer;
});

/** The owner's answer to "download cloudflared?", kept in the data folder (`relay-cloudflared.json`, 0600). */
export type Answer = "install" | "decline";

export const ANSWER_FILE = "relay-cloudflared.json";

export function readAnswer(dataDir: string): Answer | undefined {
  try {
    const parsed: unknown = JSON.parse(NodeFs.readFileSync(NodePath.join(dataDir, ANSWER_FILE), "utf8"));
    const answer = typeof parsed === "object" && parsed !== null ? (parsed as { readonly answer?: unknown }).answer : undefined;
    return answer === "install" || answer === "decline" ? answer : undefined;
  } catch {
    return undefined;
  }
}
