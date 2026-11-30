// The normalizer as a command, for a recording made outside the driver and for a replay:
//
//   bun  tests/oracle/tools/normalize-cli.ts <raw-dir> <out.jsonl>     one recording folder to a scenario file
//   node tests/oracle/tools/normalize-cli.ts <raw-dir>                  the same, to stdout
//
// `<raw-dir>` holds the one `rec-*.jsonl` a recording host wrote, and optionally `literals.json`
// (text of that run to name, FORMAT.md "Seeded literals").
import * as FS from "node:fs";
import * as Path from "node:path";

import { normalizeDir } from "./files.ts";
import { line } from "./normalize.ts";

const [rawDir, out] = process.argv.slice(2);
if (rawDir === undefined) {
  console.error("usage: normalize-cli.ts <raw-dir> [<out.jsonl>]");
  process.exit(2);
}
const text = normalizeDir(Path.resolve(rawDir)).map(line).join("\n") + "\n";
if (out === undefined) process.stdout.write(text);
else {
  FS.mkdirSync(Path.dirname(Path.resolve(out)), { recursive: true });
  FS.writeFileSync(out, text);
}
