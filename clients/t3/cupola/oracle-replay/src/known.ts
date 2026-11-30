// Known differences: tests/oracle/known-differences/<group>/<scenario>.diff. The first line is
// `Reason: …`; the rest is the diff the replay prints for that scenario against the TypeScript
// host, exactly. A scenario with such a file passes only while it differs in exactly that way: a
// new difference fails, and so does an entry whose difference no longer occurs.
import * as FS from "node:fs";
import * as Path from "node:path";

export interface KnownDifference {
  readonly reason: string;
  readonly diff: string;
}

export type Verdict =
  | { readonly status: "same" }
  | { readonly status: "known"; readonly reason: string }
  | { readonly status: "different"; readonly why: string };

export function parseKnown(text: string, file: string): KnownDifference {
  const newline = text.indexOf("\n");
  const first = newline < 0 ? text : text.slice(0, newline);
  const match = /^Reason: (\S.*)$/.exec(first.trimEnd());
  if (match === null) throw new Error(`${file}: the first line must be "Reason: <why this difference is accepted>"`);
  const diff = newline < 0 ? "" : text.slice(newline + 1).trim();
  if (diff === "") throw new Error(`${file}: there is no diff after the Reason line; delete the file`);
  return { reason: match[1]!, diff };
}

export function formatKnown(reason: string, diff: string): string {
  return `Reason: ${reason.trim()}\n${diff.trim()}\n`;
}

/** Every known difference by `<group>/<scenario>`. */
export function loadKnown(directory: string): Map<string, KnownDifference> {
  const known = new Map<string, KnownDifference>();
  if (!FS.existsSync(directory)) return known;
  for (const group of FS.readdirSync(directory).sort()) {
    const folder = Path.join(directory, group);
    if (!FS.statSync(folder).isDirectory()) continue;
    for (const name of FS.readdirSync(folder).sort()) {
      const file = Path.join(folder, name);
      if (!name.endsWith(".diff")) throw new Error(`${file}: only <scenario>.diff files belong here`);
      known.set(`${group}/${name.slice(0, -".diff".length)}`, parseKnown(FS.readFileSync(file, "utf8"), file));
    }
  }
  return known;
}

/** Judges one replayed scenario's diff text against its known difference, if it has one. */
export function judge(diff: string, known: KnownDifference | undefined): Verdict {
  const text = diff.trim();
  if (known === undefined) {
    return text === "" ? { status: "same" } : { status: "different", why: "the replay differs from the recording" };
  }
  if (text === "") {
    return { status: "different", why: "its known difference no longer occurs: delete the stale .diff file" };
  }
  if (text === known.diff) return { status: "known", reason: known.reason };
  return { status: "different", why: "the replay differs, and not in the way its known difference says" };
}
