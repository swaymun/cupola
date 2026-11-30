// @effect-diagnostics globalDate:off -- the feed check's cache is wall-clock, like the Rust host's `cached_latest`.
/**
 * `GET /api/v1/host/update`: Cupola on this computer, its version and the newest release its feed
 * offers, for the extension's update pill and Settings, and the shape of the Rust host's `host`
 * entry in `GET /api/v1/providers` (crates/wonderd/src/provider_updates.rs `host_entry`), which the
 * phone shows:
 *
 *     { "version": "0.9.0", "latestVersion": "0.9.1" | null, "available": true, "command": "cupola update" }
 *
 * Any paired caller may read it. A feed that cannot be reached answers `latestVersion: null`. Since
 * W18-UI-UPDATE it also says where to read what changed (`notes`), whether this host can install an
 * update itself (`canInstall`: a release with its own `cupola` beside it), and how the last update a
 * device started is going (`progress`, install.ts):
 *
 *     { …, "notes": "https://…" | null, "canInstall": true, "progress": { "step": "downloading", "from": "0.9.0", "to": "0.9.1", … } | null }
 *
 * `POST /api/v1/host/update/install` (the owner, or one of the owner's paired devices) starts that
 * update: this release's own `cupola update`, outside the host it restarts (install.ts). It answers
 * 202 with the first progress; 409 while one runs or when this host cannot install; the phone still
 * shows the command.
 *
 * `version` is Cupola's own release version (rpc-core state.ts `RELEASE_VERSION`: the build's
 * `WONDER_BUILD_VERSION`), never T3's. `available` is true only when the feed's release is later
 * than it (`newer`): an older or equal feed offers nothing. A host run from a source checkout is no
 * release: it reads no feed, offers nothing and says so (`development: true`), because its `version`
 * is a placeholder that every published release would look newer than.
 */
import { Http, Router, State } from "@cupola/module-rpc-core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { cliEntry, currentProgress, progressPath, startUpdate, type UpdateProgress, updating } from "./install.ts";
import { checkFeed, type Env, type Fetch } from "./release.ts";

/** The release this host runs (rpc-core state.ts). */
export const HOST_VERSION: string = State.RELEASE_VERSION;

/** The command a person runs on the computer to update (the receipt and the Mac app both update with it). */
export const UPDATE_COMMAND = "cupola update";

/** A newer release is read at most this often; a failed read is retried sooner. */
const FRESH_MS = 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;

export type HostUpdateEntry = {
  readonly version: string;
  readonly latestVersion: string | null;
  readonly available: boolean;
  readonly command: string;
  /** Only from a host run from a source checkout: `version` is a placeholder and no update applies. */
  readonly development?: true;
  /** Where to read what changed in `latestVersion`, when the feed says. */
  readonly notes?: string | null;
};

/** The entry with what this host knows of installing: whether it can, and the last update's progress. */
export type HostUpdateAnswer = HostUpdateEntry & { readonly canInstall: boolean; readonly progress: UpdateProgress | null };

/** What a host run from source answers: no feed read, no offer. */
export const sourceEntry = (version: string): HostUpdateEntry => ({
  version,
  latestVersion: null,
  available: false,
  command: UPDATE_COMMAND,
  development: true,
});

/** One feed read shared by every caller until it goes stale (`cached_latest`). */
export function makeLatest(env: Env, version: string, fetcher?: Fetch) {
  let cached: { readonly at: number; readonly ttl: number; readonly entry: Promise<HostUpdateEntry> } | undefined;
  return (): Promise<HostUpdateEntry> => {
    const now = Date.now();
    if (cached === undefined || now - cached.at > cached.ttl) {
      const entry = checkFeed(version, env, fetcher === undefined ? {} : { fetcher }).then(
        (check): HostUpdateEntry => ({ version, latestVersion: check.latest, available: check.available, command: UPDATE_COMMAND, notes: check.notes }),
        (): HostUpdateEntry => {
          if (cached !== undefined) cached = { ...cached, ttl: RETRY_MS };
          return { version, latestVersion: null, available: false, command: UPDATE_COMMAND };
        },
      );
      cached = { at: now, ttl: FRESH_MS, entry };
    }
    return cached.entry;
  };
}

/**
 * What this host answers: `release` is the release it is (`State.PACKAGED_VERSION`), compared with
 * the feed; undefined is a source checkout, which reads no feed and is offered nothing.
 */
export const entryFor = (env: Env, release: string | undefined, fetcher?: Fetch): (() => Promise<HostUpdateEntry>) =>
  release === undefined ? () => Promise.resolve(sourceEntry(HOST_VERSION)) : makeLatest(env, release, fetcher);

export const NOT_A_RELEASE = "This computer runs Cupola from its source code, not a release, so it has no update to install.";
export const ALREADY_UPDATING = "Cupola is already updating on this computer.";

/**
 * The routes over the host's environment (`CUPOLA_UPDATE_URL`, the install receipt). `cli` is the
 * `cupola` that installs (this release's own, install.ts `cliEntry`); `latest` forgets its answer
 * when an update starts, so the host after the restart reads the feed again anyway.
 */
export const layerUpdateRoute = (env: Env = process.env, fetcher?: Fetch, release: string | undefined = State.PACKAGED_VERSION) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* Router.HostRouter;
      const config = yield* State.HostConfig;
      const latest = entryFor(env, release, fetcher);
      const progressFile = progressPath(config.dataDir);
      const canInstall = release !== undefined;
      const cli = cliEntry();
      yield* router.add({
        method: "GET",
        path: "/api/v1/host/update",
        handler: () =>
          Effect.map(Effect.promise(latest), (entry) =>
            Http.json(200, { ...entry, canInstall, progress: currentProgress(progressFile) ?? null } satisfies HostUpdateAnswer),
          ),
      });
      yield* router.add({
        method: "POST",
        path: "/api/v1/host/update/install",
        handler: ({ authority }) =>
          Effect.sync(() => {
            if (!authority.owner) return Http.status(403);
            if (release === undefined) return Http.text(409, NOT_A_RELEASE);
            if (updating(progressFile)) return Http.text(409, ALREADY_UPDATING);
            try {
              const progress = startUpdate({ dataDir: config.dataDir, from: release, cli, env });
              return Http.json(202, { progress });
            } catch (error) {
              return Http.text(500, error instanceof Error ? error.message : String(error));
            }
          }),
      });
    }),
  );
