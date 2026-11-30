// The app page: T3's web app (clients/t3/upstream/apps/web, the one upstream copy) built as an
// extension page. Adapted from upstream's own apps/web/vite.config.ts: the same plugins, defines and
// output options, without the dev server, test projects, T3's license manifest and Vercel inputs.
// Upstream files are not changed; Cupola's pieces come in through build/plugins.ts:
//   - cupolaEntry: src/app/prelude.ts runs first (the link's socket and fetch, the Computer surface);
//   - cupolaModules: a few upstream modules are replaced by Cupola's (name, mark, hash history, no
//     third-party favicons, settings sections, and the desktop-only affordances Chrome hides;
//     src/app/standIns.ts lists them);
//   - cupolaWording: the app's own name in its interface text reads "Cupola";
//   - resolveFromWebApp: Cupola's code uses the web app's own React and Effect.
import * as FS from "node:fs";
import * as Path from "node:path";

import tailwindcss from "@tailwindcss/vite";
import { tanStackRouterCodeSplitter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

import { appDir, brandDir, extensionDir, outDir, webDir } from "./build/paths.ts";
import {
  cupolaEntry,
  cupolaModules,
  cupolaWording,
  externalizeInlineBootScript,
  resolveFromWebApp,
  withoutDeviceModels,
} from "./build/plugins.ts";
import { STAND_INS } from "./src/app/standIns.ts";
import { LINK_PRIMARY_HTTP_URL, LINK_PRIMARY_WS_URL } from "./src/seam/protocol.ts";

const webPackage = JSON.parse(FS.readFileSync(Path.join(webDir, "package.json"), "utf8")) as { version: string };

// Same guard as upstream: a static import cycle between chunks can blank the app at boot.
function chunkCycleGuardPlugin(): Plugin {
  return {
    name: "t3code:chunk-cycle-guard",
    apply: "build",
    generateBundle(_options, bundle) {
      const done = new Set<string>();
      const visit = (fileName: string, path: Array<string>) => {
        if (done.has(fileName)) return;
        const start = path.indexOf(fileName);
        if (start !== -1) {
          this.error(`Chunk import cycle: ${[...path.slice(start), fileName].join(" -> ")}`);
        }
        const chunk = bundle[fileName];
        if (chunk?.type !== "chunk") return;
        for (const imported of chunk.imports) visit(imported, [...path, fileName]);
        done.add(fileName);
      };
      for (const fileName of Object.keys(bundle)) visit(fileName, []);
    },
  };
}

/** Cupola's icons and web manifest replace upstream's public files of the same name. */
function cupolaBrandFiles(): Plugin {
  return {
    name: "cupola:brand-files",
    apply: "build",
    closeBundle() {
      // A failed build wrote nothing; copying then would throw here and hide the build's own error.
      if (!FS.existsSync(outDir)) return;
      for (const name of FS.readdirSync(brandDir)) {
        FS.copyFileSync(Path.join(brandDir, name), Path.join(outDir, name));
      }
    },
  };
}

const env = (value: string) => JSON.stringify(value);

/** Upstream path to Cupola's module. An upstream module listed twice would silently keep only the last stand-in. */
function standInFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of STAND_INS) {
    const earlier = files[entry.upstream];
    if (earlier !== undefined) {
      throw new Error(
        `src/app/standIns.ts lists ${entry.upstream} twice (${Path.relative(appDir, earlier)} and ${entry.standIn}); merge them into one stand-in.`,
      );
    }
    files[entry.upstream] = Path.join(appDir, entry.standIn);
  }
  return files;
}

export default defineConfig({
  root: webDir,
  base: "/",
  assetsInclude: ["**/*.wasm"],
  plugins: [
    cupolaEntry(Path.join(appDir, "prelude.ts")),
    cupolaModules({
      webDir,
      // Every replaced upstream module, and what each hides, is listed in src/app/standIns.ts.
      files: standInFiles(),
      packages: {
        "@tanstack/react-router": Path.join(appDir, "router.ts"),
        "@t3tools/shared/favicon": Path.join(appDir, "favicon.ts"),
      },
    }),
    resolveFromWebApp(webDir, extensionDir),
    cupolaWording({
      webDir,
      keep: ["components/settings/OpenSourceLicenses.tsx"],
      exact: [
        // The sidebar's header: the mark (Cupola's icon) and the product name beside it.
        { file: "components/sidebar/SidebarChrome.tsx", from: '{"Code"}\n      </span>', to: '{"Cupola"}\n      </span>', count: 1 },
        // The same mark and name on T3's standalone pages (the "Something went wrong." page).
        {
          file: "components/ui/standalone-page.tsx",
          from: '<span className="text-lg font-medium tracking-tight">Code</span>',
          to: '<span className="text-lg font-medium tracking-tight">Cupola</span>',
          count: 1,
        },
        // Cupola collects no usage data (the host runs T3 with its telemetry off); the link beside
        // these is Cupola's policy (src/app/legalLinks.ts).
        {
          file: "components/settings/SettingsPanels.tsx",
          from: '"How we handle your data, including the anonymous usage data Cupola collects."',
          to: '"How Cupola handles your data. It collects no usage data."',
          count: 1,
        },
        // Settings → About → Welcome: the welcome page sets up agents and Projects here. Its phone
        // step is T3 Connect's, which Chrome never offers (hidden/publicConfig.ts), so the row
        // does not promise it.
        {
          file: "components/settings/SettingsPanels.tsx",
          from: '"See your agents, import projects, and set up your phone."',
          to: '"See your agents and import projects."',
          count: 1,
        },
        // A dev server in the details panel's Servers opens as a Chrome tab either way (openDiscoveredPort.ts):
        // there is no browser panel to open it in.
        {
          file: "components/chat/ThreadServersPanel.tsx",
          from: "Open in the browser panel. <Var>{externalClickLabel}</Var> for your browser.",
          to: "Open in a new tab",
          count: 1,
        },
        // T3 Code v0.1.11 wrote this notice as one translated sentence (it was two expressions).
        {
          file: "components/onboarding/WelcomePage.tsx",
          from: 'Cupola collects anonymous usage data to improve the app. To opt out, see the{" "}',
          to: 'Cupola collects no usage data. See the{" "}',
          count: 1,
        },
        // The page shown when the app cannot start (lib/bootError.ts) offers T3's triage command, download
        // page and GitHub issue form. In Chrome it names Cupola's own check and support page instead, and
        // sends no version or platform in the address (T3's issue form took them as query parameters).
        { file: "lib/bootError.ts", from: 'const FALLBACK_TRIAGE_COMMAND = "npx t3 triage";', to: 'const FALLBACK_TRIAGE_COMMAND = "cupola doctor";', count: 1 },
        { file: "lib/bootError.ts", from: 'const DOWNLOAD_URL = "https://t3.codes/download";', to: 'const DOWNLOAD_URL = "https://getcupola.app/beta";', count: 1 },
        {
          file: "lib/bootError.ts",
          from: 'const ISSUE_URL = "https://github.com/pingdotgg/t3code/issues/new";',
          to: 'const ISSUE_URL = "https://getcupola.app/support";',
          count: 1,
        },
        {
          file: "lib/bootError.ts",
          from: [
            '  issue.searchParams.set("template", "bug_report.yml");',
            '  issue.searchParams.set("title", "Cupola failed to start");',
            '  issue.searchParams.set("area", "apps/web");',
            '  issue.searchParams.set("version", `${environment.version} (${environment.channel})`);',
            '  issue.searchParams.set("environment", `${environment.surface}, ${environment.platform}`);',
            "",
          ].join("\n"),
          to: "",
          count: 1,
        },
        {
          file: "lib/bootError.ts",
          from: '"Run this on the computer that runs Cupola. Your agent can check the local logs and help you file a bug report."',
          to: '"Run this in a terminal on the computer that runs Cupola. It checks Cupola there and says what to fix."',
          count: 1,
        },
        { file: "lib/bootError.ts", from: 'link(issue.href, "File a bug report on GitHub")', to: 'link(issue.href, "Contact Cupola support")', count: 1 },
        // The note about several Claude or Codex accounts links T3 Code's FAQ on GitHub; the sentence stands alone.
        {
          file: "components/settings/MultipleAccountsNote.tsx",
          from: [
            ' accounts in Cupola.{" "}',
            "            <a",
            "              href={MULTIPLE_ACCOUNTS_FAQ_URL}",
            '              target="_blank"',
            '              rel="noreferrer"',
            '              className="underline underline-offset-2 hover:text-foreground"',
            "            >",
            "              More info",
            "            </a>",
          ].join("\n"),
          to: " accounts in Cupola.",
          count: 1,
        },
        {
          file: "components/settings/MultipleAccountsNote.tsx",
          from: 'const MULTIPLE_ACCOUNTS_FAQ_URL =\n  "https://github.com/pingdotgg/t3code/blob/main/docs/user/faq.md#can-i-add-a-bunch-of-accounts-for-one-provider";\n',
          to: "",
          count: 1,
        },
      ],
    }),
    withoutDeviceModels(),
    chunkCycleGuardPlugin(),
    // Upstream runs tanstackRouter(), which also regenerates src/routeTree.gen.ts. Upstream commits
    // that file, so only the code splitter runs here and the import stays untouched.
    tanStackRouterCodeSplitter({ autoCodeSplitting: true }),
    react({ compiler: true }),
    tailwindcss(),
    externalizeInlineBootScript(),
    cupolaBrandFiles(),
  ],
  define: {
    // "This computer" is the link in the service worker, never a server at the page's origin.
    "import.meta.env.VITE_HTTP_URL": env(LINK_PRIMARY_HTTP_URL),
    "import.meta.env.VITE_WS_URL": env(LINK_PRIMARY_WS_URL),
    // No T3 Connect, Clerk, relay, tracing, hosted app or desktop updater.
    "import.meta.env.VITE_T3CODE_RELAY_URL": env(""),
    "import.meta.env.VITE_CLERK_PUBLISHABLE_KEY": env(""),
    "import.meta.env.VITE_CLERK_JWT_TEMPLATE": env(""),
    "import.meta.env.VITE_CLERK_CLI_OAUTH_CLIENT_ID": env(""),
    "import.meta.env.VITE_RELAY_OTLP_TRACES_URL": env(""),
    "import.meta.env.VITE_RELAY_OTLP_TRACES_DATASET": env(""),
    "import.meta.env.VITE_RELAY_OTLP_TRACES_TOKEN": env(""),
    "import.meta.env.VITE_HOSTED_APP_URL": env(""),
    "import.meta.env.VITE_HOSTED_APP_CHANNEL": env(""),
    "import.meta.env.VITE_DEV_SERVER_URL": env(""),
    "import.meta.env.T3CODE_DESKTOP_UPDATE_REPOSITORY": env(""),
    "import.meta.env.T3CODE_FEATURE_SECRETS": env(""),
    "import.meta.env.VITE_RELEASE_CHANNEL": env(""),
    "import.meta.env.APP_VERSION": env(webPackage.version),
  },
  resolve: {
    tsconfigPaths: true,
    alias: [
      // Upstream's `~/` alias, also for Cupola's files (src/app) that import upstream's components.
      { find: /^~\//, replacement: `${webDir}/src/` },
    ],
    dedupe: ["react", "react-dom"],
  },
  build: {
    outDir,
    emptyOutDir: true,
    sourcemap: false,
    rolldownOptions: {
      output: {
        // PDF.js resolves decoder modules and ICC data relative to wasmUrl.
        assetFileNames: (asset) =>
          asset.originalFileNames.some((path) => /[/\\]pdfjs-dist[/\\]wasm[/\\]/.test(path))
            ? "assets/pdfjs/[name][extname]"
            : "assets/[name]-[hash][extname]",
      },
    },
  },
  worker: { format: "es" },
});
