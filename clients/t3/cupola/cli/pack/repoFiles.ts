// @effect-diagnostics nodeBuiltinImport:off -- a build plugin: reads sources, copies files.
/**
 * A `vp pack` plugin for files Cupola's modules read from the repository at run time with
 * `new URL("../../…/<repo path>", import.meta.url)` (simulators: `apps/ios/control/rig/`). From
 * source those climb out of `clients/t3/cupola/modules/<m>/src/` to the repository root; in a
 * release every chunk is in `lib/`, so the climb would leave the install.
 *
 * Each such URL in a `clients/t3/cupola/**` module is rewritten to `./share/<repo path>` (beside the
 * chunks), and what it names is copied there: the file, or the folder when the URL is a folder or
 * continues with a `${…}` part. A URL that climbs to a path outside the repository fails the build.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const T3 = NodePath.resolve(import.meta.dirname, "../../..");
const REPO = NodePath.resolve(T3, "../..");
const OURS = NodePath.join(T3, "cupola") + NodePath.sep;

/** `new URL("../…`, `new URL('../…` or new URL(`../…`: the quote, the climb and the static rest. */
const PATTERN = /new URL\(\s*(["'`])((?:\.\.\/)+)([^"'`$]*)(\$\{)?/g;

export interface RepoFile {
  /** Repository-relative path to copy (a file or a folder). */
  readonly source: string;
}

/** Rewrites `code` (the module at `id`); returns undefined when it has no repository URL. */
export function rewriteRepoUrls(code: string, id: string, found: Set<string>): string | undefined {
  if (!id.startsWith(OURS)) return undefined;
  let changed = false;
  const out = code.replace(PATTERN, (match, quote: string, climb: string, rest: string, template: string | undefined) => {
    const target = NodePath.resolve(NodePath.dirname(id), climb + rest);
    const relative = NodePath.relative(REPO, target);
    if (relative.startsWith("..") || NodePath.isAbsolute(relative)) {
      throw new Error(`${id}: ${climb}${rest} is outside the repository; a release cannot carry it`);
    }
    // Inside clients/t3 the bundler already follows real imports; only data files outside it are copied.
    if (target.startsWith(T3 + NodePath.sep)) return match;
    const folder = rest === "" || rest.endsWith("/");
    found.add(template !== undefined && !folder ? NodePath.dirname(relative) : relative);
    changed = true;
    return `new URL(${quote}./share/${relative}${folder && relative !== "" ? "/" : ""}${template ?? ""}`;
  });
  return changed ? out : undefined;
}

/** The plugin: rewrites while bundling, copies into `<outDir>/share/` once written. */
export function repoFiles(): {
  readonly name: string;
  transform(code: string, id: string): { code: string } | undefined;
  writeBundle(options: { readonly dir?: string }): void;
} {
  const found = new Set<string>();
  return {
    name: "cupola-repo-files",
    transform(code, id) {
      const rewritten = rewriteRepoUrls(code, id, found);
      return rewritten === undefined ? undefined : { code: rewritten };
    },
    writeBundle(options) {
      if (options.dir === undefined) throw new Error("cupola-repo-files needs an output folder");
      for (const relative of [...found].toSorted()) {
        const source = NodePath.join(REPO, relative);
        if (!NodeFS.existsSync(source)) throw new Error(`${relative} does not exist; a module reads it at run time`);
        NodeFS.cpSync(source, NodePath.join(options.dir, "share", relative), { recursive: true, dereference: true });
      }
    },
  };
}
