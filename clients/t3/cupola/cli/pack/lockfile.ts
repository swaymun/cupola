// @effect-diagnostics nodeBuiltinImport:off -- loads the yaml package beside T3's server.
/**
 * pnpm-lock.yaml (lockfile v9, one YAML document per section) as the release build needs it: the version
 * an importer locked, the closure of a set of packages, and the integrity of each `name@version`.
 */
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const Yaml = NodeModule.createRequire(NodePath.resolve(import.meta.dirname, "../../../upstream/apps/server/package.json"))("yaml") as {
  parseAllDocuments(text: string): Array<{ toJS(): unknown }>;
};

type Dependencies = Record<string, string | { readonly version: string }>;

interface Document {
  readonly importers?: Record<string, { dependencies?: Dependencies; optionalDependencies?: Dependencies }>;
  readonly packages?: Record<string, { resolution?: { integrity?: string } }>;
  readonly snapshots?: Record<string, { dependencies?: Dependencies; optionalDependencies?: Dependencies }>;
}

export interface Lockfile {
  /** `name@version` → integrity. */
  readonly packages: Readonly<Record<string, string | undefined>>;
  /** Snapshot key (`name@version(peers)(patch_hash=…)`) → its dependencies, `name` → version reference. */
  readonly snapshots: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** The version reference `importer` locked for `name`, with any peer suffix; undefined when absent. */
  importerVersion(importer: string, name: string): string | undefined;
}

const reference = (value: string | { readonly version: string }): string => (typeof value === "string" ? value : value.version);

export function parseLockfile(text: string): Lockfile {
  const packages: Record<string, string | undefined> = {};
  const snapshots: Record<string, Record<string, string>> = {};
  const importers: Record<string, Record<string, string>> = {};
  for (const document of Yaml.parseAllDocuments(text)) {
    const value = (document.toJS() ?? {}) as Document;
    for (const [key, entry] of Object.entries(value.packages ?? {})) packages[key] = entry?.resolution?.integrity;
    for (const [key, entry] of Object.entries(value.snapshots ?? {})) {
      const dependencies: Record<string, string> = {};
      for (const [name, version] of Object.entries({ ...entry?.dependencies, ...entry?.optionalDependencies })) dependencies[name] = reference(version);
      snapshots[key] = dependencies;
    }
    for (const [key, entry] of Object.entries(value.importers ?? {})) {
      const dependencies: Record<string, string> = (importers[key] ??= {});
      for (const [name, version] of Object.entries({ ...entry?.dependencies, ...entry?.optionalDependencies })) dependencies[name] = reference(version);
    }
  }
  return { packages, snapshots, importerVersion: (importer, name) => importers[importer]?.[name] };
}

/** `1.2.3(peer@1)(patch_hash=…)` → `1.2.3`. */
export const bareVersion = (ref: string): string => {
  const paren = ref.indexOf("(");
  return paren < 0 ? ref : ref.slice(0, paren);
};

/**
 * Every package reachable from `roots` (name → version reference), as name → the versions it has in the
 * closure. Links to workspace packages and aliases are not followed.
 */
export function closureVersions(lockfile: Lockfile, roots: Readonly<Record<string, string>>): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  const seen = new Set<string>();
  const queue = Object.entries(roots);
  while (queue.length > 0) {
    const [name, ref] = queue.pop()!;
    if (ref.startsWith("link:") || ref.startsWith("file:") || ref.startsWith("npm:")) continue;
    const key = `${name}@${ref}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let versions = found.get(name);
    if (versions === undefined) found.set(name, (versions = new Set()));
    versions.add(bareVersion(ref));
    for (const entry of Object.entries(lockfile.snapshots[key] ?? {})) queue.push(entry);
  }
  return found;
}

/**
 * What in `staged` is not exactly in `reference`: a `name@version` the reference never locked, or one
 * with a different integrity. Empty when every staged package is one the checkout's install verified.
 */
export function compareWithLockfile(staged: Lockfile, reference: Lockfile): Array<string> {
  const problems: Array<string> = [];
  for (const [key, integrity] of Object.entries(staged.packages)) {
    if (!Object.hasOwn(reference.packages, key)) problems.push(`${key} is not in pnpm-lock.yaml`);
    else if (integrity === undefined || reference.packages[key] !== integrity) {
      problems.push(`${key} has integrity ${integrity ?? "(none)"}, pnpm-lock.yaml has ${reference.packages[key] ?? "(none)"}`);
    }
  }
  return problems.toSorted();
}
