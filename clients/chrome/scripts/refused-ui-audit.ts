/**
 * Which of T3's RPC tags and `orchestration.dispatchCommand` command types the host refuses to a
 * browser (clients/t3/cupola/modules/t3-socket/src/allowList.ts, the `browser` table), and which of
 * T3's web app and client-runtime files name each one: the starting point for deciding whether a
 * control that would fail in Chrome is hidden (src/app/standIns.ts) or reported (SEAM.md, "What
 * Cupola hides in Chrome").
 *
 *   bun clients/chrome/scripts/refused-ui-audit.ts          the check (part of `bun run check`)
 *   bun clients/chrome/scripts/refused-ui-audit.ts --list   also each refused name and the files that name it
 *
 * Reads T3's contracts at the imported version (WsRpcGroup, OrchestrationV2Command), so a T3 pull
 * that adds a tag shows it here. It exits 1 when a refused tag is missing from the audit table in
 * SEAM.md, so the table cannot fall behind the host's.
 */
import * as FS from "node:fs";
import * as Path from "node:path";

const repo = Path.resolve(import.meta.dirname, "../../..");
const upstream = Path.join(repo, "clients/t3/upstream");
const { WsRpcGroup, OrchestrationV2Command, WS_METHODS } = (await import(
  Path.join(upstream, "packages/contracts/src/index.ts")
)) as typeof import("../../t3/upstream/packages/contracts/src/index.ts");
const { ALLOW_LISTS } = (await import(
  Path.join(repo, "clients/t3/cupola/modules/t3-socket/src/allowList.ts")
)) as typeof import("../../t3/cupola/modules/t3-socket/src/allowList.ts");

const browser = ALLOW_LISTS.browser;
const refusedTags = [...WsRpcGroup.requests.keys()].filter((tag) => !browser.tags.has(tag));
const commandTypes = OrchestrationV2Command.members.flatMap((member) => {
  const literal: unknown = member.fields.type.ast;
  const value = typeof literal === "object" && literal !== null && "literal" in literal ? literal.literal : undefined;
  return typeof value === "string" ? [value] : [];
});
const refusedCommands = commandTypes.filter((type) => !browser.commands.has(type));

const roots = ["apps/web/src", "packages/client-runtime/src"].map((dir) => Path.join(upstream, dir));
const sources: Array<{ path: string; text: string }> = [];
const walk = (dir: string) => {
  for (const entry of FS.readdirSync(dir, { withFileTypes: true })) {
    const path = Path.join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      sources.push({ path: Path.relative(upstream, path), text: FS.readFileSync(path, "utf8") });
    }
  }
};
roots.forEach(walk);

const methodKey = new Map(Object.entries(WS_METHODS as Record<string, string>).map(([key, tag]) => [tag, key]));
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const users = (patterns: ReadonlyArray<RegExp>) =>
  sources.filter(({ text }) => patterns.some((pattern) => pattern.test(text))).map(({ path }) => path);

const list = process.argv.includes("--list");
if (list) console.log("Refused RPC tags (browser table):");
for (const tag of list ? refusedTags : []) {
  const key = methodKey.get(tag);
  const patterns = [new RegExp(`"${escape(tag)}"`), ...(key ? [new RegExp(`WS_METHODS\\.${key}\\b`)] : [])];
  console.log(`- ${tag}: ${users(patterns).join(", ") || "(no web or client-runtime file names it)"}`);
}
if (list) console.log("\nRefused dispatch command types (browser table):");
for (const type of list ? refusedCommands : []) {
  console.log(`- ${type}: ${users([new RegExp(`["'\`]${escape(type)}["'\`]`)]).join(", ") || "(no file names it)"}`);
}

const seam = FS.readFileSync(Path.join(repo, "clients/chrome/extension/SEAM.md"), "utf8");
const missing = [...refusedTags, ...refusedCommands].filter((name) => !seam.includes(`\`${name}\``));
if (missing.length > 0) {
  console.error(
    `\nrefused-ui-audit: SEAM.md's refused-call table does not name ${missing.join(", ")}. Find the control that sends each (run with --list), hide it with a stand-in in src/app/standIns.ts or report why it stays, and add a row.`,
  );
  process.exit(1);
}
console.log(`refused-ui-audit: all ${refusedTags.length} refused tags and ${refusedCommands.length} refused command types are in SEAM.md.`);
