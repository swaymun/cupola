// Raw recording folders to canonical scenario files.
import * as FS from "node:fs";
import * as Path from "node:path";

import { useRoutes } from "./groups.ts";
import { normalize, type Rec } from "./normalize.ts";
import { hostRoutes } from "./routes.ts";

useRoutes(hostRoutes());

/** The raw lines of every recording file in a folder, oldest process first. */
export function rawLines(rawDir: string): string[] {
  const files = FS.readdirSync(rawDir)
    .filter((name) => name.startsWith("rec-") && name.endsWith(".jsonl"))
    .sort();
  if (files.length === 0) throw new Error(`No recording in ${rawDir}: a replay writes rec-client.jsonl there`);
  if (files.length > 1) throw new Error(`${rawDir} holds ${files.length} recordings; one host run per scenario`);
  return FS.readFileSync(Path.join(rawDir, files[0]!), "utf8").split("\n");
}

export function literalsOf(rawDir: string): Record<string, string> {
  const path = Path.join(rawDir, "literals.json");
  return FS.existsSync(path) ? (JSON.parse(FS.readFileSync(path, "utf8")) as Record<string, string>) : {};
}

export function normalizeDir(rawDir: string): Rec[] {
  return normalize(rawLines(rawDir), { literals: literalsOf(rawDir) });
}
