#!/usr/bin/env node
/**
 * Writes cupola/server/src/modules.generated.ts, the server's list of Cupola modules, from
 * cupola/modules/<group>/module.json. Nobody edits the list by hand: a unit adds or changes its own
 * module folder and reruns this.
 *
 *   node scripts/generate-modules.ts          write the registry
 *   node scripts/generate-modules.ts --check  fail if the checked-in registry is not what this writes
 *                                             (check.sh's `registry` step)
 *
 * Every module.json is validated (fields, types, `group` equal to its folder name), and every
 * canonical group id must have a module. Modules are listed in folder-name order, so the output
 * depends only on the folder contents.
 */
import * as FS from "node:fs";
import * as Path from "node:path";

const root = Path.resolve(import.meta.dirname, "..");
const modulesDir = Path.join(root, "cupola", "modules");
const outFile = Path.join(root, "cupola", "server", "src", "modules.generated.ts");

/** The port's group ids (plans/desktop-client/CUTOVER.md, less the groups retired for T3's services; PORTING.md).
 * Each must have a module; others may be added. */
const CANONICAL_GROUPS = [
  "rpc-core", "sealed", "events", "http-bridge", "pairing", "devices", "lan", "relay", "host-status",
  "push", "presence", "live-activity", "computer-sessions", "computer-signaling", "computer-screens",
  "computer-dock", "mac-dialogs", "simulators", "secrets-store", "voice", "rescue", "host-update",
  "diagnostics",
];

interface RustSource {
  readonly path: string;
  readonly lines?: string;
  readonly note?: string;
  readonly count: number;
}
interface ModuleManifest {
  readonly group: string;
  readonly ported: boolean;
  readonly owns: string;
  readonly rpcMethods: ReadonlyArray<string>;
  readonly httpRoutes: ReadonlyArray<string>;
  readonly rust: ReadonlyArray<RustSource>;
  readonly rustLines: number;
  readonly oracle: string;
  readonly existingOracles: ReadonlyArray<string>;
  readonly docs: ReadonlyArray<string>;
}

const problems: Array<string> = [];
const problem = (where: string, what: string) => problems.push(`${where}: ${what}`);

const isStringArray = (value: unknown): value is Array<string> =>
  Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);

function validate(folder: string, value: unknown): ModuleManifest | undefined {
  const where = `cupola/modules/${folder}/module.json`;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    problem(where, "is not a JSON object");
    return undefined;
  }
  const m = value as Record<string, unknown>;
  const before = problems.length;
  if (m.group !== folder) problem(where, `"group" is ${JSON.stringify(m.group)}; it must be the folder name "${folder}"`);
  if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(folder) || folder === "layer") {
    problem(where, "the folder name must be a lowercase kebab-case group id other than `layer`");
  }
  if (typeof m.ported !== "boolean") problem(where, `"ported" must be true or false`);
  if (typeof m.owns !== "string" || m.owns.length === 0) problem(where, `"owns" must be a non-empty string`);
  for (const key of ["rpcMethods", "httpRoutes", "existingOracles", "docs"] as const) {
    if (!isStringArray(m[key])) problem(where, `"${key}" must be an array of non-empty strings`);
  }
  if (typeof m.oracle !== "string" || !m.oracle.startsWith("tests/oracle/")) {
    problem(where, `"oracle" must be a folder under tests/oracle/`);
  }
  let total = 0;
  if (!Array.isArray(m.rust)) problem(where, `"rust" must be an array`);
  else {
    m.rust.forEach((source: unknown, index) => {
      const s = source as Partial<RustSource> | null;
      if (typeof s?.path !== "string" || !Number.isInteger(s.count) || (s.count as number) < 0) {
        problem(where, `"rust"[${index}] needs a "path" and a non-negative integer "count"`);
        return;
      }
      if (s.lines !== undefined && !/^\d+-\d+$/.test(s.lines)) problem(where, `"rust"[${index}].lines must be "start-end"`);
      total += s.count as number;
    });
  }
  if (m.rustLines !== total) problem(where, `"rustLines" is ${String(m.rustLines)}; the "rust" counts add up to ${total}`);
  if (!FS.existsSync(Path.join(modulesDir, folder, "src", "index.ts"))) problem(where, "src/index.ts is missing");
  if (!FS.existsSync(Path.join(modulesDir, folder, "package.json"))) problem(where, "package.json is missing");
  return problems.length === before ? (m as unknown as ModuleManifest) : undefined;
}

function readModules(): Array<ModuleManifest> {
  const folders = FS.existsSync(modulesDir)
    ? FS.readdirSync(modulesDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && FS.existsSync(Path.join(modulesDir, entry.name, "module.json")))
        .map((entry) => entry.name)
        .sort()
    : [];
  const modules: Array<ModuleManifest> = [];
  for (const folder of folders) {
    const file = Path.join(modulesDir, folder, "module.json");
    let parsed: unknown;
    try {
      parsed = JSON.parse(FS.readFileSync(file, "utf8"));
    } catch (error) {
      problem(`cupola/modules/${folder}/module.json`, `is not valid JSON (${(error as Error).message})`);
      continue;
    }
    const module = validate(folder, parsed);
    if (module) modules.push(module);
  }
  for (const group of CANONICAL_GROUPS) {
    if (!folders.includes(group)) problem(`cupola/modules/${group}`, "a canonical group has no module");
  }
  return modules;
}

/** `computer-dock` → `ComputerDock`. */
const identifier = (group: string) =>
  group.split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("");

function render(modules: ReadonlyArray<ModuleManifest>): string {
  const lines = [
    "// GENERATED by clients/t3/scripts/generate-modules.ts from cupola/modules/*/module.json.",
    "// Do not edit; change a module's folder and rerun: node clients/t3/scripts/generate-modules.ts",
    'import * as Layer from "effect/Layer";',
    "",
    ...modules.map((m) => `import * as ${identifier(m.group)} from "../../modules/${m.group}/src/index.ts";`),
    "",
    "/** Every Cupola module, in folder-name order, and whether its port is done. */",
    "export const cupolaModules = [",
    ...modules.map(
      (m) => `  { group: ${JSON.stringify(m.group)}, ported: ${m.ported}, layer: ${identifier(m.group)}.layer },`,
    ),
    "] as const;",
    "",
    "/** All modules' Layers, merged. The server provides this to T3's server. */",
    modules.length === 0
      ? "export const layer = Layer.empty;"
      : `export const layer = Layer.mergeAll(\n${modules.map((m) => `  ${identifier(m.group)}.layer,`).join("\n")}\n);`,
    "",
  ];
  return lines.join("\n");
}

const modules = readModules();
if (problems.length > 0) {
  for (const line of problems) console.error(line);
  console.error(`generate-modules: ${problems.length} problem(s); nothing written`);
  process.exit(1);
}
const text = render(modules);
const ported = modules.filter((m) => m.ported).length;
if (process.argv.includes("--check")) {
  const current = FS.existsSync(outFile) ? FS.readFileSync(outFile, "utf8") : "";
  if (current !== text) {
    console.error(
      "clients/t3/cupola/server/src/modules.generated.ts is not what scripts/generate-modules.ts writes from cupola/modules/; rerun: node clients/t3/scripts/generate-modules.ts",
    );
    process.exit(1);
  }
  console.log(`modules registry: ${modules.length} modules (${ported} ported), up to date`);
} else {
  FS.writeFileSync(outFile, text);
  console.log(`wrote cupola/server/src/modules.generated.ts: ${modules.length} modules (${ported} ported)`);
}
