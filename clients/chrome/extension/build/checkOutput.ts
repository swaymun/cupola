import * as FS from "node:fs";
import * as Path from "node:path";

import { RENDER_FRAME_PAGE, SANDBOX_FILES } from "./paths.ts";

/**
 * What Manifest V3's default policy for extension pages (`script-src 'self'`) refuses, checked on
 * the built files so a regression fails the build instead of a blank tab.
 */
export const EXTENSION_PAGES_POLICY = "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'";
/**
 * The policy of the one manifest sandbox page, where a page from the computer runs
 * (src/app/sandboxedFrames.ts): an opaque origin with no extension API, whose inline scripts (and
 * its own script files, written in as `data:`) may run. No script comes from any other address.
 */
export const SANDBOX_POLICY =
  "sandbox allow-scripts allow-forms allow-popups allow-downloads; script-src 'self' 'unsafe-inline' 'unsafe-eval' data:; object-src 'none'; child-src 'self'";

export function checkExtensionOutput(outDir: string, appPage: string): Array<string> {
  const problems: Array<string> = [];
  const manifest = JSON.parse(FS.readFileSync(Path.join(outDir, "manifest.json"), "utf8"));
  // One allowance over Chrome's default: upstream's syntax highlighter compiles WebAssembly, which
  // the default refuses (the page then reloads itself forever). Nothing else may be loosened. The
  // sandbox page has its own policy, and is the only page it applies to.
  const policy = { extension_pages: EXTENSION_PAGES_POLICY, sandbox: SANDBOX_POLICY };
  if (JSON.stringify(manifest.content_security_policy) !== JSON.stringify(policy)) {
    problems.push(`manifest.json must set content_security_policy to exactly ${JSON.stringify(policy)}.`);
  }
  if (JSON.stringify(manifest.sandbox) !== JSON.stringify({ pages: [RENDER_FRAME_PAGE] })) {
    problems.push(`manifest.json must set sandbox to exactly {"pages": ["${RENDER_FRAME_PAGE}"]}: only that page may run a computer's page.`);
  }
  for (const file of SANDBOX_FILES) {
    if (!FS.existsSync(Path.join(outDir, file))) problems.push(`${file} was not copied from extension/sandbox (build/build.ts).`);
  }
  for (const key of ["chrome_settings_overrides"]) {
    if (manifest[key] !== undefined) problems.push(`manifest.json sets ${key}, which Cupola does not use.`);
  }
  // Owner decision 2026-11-22: Cupola reads nothing from the Chrome profile or Google account. The
  // identity permissions only drew two initials on the new tab and are a Chrome Web Store
  // Limited Use risk; they must not come back, as required or optional permissions.
  for (const key of ["permissions", "optional_permissions"]) {
    const asked = Array.isArray(manifest[key]) ? (manifest[key] as Array<unknown>) : [];
    for (const permission of asked.filter((name) => typeof name === "string" && /^identity(\.|$)/.test(name))) {
      problems.push(`manifest.json ${key} asks for ${String(permission)}. Cupola does not read the Chrome profile; remove it (build/checkOutput.ts).`);
    }
  }
  // Only Cupola's own pages and the address bar may start a chat (CONTROL.md): no web page may
  // load an extension page or message the worker.
  for (const key of ["web_accessible_resources", "externally_connectable"]) {
    if (manifest[key] !== undefined) {
      problems.push(`manifest.json sets ${key}. A web page could then reach Cupola's pages or worker; see CONTROL.md.`);
    }
  }
  const newTab = manifest.chrome_url_overrides?.newtab;
  if (newTab !== undefined && !FS.existsSync(Path.join(outDir, newTab))) {
    problems.push(`manifest.json overrides the new tab with ${newTab}, which was not built.`);
  }
  for (const icon of [
    ...Object.values(manifest.icons ?? {}),
    ...Object.values(manifest.action?.default_icon ?? {}),
  ]) {
    if (typeof icon !== "string" || !FS.existsSync(Path.join(outDir, icon))) {
      problems.push(`manifest.json names icon ${String(icon)}, which was not copied.`);
    }
  }
  // The licenses page's list (licenses.ts): present, T3 Code first, and packages after it.
  const licenses = Path.join(outDir, "third-party-licenses.json");
  if (!FS.existsSync(licenses)) {
    problems.push("third-party-licenses.json was not written; the licenses page would show an error (build/licenses.ts).");
  } else {
    const list = JSON.parse(FS.readFileSync(licenses, "utf8")) as { entries?: Array<{ name?: string }> };
    if (list.entries?.[0]?.name !== "T3 Code" || list.entries.length < 2) {
      problems.push("third-party-licenses.json must list T3 Code first, then the shipped packages (build/licenses.ts).");
    }
  }
  const worker = manifest.background?.service_worker;
  if (typeof worker !== "string" || !FS.existsSync(Path.join(outDir, worker))) {
    problems.push(`manifest.json names service worker ${worker}, which was not built.`);
  }
  for (const file of FS.readdirSync(outDir).filter((name) => name.endsWith(".html"))) {
    const html = FS.readFileSync(Path.join(outDir, file), "utf8");
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
      const [, attributes = "", body = ""] = match;
      if (!/\bsrc=/.test(attributes) || body.trim() !== "") {
        problems.push(`${file} has an inline <script>. Move it to a file (build/plugins.ts).`);
        continue;
      }
      const source = /\bsrc="([^"]+)"/.exec(attributes)?.[1] ?? "";
      if (/^(https?:)?\/\//.test(source)) {
        problems.push(`${file} loads script from ${source}. Extension pages run packaged code only.`);
      } else if (!FS.existsSync(Path.join(outDir, source))) {
        problems.push(`${file} loads ${source}, which was not built.`);
      }
    }
    if (/<[a-z][^>]*\son[a-z]+\s*=/i.test(html)) {
      problems.push(`${file} has an inline event handler attribute. Attach it from a script file.`);
    }
    if (/\bhttp-equiv=["']?content-security-policy/i.test(html)) {
      problems.push(`${file} sets its own content security policy. Keep Chrome's default.`);
    }
  }
  if (!FS.existsSync(Path.join(outDir, appPage))) problems.push(`${appPage} was not built.`);
  return problems;
}
