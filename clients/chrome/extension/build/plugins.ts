import * as FS from "node:fs";
import * as Path from "node:path";
import type { Plugin } from "vite";

import { BOOT_SCRIPT } from "./paths.ts";

const INLINE_SCRIPT = /<script>([\s\S]*?)<\/script>/g;

/**
 * Inline scripts of upstream's index.html that an extension page does not need, each T3's desktop app
 * reading `window.desktopBridge`, which nothing defines in an extension page:
 * - titling its window before the <title> parses (since T3 Code v0.1.10); the title is Cupola's (`cupolaEntry`);
 * - the splash screen's "Upgrading database (n of m)" line while the desktop app's server migrates its
 *   database (since v0.1.12). Cupola's host migrates before it answers, so a tab never waits on it.
 */
const DESKTOP_SCRIPTS: ReadonlyArray<RegExp> = [
  /window\.desktopBridge\?\.getAppBranding/,
  /window\.desktopBridge\?\.getDatabaseMigrationProgress/,
];
const isDesktopScript = (body: string) => DESKTOP_SCRIPTS.some((pattern) => pattern.test(body));

/**
 * Manifest V3 runs no inline script on an extension page. Upstream's index.html carries three: the
 * boot script that paints the saved theme before React mounts, and the desktop app's two
 * (`DESKTOP_SCRIPTS`). The boot script moves, unchanged, to a file loaded by a blocking classic
 * script in the same place, so it still runs before first paint; the desktop ones are left out. Any
 * other inline script fails the build: a pull that adds one is looked at before it ships.
 */
export function externalizeInlineBootScript(): Plugin {
  let script: string | undefined;
  let outDir = "";
  return {
    name: "cupola:externalize-inline-boot-script",
    apply: "build",
    configResolved(config) {
      outDir = Path.resolve(config.root, config.build.outDir);
    },
    transformIndexHtml: {
      order: "post",
      handler(html) {
        const bodies = [...html.matchAll(INLINE_SCRIPT)].map((match) => match[1]!);
        const desktop = bodies.filter(isDesktopScript);
        const boot = bodies.filter((body) => !isDesktopScript(body));
        if (boot.length !== 1 || desktop.length > DESKTOP_SCRIPTS.length) {
          throw new Error(
            `Expected upstream's index.html to carry the theme boot script and at most the desktop app's ${DESKTOP_SCRIPTS.length} scripts inline, found ${bodies.length} inline <script>s. ` +
              "Read the new one, then update externalizeInlineBootScript in clients/chrome/extension/build/plugins.ts.",
          );
        }
        script = boot[0]!;
        return html.replace(INLINE_SCRIPT, (_whole, body: string) =>
          isDesktopScript(body) ? "" : `<script src="/${BOOT_SCRIPT}"></script>`,
        );
      },
    },
    closeBundle() {
      if (script === undefined) return;
      FS.writeFileSync(Path.join(outDir, BOOT_SCRIPT), script);
    },
  };
}

const DEVICE_MODEL = /[/\\]components[/\\]device[/\\]models[/\\][^/\\]+\.glb(\?.*)?$/;

/**
 * The Apple device models are not imported (upstream/UPSTREAM.md). The simulator panel that shows
 * them is a later unit; until then each model resolves to an empty address.
 */
export function withoutDeviceModels(): Plugin {
  return {
    name: "cupola:without-device-models",
    enforce: "pre",
    resolveId(source, importer) {
      if (importer === undefined || !source.includes(".glb")) return null;
      const resolved = Path.resolve(Path.dirname(importer), source);
      return DEVICE_MODEL.test(resolved) ? `\0cupola-device-model:${Path.basename(resolved)}` : null;
    },
    load(id) {
      return id.startsWith("\0cupola-device-model:") ? 'export default "";' : null;
    },
  };
}

/**
 * Cupola's code (src/app, src/pages, src/seam) runs inside T3's web app, so its bare imports
 * (react, lucide-react, effect, @t3tools/*) must be the web app's own copies, from clients/t3's
 * pnpm install: one React, one Effect. Each bare import from a file outside the web app is
 * resolved as if the web app imported it; a package the web app lacks resolves as usual.
 */
export function resolveFromWebApp(webDir: string, ownDir: string): Plugin {
  const webImporter = Path.join(webDir, "src/main.tsx");
  return {
    name: "cupola:resolve-from-web-app",
    enforce: "pre",
    async resolveId(source, importer, options) {
      if (importer === undefined || !importer.startsWith(ownDir)) return null;
      if (source.startsWith(".") || source.startsWith("/") || source.startsWith("\0") || source.startsWith("~/")) return null;
      if (source.startsWith("cupola-real:")) return null;
      const resolved = await this.resolve(source, webImporter, { ...options, skipSelf: true });
      return resolved ?? null;
    },
  };
}

/**
 * Upstream modules the extension replaces with its own, without changing an upstream file: each
 * key is a path under the web app's `src/`, matched after resolution, and its value the module
 * that stands in for it. `packages` does the same for bare package imports from the web app;
 * the stand-in reaches the real package as `cupola-real:<name>`.
 */
export function cupolaModules(options: {
  readonly webDir: string;
  readonly files: Readonly<Record<string, string>>;
  readonly packages: Readonly<Record<string, string>>;
}): Plugin {
  const webSrc = `${options.webDir}/src/`;
  const standIns = new Set([...Object.values(options.files), ...Object.values(options.packages)]);
  const webImporter = Path.join(options.webDir, "src/main.tsx");
  const replaced = new Set<string>();
  return {
    name: "cupola:modules",
    enforce: "pre",
    buildEnd(error) {
      if (error !== undefined) return;
      // A file nothing imports any more was moved or removed by a T3 pull: what it changed or hid
      // would quietly be gone (or back, under its new name).
      const unused = Object.keys(options.files).filter((file) => !replaced.has(file));
      if (unused.length > 0) {
        this.error(
          `cupolaModules: the app no longer imports ${unused.join(", ")} (under ${webSrc}). T3 moved or removed it; update src/app/standIns.ts.`,
        );
      }
    },
    async resolveId(source, importer, resolveOptions) {
      if (source.startsWith("cupola-real:")) {
        return this.resolve(source.slice("cupola-real:".length), webImporter, { ...resolveOptions, skipSelf: true });
      }
      if (importer === undefined || standIns.has(importer)) return null;
      const pkg = options.packages[source];
      if (pkg !== undefined) return pkg;
      if (!(source.startsWith(".") || source.startsWith("~/") || source.startsWith(webSrc))) return null;
      const resolved = await this.resolve(source, importer, { ...resolveOptions, skipSelf: true });
      if (resolved === null || !resolved.id.startsWith(webSrc)) return resolved;
      const file = resolved.id.slice(webSrc.length);
      const standIn = options.files[file];
      if (standIn === undefined) return resolved;
      replaced.add(file);
      return standIn;
    },
  };
}

/** Puts Cupola's prelude (src/app/prelude.ts) ahead of upstream's entry, and Cupola's title in the page. */
export function cupolaEntry(preludePath: string): Plugin {
  const entryId = "\0cupola-entry.ts";
  return {
    name: "cupola:entry",
    enforce: "pre",
    resolveId(source) {
      return source === "/@cupola-entry.ts" ? entryId : null;
    },
    load(id) {
      if (id !== entryId) return null;
      // Module order: the prelude finishes before upstream's bootstrap starts the app.
      return `import ${JSON.stringify(preludePath)};\nimport "/src/bootstrap.ts";\n`;
    },
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        const entry = '<script type="module" src="/src/bootstrap.ts"></script>';
        if (!html.includes(entry)) {
          throw new Error(
            `upstream's index.html no longer loads ${entry}; update cupolaEntry in clients/chrome/extension/build/plugins.ts.`,
          );
        }
        return html
          .replace(entry, '<script type="module" src="/@cupola-entry.ts"></script>')
          .replace(/<title>[^<]*<\/title>/, "<title>Cupola</title>")
          .replace(/aria-label="[^"]*splash screen"/g, 'aria-label="Cupola splash screen"')
          .replace(/(<img id="boot-shell-logo"[^>]*alt=")[^"]*(")/, "$1Cupola$2");
      },
    },
  };
}

/**
 * Only "Cupola" is user-visible. T3's web app names itself in its interface text ("T3 Code" in
 * speaker labels, notices and settings); the extension build swaps that name in the app's own
 * sources as they are bundled, leaving upstream's files unchanged. The licenses page keeps T3
 * Code's name: it credits it under MIT. The translation catalogs get the same swap; a sentence
 * whose English this build rewords is looked up by the reworded English, which no catalog has, so
 * it shows in English in every language. `exact` lists other visible strings with how many times
 * each must match; one that no longer matches fails the build, so a T3 pull that moves a string
 * is noticed. scripts/check-brand.ts checks the result in the built files.
 */
export function cupolaWording(options: {
  readonly webDir: string;
  readonly keep: ReadonlyArray<string>;
  readonly exact: ReadonlyArray<{ readonly file: string; readonly from: string; readonly to: string; readonly count: number }>;
}): Plugin {
  const webSrc = `${options.webDir}/src/`;
  // Upstream's packages the app bundles (client-runtime's connection notices, shared settings text).
  const packages = `${Path.resolve(options.webDir, "../../packages")}/`;
  const catalogs = `${webSrc}i18n/translations/`;
  const seen = new Map<string, number>();
  return {
    name: "cupola:wording",
    enforce: "pre",
    transform(code, id) {
      const file = id.split("?")[0]!;
      // T3 Code v0.1.11 ships translation catalogs (one JSON per language, keyed by a hash of the
      // English sentence); their sentences name the app too.
      if (file.startsWith(catalogs) && file.endsWith(".json")) {
        // English is the source text: upstream never loads en.json (i18n/initializeI18n.ts answers
        // English with an empty catalog), so the chunk the dynamic import makes for it stays empty
        // rather than carrying every upstream sentence this build rewords or hides.
        if (file === `${catalogs}en.json`) return { code: "{}", map: null };
        const swapped = code.replaceAll("T3 Code", "Cupola");
        return swapped === code ? null : { code: swapped, map: null };
      }
      if (!(file.startsWith(webSrc) || file.startsWith(packages)) || !/\.(ts|tsx)$/.test(file)) return null;
      const relative = file.startsWith(webSrc) ? file.slice(webSrc.length) : file;
      if (options.keep.includes(relative)) return null;
      let out = code.replaceAll("T3 Code", "Cupola");
      for (const entry of options.exact.filter((candidate) => candidate.file === relative)) {
        const count = out.split(entry.from).length - 1;
        seen.set(`${entry.file}\0${entry.from}`, count);
        out = out.replaceAll(entry.from, entry.to);
      }
      return out === code ? null : { code: out, map: null };
    },
    buildEnd(error) {
      if (error !== undefined) return;
      for (const entry of options.exact) {
        const count = seen.get(`${entry.file}\0${entry.from}`) ?? 0;
        if (count !== entry.count) {
          this.error(
            `cupolaWording: ${JSON.stringify(entry.from)} matched ${count} times in ${entry.file}, expected ${entry.count}. T3 changed this text; update the entry in clients/chrome/extension/vite.config.ts.`,
          );
        }
      }
    },
  };
}
