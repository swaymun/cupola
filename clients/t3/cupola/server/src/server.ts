/**
 * Cupola's server: T3 Code's own server, composed from its own Layers, started the way T3's
 * desktop app starts its backend.
 *
 * Nothing upstream is patched. T3's `t3 serve` command does three things this file repeats with
 * T3's exported pieces: resolve a `ServerConfig` from flags (`resolveServerConfig`), provide it to
 * `runServer` (the whole server as one Layer), and run a requested database reclaim on the way out.
 * The differences from `t3 serve` are the fixed choices below.
 *
 * Import this module only after `applyCupolaEnvironment` ran: upstream reads its environment
 * switches while its modules load.
 */
// @effect-diagnostics nodeBuiltinImport:off -- the ready file and port probe are plain Node.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import * as CupolaStore from "@cupola/store/t3";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { type CliServerFlags, resolveServerConfig } from "t3/src/cli/config.ts";
import { hasCloudPublicConfig } from "t3/src/cloud/publicConfig.ts";
import * as ServerConfig from "t3/src/config.ts";
import { awaitLauncherLoss } from "t3/src/launcherWatch.ts";
import * as DatabaseMaintenance from "t3/src/persistence/DatabaseMaintenance.ts";
import { runServer } from "t3/src/server.ts";

import * as CupolaLan from "../../modules/lan/src/index.ts";
import * as CupolaRelay from "../../modules/relay/src/index.ts";
import * as CupolaKernel from "../../modules/rpc-core/src/kernel.ts";
import * as CupolaListener from "../../modules/rpc-core/src/listener.ts";
import * as CupolaState from "../../modules/rpc-core/src/state.ts";
import * as CupolaModules from "./modules.generated.ts";
import * as Serving from "./serving.ts";
import * as CupolaT3Import from "./t3Import.ts";
import type { CupolaServerOptions } from "./options.ts";
import * as CupolaProjects from "./projects.ts";
import * as CupolaUpgrade from "./upgrade.ts";

export const HOST = "127.0.0.1";
export const READINESS_PATH = Serving.READINESS_PATH;
export const READY_FILE = "cupola-server.json";
export const READY_LINE_PREFIX = "CUPOLA_SERVER_READY ";

/** What `cupola-server.json` holds. The printed ready line is the same without `bootstrapSecret`. */
export const CupolaServerReady = Schema.Struct({
  version: Schema.Literal(1),
  pid: Schema.Int,
  origin: Schema.String,
  host: Schema.String,
  port: Schema.Int,
  baseDir: Schema.String,
  /** `desktop`: clients sign in as T3's desktop app does, with a token derived from the secret. */
  mode: Schema.Literal("desktop"),
  /** True when a parent supplied the bootstrap envelope; then the secret is the parent's to keep. */
  bootstrapFromParent: Schema.Boolean,
  /**
   * The secret T3's rotating desktop bootstrap token is derived from
   * (`@t3tools/shared/desktopBootstrapToken`). Present only when this process made it.
   */
  bootstrapSecret: Schema.optionalKey(Schema.String),
  cloud: Schema.Literal(false),
  telemetry: Schema.Literal(false),
});
export type CupolaServerReady = typeof CupolaServerReady.Type;
const encodeReady = Schema.encodeEffect(Schema.fromJsonString(CupolaServerReady));

export class CupolaServerStartError extends Schema.TaggedError<CupolaServerStartError>()(
  "CupolaServerStartError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Cupola's server could not start: ${this.reason}`;
  }
}

/**
 * Cupola's own host: the routes ported from the Rust host (cupola/modules/*), on their own
 * loopback listener, beside T3's server in this process.
 *
 * It is configured by the Rust host's environment (`WONDER_DATA_DIR`, `WONDER_LOOPBACK_CAPABILITY`,
 * `WONDER_LISTEN_ADDR`, `WONDER_PUBLIC_ORIGIN`, …), which the launcher sets as it did for `wonderd`.
 * Without a loopback capability there is no owner to serve, and only T3's server starts.
 *
 * Order: the store (on T3's connection), the upgrade's tables (upgrade.ts: the Rust host's devices
 * and sessions, so a phone paired to it is known), the session core (`CupolaKernel`), every module's
 * routes, the T3 Code import's (t3Import.ts) and the upgrade's chats in the background, and only then
 * the listener, so no request arrives before its route or its rows exist.
 */
export const layerCupolaHost = (env: Record<string, string | undefined>) => {
  if (env.WONDER_LOOPBACK_CAPABILITY === undefined) return CupolaStore.layer;
  const config = CupolaState.hostConfigFromEnv(env);
  const address = CupolaListener.listenAddressFrom(env.WONDER_LISTEN_ADDR);
  const refused = (reason: string) =>
    Layer.effectDiscard(Effect.fail(new CupolaServerStartError({ reason })));
  if (Schema.is(CupolaState.HostStartError)(config)) return refused(config.reason);
  if (typeof address === "string") return refused(address);
  const upgrade = CupolaUpgrade.upgradeSettings(env, config.dataDir);
  if (Schema.is(CupolaUpgrade.CupolaUpgradeStartError)(upgrade)) return refused(upgrade.reason);
  const layerListener = Layer.effectDiscard(
    CupolaListener.listen(address).pipe(
      Effect.mapError((cause) => new CupolaServerStartError({ reason: cause.message, cause })),
    ),
  );
  return layerListener.pipe(
    // Import chats from T3 Code (t3Import.ts) is served beside the modules' routes.
    Layer.provide(Layer.mergeAll(CupolaModules.layer, CupolaT3Import.layer, CupolaProjects.layer, CupolaUpgrade.layerChats(upgrade))),
    // The session core over the real seams: the relay's own origin and the home network listeners.
    Layer.provideMerge(
      CupolaKernel.layerWith(Layer.mergeAll(CupolaRelay.layerRelayRoute, CupolaLan.layerHomeRoutes)),
    ),
    Layer.provideMerge(Layer.succeed(CupolaState.HostConfig, CupolaState.HostConfig.of(config))),
    Layer.provideMerge(CupolaUpgrade.layerTables(upgrade)),
    Layer.provideMerge(CupolaStore.layer),
  );
};

/** A port nothing listens on at this moment. T3's desktop app chooses its backend port the same way. */
const freeLoopbackPort = Effect.callback<number, CupolaServerStartError>((resume) => {
  const probe = NodeNet.createServer();
  probe.once("error", (cause) =>
    resume(Effect.fail(new CupolaServerStartError({ reason: "no free loopback port", cause }))),
  );
  probe.listen(0, HOST, () => {
    const address = probe.address();
    probe.close(() =>
      resume(
        address && typeof address === "object"
          ? Effect.succeed(address.port)
          : Effect.fail(new CupolaServerStartError({ reason: "could not read the probe port" })),
      ),
    );
  });
});

const flagsFor = (options: CupolaServerOptions, port: number): CliServerFlags => ({
  mode: Option.some("desktop"),
  port: Option.some(port),
  host: Option.some(HOST),
  baseDir: Option.some(options.baseDir),
  cwd: Option.none(),
  devUrl: Option.none(),
  noBrowser: Option.some(true),
  bootstrapFd: Option.fromUndefinedOr(options.bootstrapFd),
  autoBootstrapProjectFromCwd: Option.some(false),
  logWebSocketEvents: Option.none(),
  tailscaleServeEnabled: Option.some(false),
  tailscaleServePort: Option.none(),
  lan: Option.some(false),
});

const waitUntilServing = (origin: string) =>
  Serving.waitUntilServing(origin).pipe(
    Effect.mapError(
      (cause) => new CupolaServerStartError({ reason: `${origin} did not answer in 3 minutes`, cause }),
    ),
  );

const announce = Effect.fn("cupola.announce")(function* (ready: CupolaServerReady, stateDir: string) {
  const { bootstrapSecret: _secret, ...printed } = ready;
  const fileText = yield* encodeReady(ready).pipe(Effect.orDie);
  const lineText = yield* encodeReady(printed).pipe(Effect.orDie);
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const file = NodePath.join(stateDir, READY_FILE);
      // Owner-only from the first byte: it can hold the bootstrap secret.
      const temporary = `${file}.${process.pid}.tmp`;
      NodeFS.writeFileSync(temporary, `${fileText}\n`, { mode: 0o600 });
      NodeFS.renameSync(temporary, file);
      process.stdout.write(`${READY_LINE_PREFIX}${lineText}\n`);
      return file;
    }),
    (file) => Effect.sync(() => NodeFS.rmSync(file, { force: true })),
  );
});

function ignoreClosedLauncherPipe(error: NodeJS.ErrnoException): void {
  if (error.code !== "EPIPE" && error.code !== "ERR_STREAM_DESTROYED") throw error;
}

export const runCupolaServer = Effect.fn("cupola.runServer")(function* (
  options: CupolaServerOptions,
  /** The Rust host's variables (`WONDER_*`) for Cupola's own routes; see `layerCupolaHost`. */
  hostEnv: Record<string, string | undefined> = {},
) {
  if (hasCloudPublicConfig) {
    // Unreachable after applyCupolaEnvironment; a build that bakes in T3's cloud keys must not start.
    return yield* new CupolaServerStartError({ reason: "T3's cloud configuration is present" });
  }
  const port = options.port ?? (yield* freeLoopbackPort);
  // No `headless` presentation: that is `t3 serve`, which mints and prints a pairing link at every
  // start. T3's desktop backend starts with the default presentation and no browser, as here.
  const resolved = yield* resolveServerConfig(flagsFor(options, port), Option.none(), {
    forceAutoBootstrapProjectFromCwd: false,
  });
  if (resolved.mode !== "desktop" || resolved.host !== HOST || resolved.tailscaleServeEnabled) {
    return yield* new CupolaServerStartError({
      reason: "the resolved configuration is not loopback desktop mode",
    });
  }

  // Desktop auth: the launcher holds a secret and signs in with a token derived from it. A parent
  // passes its own in the bootstrap envelope; otherwise the secret is made here.
  const bootstrapFromParent = resolved.desktopBootstrapToken !== undefined;
  const ownSecret = bootstrapFromParent ? undefined : NodeCrypto.randomBytes(32).toString("hex");
  const config: ServerConfig.ServerConfig["Service"] = bootstrapFromParent
    ? resolved
    : {
        ...resolved,
        // `desktopBootstrapToken` marks a launcher-started desktop backend; with a secret present
        // T3 checks the rotating derived token and never accepts this value itself.
        desktopBootstrapToken: NodeCrypto.randomBytes(32).toString("hex"),
        desktopBootstrapSecret: ownSecret,
      };

  const origin = `http://${HOST}:${config.port}`;
  const ready: CupolaServerReady = {
    version: 1,
    pid: process.pid,
    origin,
    host: HOST,
    port: config.port,
    baseDir: config.baseDir,
    mode: "desktop",
    bootstrapFromParent,
    ...(ownSecret === undefined ? {} : { bootstrapSecret: ownSecret }),
    cloud: false,
    telemetry: false,
  };

  const serve = runServer.pipe(
    // Cupola's host (its modules from the generated registry, on their own listener) and the
    // store they read and write (cupola/store): Cupola's own tables in T3's database, on T3's own
    // connection. Their services live as long as T3's server does. This stays inside `ensuring`
    // below: the connection must be closed before a reclaim runs.
    Effect.provide(layerCupolaHost(hostEnv)),
    Effect.provideService(ServerConfig.ServerConfig, config),
    // As T3's own serve command: a reclaim requested from Settings runs once the database is closed.
    Effect.ensuring(
      DatabaseMaintenance.runRequestedReclaim(config.dbPath).pipe(
        Effect.provide(DatabaseMaintenance.layer),
      ),
    ),
  );
  const announceWhenServing = waitUntilServing(origin).pipe(
    Effect.andThen(announce(ready, config.stateDir)),
    Effect.andThen(Effect.never),
  );
  const running = Effect.raceFirst(serve, announceWhenServing);
  if (!bootstrapFromParent) return yield* running;
  // Started by a launcher, as T3's desktop backend is: when that parent goes away, stop like a
  // SIGTERM would, so an orphan does not keep the state directory's ownership lock. Its closed
  // stdout and stderr must not crash the shutdown (the same two steps as T3's server command).
  yield* Effect.sync(() => {
    process.stdout.on("error", ignoreClosedLauncherPipe);
    process.stderr.on("error", ignoreClosedLauncherPipe);
  });
  return yield* Effect.raceFirst(running, awaitLauncherLoss().pipe(Effect.andThen(Effect.interrupt)));
}, Effect.scoped);

/** The services T3's CLI runtime provides to its server command. */
export const layerRuntime = Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer, NetService.layer);
