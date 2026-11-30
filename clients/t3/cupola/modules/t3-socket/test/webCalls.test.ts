// @effect-diagnostics nodeBuiltinImport:off -- reads T3's web app sources from the repository.
/**
 * Every request tag and dispatch command type T3's web app names is either in the browser's table
 * or refused by design with a reason (allow-list.json `browserRefusedByDesign`). A T3 pull that adds
 * a call fails here, naming the tag, instead of showing "This isn't available from this device" in
 * the extension.
 */
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import { ORCHESTRATION_V2_WS_METHODS, OrchestrationV2Command, WS_METHODS } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { ALLOW_LISTS } from "../src/allowList.ts";
import * as Vectors from "./vectors.ts";

const UPSTREAM = NodePath.resolve(import.meta.dirname, "../../../../upstream");
/** What the extension's pages are built from (clients/chrome/README.md). */
const WEB_SOURCES = ["apps/web/src", "packages/client-runtime/src"];
const COMMANDS_FILE = "packages/client-runtime/src/operations/commands.ts";

const sourceFiles = (dir: string): ReadonlyArray<string> =>
  NodeFs.readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((name) => /\.tsx?$/.test(name) && !/\.test\.|\.browser\./.test(NodePath.basename(name)))
    .map((name) => NodePath.join(dir, name))
    .toSorted();

const methodTables: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  WS_METHODS,
  ORCHESTRATION_V2_WS_METHODS,
};
const allTags: ReadonlySet<string> = new Set(Object.values(methodTables).flatMap((table) => Object.values(table)));

/** Each tag the web app names, with the first file that names it. */
const webTags = (): ReadonlyMap<string, string> => {
  const found = new Map<string, string>();
  for (const root of WEB_SOURCES) {
    for (const file of sourceFiles(NodePath.join(UPSTREAM, root))) {
      const text = NodeFs.readFileSync(file, "utf8");
      const where = NodePath.relative(UPSTREAM, file);
      for (const [, table = "", key = ""] of text.matchAll(/\b(WS_METHODS|ORCHESTRATION_V2_WS_METHODS)\.(\w+)/g)) {
        const tag = methodTables[table]?.[key];
        if (tag !== undefined && !found.has(tag)) found.set(tag, where);
      }
      for (const [, literal = ""] of text.matchAll(/"([A-Za-z][\w.-]+)"/g)) {
        if (allTags.has(literal) && !found.has(literal)) found.set(literal, where);
      }
    }
  }
  return found;
};

/** The `type` literal of each member of T3's command union. */
const t3CommandTypes = (): ReadonlySet<string> => {
  const types = new Set<string>();
  for (const member of OrchestrationV2Command.members) {
    const literal: unknown = member.fields.type.ast;
    const value =
      typeof literal === "object" && literal !== null && "literal" in literal ? literal.literal : undefined;
    if (typeof value === "string") types.add(value);
  }
  return types;
};

/** The dispatch command types T3's client builds: its literals that are members of T3's union. */
const webCommands = (): ReadonlySet<string> => {
  const text = NodeFs.readFileSync(NodePath.join(UPSTREAM, COMMANDS_FILE), "utf8");
  const union = t3CommandTypes();
  const names = new Set<string>();
  for (const [, name = ""] of text.matchAll(/"([\w.-]+)"/g)) if (union.has(name)) names.add(name);
  return names;
};

describe("what T3's web app calls (clients/t3/upstream/apps/web)", () => {
  const refused = Vectors.allowList().browserRefusedByDesign;

  it("every tag it names is allowed for the browser or refused by design with a reason", () => {
    const tags = webTags();
    assert.isAbove(tags.size, 200, "the scan found T3's calls");
    const unaccounted = [...tags]
      .filter(([tag]) => !ALLOW_LISTS.browser.tags.has(tag) && refused.tags[tag] === undefined)
      .map(([tag, where]) => `${tag} (${where})`);
    assert.deepStrictEqual(
      unaccounted,
      [],
      "T3's web app calls tags the browser table neither allows nor refuses by design: add each to " +
        "tests/fixtures/t3-socket/generate.py (allowed, or BROWSER_REFUSED with a reason), " +
        "rerun it, and mirror the browser table in src/allowList.ts",
    );
    for (const [tag, reason] of Object.entries(refused.tags)) {
      assert.isTrue(tags.has(tag), `${tag} is refused by design but T3's web app no longer calls it`);
      assert.isAbove(reason.length, 0, `${tag} has no reason`);
    }
  });

  it("every dispatch command type it builds is allowed for the browser or refused by design", () => {
    const commands = webCommands();
    assert.isAbove(commands.size, 30, "the scan found T3's commands");
    const unaccounted = [...commands].filter(
      (command) => !ALLOW_LISTS.browser.commands.has(command) && refused.commands[command] === undefined,
    );
    assert.deepStrictEqual(
      unaccounted,
      [],
      "T3's client builds command types the browser neither allows nor refuses by design: add each to " +
        "generate.py and src/allowList.ts",
    );
  });

  it("the owner's welcome and settings calls reach T3", () => {
    for (const tag of ["agentSessions.scan", "agentSessions.import", "sourceControl.cloneRepository", "server.getNpmRelease"]) {
      assert.isTrue(ALLOW_LISTS.browser.tags.has(tag), tag);
      assert.isFalse(ALLOW_LISTS.phone.tags.has(tag), `${tag} stays off the phone`);
    }
    for (const tag of ["cloud.installRelayClient", "peerLinks.link", "guestShare.create", "preview.open",
      "server.updateServer", "server.commitDesktopUpdate", "server.checkOtlpEndpoint"]) {
      assert.isFalse(ALLOW_LISTS.browser.tags.has(tag), tag);
      assert.isDefined(refused.tags[tag], tag);
    }
  });
});
