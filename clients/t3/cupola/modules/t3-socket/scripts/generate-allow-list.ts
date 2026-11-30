#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off -- a build script: reads the contract, writes the module's table file.
/**
 * Writes src/allowList.generated.ts, the tables t3.socket enforces, from the contract's
 * tests/fixtures/t3-socket/allow-list.json (itself written by tests/fixtures/t3-socket/generate.py).
 * The JSON is the one source: nobody edits the tables by hand.
 *
 *   node clients/t3/cupola/modules/t3-socket/scripts/generate-allow-list.ts          write the tables
 *   node clients/t3/cupola/modules/t3-socket/scripts/generate-allow-list.ts --check  fail (exit 1) when the
 *                                                                                    checked-in file differs
 *
 * test/allowList.test.ts runs the same comparison inside clients/t3/check.sh's `cupola` step.
 */
import * as FS from "node:fs";
import * as Path from "node:path";

export const MODULE_DIR = Path.resolve(import.meta.dirname, "..");
export const SOURCE_FILE = Path.resolve(MODULE_DIR, "../../../../../tests/fixtures/t3-socket/allow-list.json");
export const OUT_FILE = Path.join(MODULE_DIR, "src/allowList.generated.ts");
export const REGENERATE = "node clients/t3/cupola/modules/t3-socket/scripts/generate-allow-list.ts";

interface Kind {
  readonly groups: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly commands: ReadonlyArray<string>;
  readonly signedCommands: ReadonlyArray<string>;
}
interface Source {
  readonly contractsCommit: string;
  readonly kinds: { readonly phone: Kind; readonly browser: Kind };
}

const list = (name: string, rows: ReadonlyArray<{ readonly heading?: string; readonly values: ReadonlyArray<string> }>) => {
  const lines = [`export const ${name}: ReadonlyArray<string> = [`];
  for (const row of rows) {
    if (row.heading !== undefined) lines.push(`  // ${row.heading}`);
    for (const value of row.values) lines.push(`  ${JSON.stringify(value)},`);
  }
  lines.push("];");
  return lines.join("\n");
};

const groups = (kind: Kind) => Object.entries(kind.groups).map(([heading, values]) => ({ heading, values }));

/** The file's whole text for one allow-list.json. */
export const renderAllowList = (source: Source): string => {
  const { phone, browser } = source.kinds;
  if (JSON.stringify(phone.signedCommands) !== JSON.stringify(browser.signedCommands)) {
    throw new Error("allow-list.json: the phone and the browser sign different commands; allowList.ts has one table");
  }
  return [
    "/**",
    " * GENERATED from tests/fixtures/t3-socket/allow-list.json (T3 contracts at",
    ` * ${source.contractsCommit}). Do not edit: change tests/fixtures/t3-socket/generate.py, run it, then`,
    ` * ${REGENERATE}`,
    " */",
    "",
    list("PHONE_TAGS", groups(phone)),
    "",
    list("PHONE_COMMANDS", [{ values: phone.commands }]),
    "",
    list("BROWSER_TAGS", groups(browser)),
    "",
    list("BROWSER_COMMANDS", [{ values: browser.commands }]),
    "",
    list("SIGNED_COMMANDS", [{ values: phone.signedCommands }]),
    "",
  ].join("\n");
};

export const readSource = (): Source => JSON.parse(FS.readFileSync(SOURCE_FILE, "utf8")) as Source;

/** What `--check` reports, or undefined when the checked-in file is current. */
export const drift = (): string | undefined => {
  const expected = renderAllowList(readSource());
  const current = FS.existsSync(OUT_FILE) ? FS.readFileSync(OUT_FILE, "utf8") : undefined;
  if (current === expected) return undefined;
  return (
    `clients/t3/cupola/modules/t3-socket/src/allowList.generated.ts is ${current === undefined ? "missing" : "not what tests/fixtures/t3-socket/allow-list.json gives"}; ` +
    `it is generated, never edited. Regenerate it: ${REGENERATE}`
  );
};

if (process.argv[1] !== undefined && Path.resolve(process.argv[1]) === import.meta.filename) {
  if (process.argv.includes("--check")) {
    const problem = drift();
    if (problem !== undefined) {
      process.stderr.write(`${problem}\n`);
      process.exit(1);
    }
    process.stdout.write("allowList.generated.ts is current\n");
  } else {
    FS.writeFileSync(OUT_FILE, renderAllowList(readSource()));
    process.stdout.write(`wrote ${Path.relative(process.cwd(), OUT_FILE)}\n`);
  }
}
