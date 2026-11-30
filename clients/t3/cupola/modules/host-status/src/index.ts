// @effect-diagnostics nodeBuiltinImport:off -- resolves the Codex binary's real path, as the Rust host does.
/**
 * Cupola's `host-status` module: the host's identity and readiness: health, readiness, status,
 * proof, name, runtime capabilities, provider runtimes.
 *
 * Ported from crates/wonderd/src/lib.rs (`healthz`, `readyz`, `host_status`, `host_proof`,
 * `runtime_capabilities`), crates/wonderd/src/host_name.rs and crates/wonderd/src/provider_runtime.rs
 * (`status`). Readiness, provider runtimes and runtime capabilities read what T3's server knows
 * about its providers (`readiness.ts`, `providers.ts`).
 */
import * as NodeFs from "node:fs";

import { Decode, HostKeyFile, Http, Origins, PairingProtocol, PairingState, Protocol, Router, Serde, State } from "@cupola/module-rpc-core";
import { HostName } from "@cupola/store";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Providers from "./providers.ts";
import * as Usage from "./usage.ts";
import {
  CODEX_UNSUPPORTED_DETAIL,
  ExecutionReadiness,
  layerExecutionReadiness,
  layerProviderRuntimes,
  ProviderRuntimes,
  type ReadinessReport,
} from "./readiness.ts";

import * as Settings from "./settings.ts";

export * as Providers from "./providers.ts";
export * as Settings from "./settings.ts";
export { atComputer } from "./atComputer.ts";
export * as Readiness from "./readiness.ts";
export * as Usage from "./usage.ts";

/** `Json(ReadinessReport)`: keys in the struct's order. */
const reportWire = (report: ReadinessReport): Serde.Writable => ({
  ready: report.ready,
  detail: report.detail,
  reason: report.reason,
  providers: report.providers.map((provider) => ({
    id: provider.id,
    ready: provider.ready,
    detail: provider.detail,
    reason: provider.reason,
  })),
});

/** crates/wonderd/src/host_name.rs SetHostName */
const SetHostName = Decode.strict({ name: Decode.option(Schema.String) });

/** Rust `char::is_control`: the Unicode category Cc. */
const hasControl = (text: string): boolean => /\p{Cc}/u.test(text);

/** crates/wonderd/src/lib.rs is_host_proof_nonce: 32 hex digits, which a sealed handshake's nonce never is. */
export function isHostProofNonce(nonce: string): boolean {
  return /^[0-9a-fA-F]{32}$/.test(nonce);
}

/**
 * crates/wonderd/src/provider_updates.rs codex_start_failure: what to check when this Codex could not
 * start, naming ChatGPT's bundled one (a path inside `ChatGPT.app`) or a Codex CLI.
 */
export function codexStartFailure(binary: string): string {
  let real = binary;
  try {
    real = NodeFs.realpathSync(binary);
  } catch {
    real = binary;
  }
  return real.split(/[\\/]/).includes("ChatGPT.app")
    ? "Codex could not start on your computer. Check that ChatGPT is installed and signed in."
    : "Codex could not start on your computer. Check that the Codex CLI is installed and signed in.";
}

/** crates/wonderd/src/lib.rs runtime_skill_summary, from a Skill T3's Codex reported. */
const runtimeSkillSummary = (skill: Providers.ReportedProvider["snapshot"]["skills"][number]) => ({
  name: skill.name,
  description: skill.shortDescription ?? skill.description ?? "Available Skill",
  enabled: skill.enabled,
  pluginId: null,
});

/** crates/wonderd/src/lib.rs host_readiness_state */
export const hostReadinessState = (publicOrigin: string | undefined): string =>
  publicOrigin === undefined ? "degraded" : "ready";

const routes = Effect.gen(function* () {
  const router = yield* Router.HostRouter;
  const config = yield* State.HostConfig;
  const state = yield* State.HostState;
  const homeRoutes = yield* State.HomeRoutes;
  const names = yield* HostName.HostNameStore;
  const readiness = yield* ExecutionReadiness;
  const runtimes = yield* ProviderRuntimes;
  const pairing = yield* PairingState.Pairing;
  const t3 = yield* Providers.T3Providers;

  /** crates/wonderd/src/host_name.rs current: the owner's choice, else the computer's own. */
  const currentName = names.hostName.pipe(
    Effect.match({
      onSuccess: (chosen) => Option.getOrElse(chosen, () => config.systemHostName),
      onFailure: () => config.systemHostName,
    }),
  );

  /** crates/wonderd/src/host_name.rs reply */
  const nameReply = names.hostName.pipe(
    Effect.match({
      onSuccess: (chosen) =>
        Http.jsonValue(200, {
          name: Option.getOrElse(chosen, () => config.systemHostName),
          systemName: config.systemHostName,
          custom: Option.isSome(chosen),
          maxLength: HostName.HOST_NAME_MAX_CHARS,
        }),
      onFailure: () => Http.text(503, "Cupola couldn’t read this computer’s name. Try again."),
    }),
  );

  // crates/wonderd/src/lib.rs healthz
  yield* router.add({
    method: "GET",
    path: "/healthz",
    handler: () => Effect.succeed(Http.jsonValue(200, { status: "ok" })),
  });

  // crates/wonderd/src/lib.rs readyz
  yield* router.add({
    method: "GET",
    path: "/readyz",
    handler: () =>
      Effect.map(readiness.report, (report) => Http.json(report.ready ? 200 : 503, reportWire(report))),
  });

  // crates/wonderd/src/lib.rs host_status
  yield* router.add({
    method: "GET",
    path: "/api/v1/host/status",
    handler: Effect.fn("hostStatus.hostStatus")(function* () {
        const trusted = yield* router.trustedOrigins;
        const publicOrigin = Origins.primaryOrigin(trusted);
        const published = Origins.publishedRoutes(yield* homeRoutes.origins, trusted);
        const execution = yield* readiness.report;
        const hostKeyPin = Option.getOrUndefined(yield* homeRoutes.hostKeyPin);
        return Http.json(
          200,
          {
            hostName: yield* currentName,
            apiVersion: "v1",
            hostEpoch: state.hostEpoch,
            hostInstallationId: state.hostInstallationId,
            state: execution.ready ? hostReadinessState(publicOrigin) : "degraded",
            codexTransport: "stdio-jsonl",
            startedAt: state.startedAt,
            publicOrigin: publicOrigin ?? null,
            platform: config.platform,
            execution: reportWire(execution),
            // Additive capabilities; the voice ones are Unix-only in the Rust host (`cfg!(unix)`).
            features: [
              "projects-v1",
              "computer-host-view-v1",
              ...(config.platform === "windows" ? [] : ["voice.openai.v1", "voice.limits.v1"]),
              "t3code.mcp.v1",
            ],
            routes: published.map((route) => ({ kind: route.kind, origin: route.origin })),
            hostKeyPin,
          },
          [["cache-control", "no-store"]],
        );
      }),
  });

  // crates/wonderd/src/host_name.rs get_name
  yield* router.add({ method: "GET", path: "/api/v1/host/name", handler: () => nameReply });

  // crates/wonderd/src/host_name.rs set_name: an empty or missing name goes back to the computer's own.
  yield* router.add({
    method: "PUT",
    path: "/api/v1/host/name",
    handler: Effect.fn("hostStatus.setName")(function* ({ request }: Router.RouteContext) {
        const body = Http.jsonBody(request, SetHostName);
        if (Result.isFailure(body)) return body.failure;
        const trimmed = body.success.name === undefined ? "" : Protocol.rustTrim(body.success.name);
        const name = trimmed === "" ? Option.none<string>() : Option.some(trimmed);
        if (Option.isSome(name) && ([...name.value].length > HostName.HOST_NAME_MAX_CHARS || hasControl(name.value))) {
          return Http.text(422, `Keep the name to ${HostName.HOST_NAME_MAX_CHARS} characters on one line.`);
        }
        // `chrono::Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)`
        const now = DateTime.formatIso(yield* DateTime.now);
        const saved = yield* Effect.result(names.setHostName(name, now));
        if (Result.isFailure(saved)) return Http.text(503, "The name could not be saved. Try again.");
        return yield* nameReply;
      }),
  });

  /**
   * crates/wonderd/src/lib.rs host_proof. `GET /api/v1/host/proof?nonce=<32 hex digits>`: the host
   * key's signature over the origin this request matched and the phone's nonce.
   */
  yield* router.add({
    method: "GET",
    path: "/api/v1/host/proof",
    handler: Effect.fn("hostStatus.hostProof")(function* ({ request, authority }: Router.RouteContext) {
        const origin = authority.matchedOrigin;
        if (origin === undefined) return Http.missingExtension("wonderd::MatchedOrigin");
        // axum `Query<HostProofQuery>`: one `nonce`; other fields are ignored.
        const nonces = Http.queryPairs(request.query).filter(([name]) => name === "nonce");
        if (nonces.length > 1) return Http.queryRejected("duplicate field `nonce`");
        const nonce = nonces[0]?.[1];
        if (nonce === undefined) return Http.queryRejected("missing field `nonce`");
        if (!isHostProofNonce(nonce)) return Http.text(400, "nonce must be 32 hex digits");
        const now = yield* PairingState.nowMs;
        if (!(yield* pairing.use((held) => held.allowHostProof(origin, now)))) {
          return Http.text(429, "too many host proof requests", [["retry-after", "60"]]);
        }
        const hostKey = yield* Effect.result(HostKeyFile.hostKey(config.dataDir));
        if (Result.isFailure(hostKey)) return Http.text(500, "This computer's key could not be read");
        const proof = hostKey.success.prove(origin, nonce);
        // The nonce was checked above, so only a misconfigured origin gets here.
        return Result.isSuccess(proof)
          ? Http.json(200, PairingProtocol.hostProofWire(proof.success), [["cache-control", "no-store"]])
          : Http.status(500);
      }),
  });

  /**
   * crates/wonderd/src/provider_runtime.rs status: each provider, for the owner at the computer.
   * The Rust host listed its own Codex and Claude runtimes; the fork lists every provider T3 has,
   * as T3 last checked it (`Readiness.providersReport`).
   */
  yield* router.add({
    method: "GET",
    path: "/api/v1/host/providers",
    handler: ({ authority }) =>
      authority.localOwner
        ? Effect.map(runtimes.report, (report) => Http.jsonValue(200, report))
        : Effect.succeed(Http.status(403)),
  });

  /**
   * Account usage (usage.ts): every enabled provider's limits as T3 last read them from its harness,
   * or, with `?agentFamily=`, one family in the phone's original shape (the orch usage guard reads
   * `?agentFamily=claude`). Retired with the Rust port's usage module on 2026-11-18 (10ecc703b),
   * which left this route answering 404; the phone and orch still read it.
   */
  yield* router.add({
    method: "GET",
    path: "/api/v1/account/usage",
    handler: Effect.fn("hostStatus.accountUsage")(function* ({ request, authority }: Router.RouteContext) {
      if (!authority.owner) return Http.missingExtension("wonderd::OwnerAuthority");
      const families = Http.queryPairs(request.query).filter(([name]) => name === "agentFamily");
      if (families.length > 1) return Http.queryRejected("duplicate field `agentFamily`");
      const requested = families[0]?.[1];
      const family = Providers.FAMILY_DRIVERS.find(([held]) => held === requested)?.[0];
      if (requested !== undefined && family === undefined) {
        return Http.queryRejected(
          `agentFamily: unknown variant \`${requested}\`, expected one of ${Providers.FAMILY_DRIVERS.map(([held]) => `\`${held}\``).join(", ")}`,
        );
      }
      const snapshots = yield* t3.snapshots;
      const now = (yield* DateTime.now).epochMilliseconds;
      const noStore: Http.HeaderList = [["cache-control", "no-store"]];
      if (family === undefined) return Http.json(200, Usage.allProviders(snapshots, now), noStore);
      const answer = Usage.familyUsage(snapshots, family, now);
      return answer.status === 200 ? Http.json(200, answer.body, noStore) : Http.text(answer.status, answer.text, noStore);
    }),
  });

  /**
   * crates/wonderd/src/lib.rs runtime_capabilities. The Rust host asks its Codex app server; the
   * fork answers from T3's Codex snapshot, which carries its Skills but not its Apps or MCP servers,
   * so those two say they could not be loaded, as the Rust host does when Codex cannot list them.
   */
  yield* router.add({
    method: "GET",
    path: "/api/v1/runtime/capabilities",
    handler: Effect.fn("hostStatus.runtimeCapabilities")(function* ({ authority }: Router.RouteContext) {
      if (!authority.owner) return Http.missingExtension("wonderd::OwnerAuthority");
      const codex = (yield* runtimes.states).find((state) => state.family === "codex");
      if (codex === undefined || codex.incompatible || !codex.running) {
        return Http.text(
          503,
          codex?.incompatible === true ? CODEX_UNSUPPORTED_DETAIL : codexStartFailure(runtimes.codexBin ?? "codex"),
        );
      }
      const skills = (codex.reported?.snapshot.skills ?? []).filter((skill) => skill.enabled).map(runtimeSkillSummary);
      return Http.json(200, {
        apps: [],
        skills,
        mcpServers: [],
        warnings: ["Available Apps could not be loaded.", "MCP connection status could not be loaded."],
        refreshedAt: DateTime.formatIso(yield* DateTime.now),
      });
    }),
  });
});

/** The module with T3's provider snapshots read from `cacheDir` (tests; `undefined` is none). */
/** The provider runtimes and the readiness report built on them, once per host. */
const layerRuntimes = layerExecutionReadiness.pipe(Layer.provideMerge(layerProviderRuntimes));

export const layerFromProviderCache = (cacheDir: string | undefined) =>
  Layer.merge(Layer.effectDiscard(routes), Settings.layer).pipe(
    Layer.provide(layerRuntimes),
    Layer.provide(Providers.layerFromCacheDir(cacheDir)),
  );

/** The module as Cupola's server runs it: T3's own provider snapshots (its `ServerConfig`), when T3 runs. */
export const layer = Layer.merge(Layer.effectDiscard(routes), Settings.layer).pipe(Layer.provide(layerRuntimes), Layer.provide(Providers.layer));
