// Loads T3's contracts and Effect from the fork, the way the fork's own packages resolve them.
// clients/t3/schema/ is not a workspace member, so bare imports resolve from the contracts package.
import { createRequire } from "node:module";
import * as Path from "node:path";
import { pathToFileURL } from "node:url";

export const SCHEMA_DIR = Path.resolve(import.meta.dirname, "..");
export const T3_DIR = Path.resolve(SCHEMA_DIR, "..");
export const REPO_DIR = Path.resolve(T3_DIR, "../..");
export const UPSTREAM = Path.join(T3_DIR, "upstream");

const fromContracts = createRequire(Path.join(UPSTREAM, "packages/contracts/package.json"));
const fromServer = createRequire(Path.join(UPSTREAM, "apps/server/package.json"));

const load = (path: string) => import(pathToFileURL(path).href);

export const Schema = await load(fromContracts.resolve("effect/Schema"));
export const Contracts: Record<string, any> = await load(Path.join(UPSTREAM, "packages/contracts/src/index.ts"));

/** Effect as the server resolves it (the recorder runs server code). One copy: the workspace pins it. */
export const serverEffect = async (module: string) => load(fromServer.resolve(`effect/${module}`));
export const upstreamModule = (relative: string) => load(Path.join(UPSTREAM, relative));

export const isSchema = (value: unknown): boolean =>
  (typeof value === "object" || typeof value === "function") &&
  value !== null &&
  "~effect/Schema/Schema" in (value as object);
