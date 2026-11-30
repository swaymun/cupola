/**
 * The tables this host enforces are the contract's (allow-list.json), and every name in them is
 * one T3 serves at the imported version: a tag T3 renamed or removed fails here.
 */
import { OrchestrationV2Command, WsRpcGroup } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { drift } from "../scripts/generate-allow-list.ts";
import { ALLOW_LISTS, APPROVAL_HEADER, type Table } from "../src/allowList.ts";
import { tableFor } from "../src/sockets.ts";
import { MODEL } from "./rig.ts";
import * as Vectors from "./vectors.ts";

const file = Vectors.allowList();
const KINDS: ReadonlyArray<Table> = ["phone", "browser"];
const sorted = (values: Iterable<string>): ReadonlyArray<string> => [...values].toSorted();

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

/**
 * Command types the contract allows that T3 v0.1.10 does not have. `thread.worktree.move` is
 * Cupola's own addition in the extension's copy of the contracts (clients/chrome/upstream), which
 * the contract's generator reads; clients/t3/upstream is T3 unchanged, so the host forwards the
 * command and T3 answers with its own decoding failure until the fork adds it.
 */
const NOT_IN_T3: ReadonlySet<string> = new Set(["thread.worktree.move"]);

describe("the allow-list (tests/fixtures/t3-socket/allow-list.json)", () => {
  it("allowList.generated.ts is what the contract's allow-list.json generates", () => {
    const problem = drift();
    if (problem !== undefined) assert.fail(problem);
  });

  it("each kind's tags, command types and signed commands are the contract's", () => {
    assert.strictEqual(file.approvalHeader, APPROVAL_HEADER);
    assert.deepStrictEqual(Object.keys(file.kinds).toSorted(), ["browser", "phone"]);
    for (const kind of KINDS) {
      const expected = file.kinds[kind];
      assert.deepStrictEqual(sorted(ALLOW_LISTS[kind].tags), sorted(Object.values(expected.groups).flat()), kind);
      assert.deepStrictEqual(sorted(ALLOW_LISTS[kind].commands), sorted(expected.commands), kind);
      assert.deepStrictEqual(sorted(ALLOW_LISTS[kind].signedCommands), sorted(expected.signedCommands), kind);
    }
    assert.strictEqual(ALLOW_LISTS.phone.tags.size, 69);
    // The phone's Terminal is T3's (W18-PHONE-T3-RPC): its shells, not clearing or observing one.
    for (const tag of ["subscribeTerminalMetadata", "terminal.open", "terminal.attach", "terminal.write", "terminal.resize", "terminal.close"]) {
      assert.isTrue(ALLOW_LISTS.phone.tags.has(tag), tag);
    }
    assert.isFalse(ALLOW_LISTS.phone.tags.has("terminal.clear"));
    assert.isFalse(ALLOW_LISTS.phone.tags.has("terminal.observe"));
    // Settings > Providers > Update (owner 2026-11-19): T3's own request, which T3 guards itself.
    assert.isTrue(ALLOW_LISTS.phone.tags.has("server.updateProvider"));
    // The model picker (W18-HOST-P0): refresh, a model within the provider, another provider.
    assert.isTrue(ALLOW_LISTS.phone.tags.has("server.refreshProviders"));
    assert.isTrue(ALLOW_LISTS.phone.commands.has("thread.model-selection.set"));
    assert.isTrue(ALLOW_LISTS.phone.commands.has("provider.switch"));
    // The Settled shelf (W18-IOS-SIDEBAR-T3): settle and un-settle; not the auto-settle switch.
    assert.isTrue(ALLOW_LISTS.phone.commands.has("thread.settle"));
    assert.isTrue(ALLOW_LISTS.phone.commands.has("thread.unsettle"));
    // Stop background work (W18-PHONE-STOP-BACKGROUND): T3's thread.stop.
    assert.isTrue(ALLOW_LISTS.phone.commands.has("thread.stop"));
    // The Snoozed shelf (W18-PHONE-SNOOZE-SHELF): snooze until a time, and wake.
    assert.isTrue(ALLOW_LISTS.phone.commands.has("thread.snooze"));
    assert.isTrue(ALLOW_LISTS.phone.commands.has("thread.unsnooze"));
    assert.isFalse(ALLOW_LISTS.phone.commands.has("thread.auto-settle.set"));
    assert.isFalse(ALLOW_LISTS.phone.commands.has("thread.worktree.move"));
    assert.isFalse(ALLOW_LISTS.phone.tags.has("server.signalProcess"));
    assert.strictEqual(ALLOW_LISTS.phone.commands.size, 30);
    // A chat's dev servers in Chrome (W18-CHROME-DEV-SERVERS): the read-only list, not T3's
    // Playwright preview or stopping a server.
    assert.isTrue(ALLOW_LISTS.browser.tags.has("subscribeDiscoveredLocalServers"));
    assert.isFalse(ALLOW_LISTS.browser.tags.has("preview.open"));
    assert.isFalse(ALLOW_LISTS.browser.tags.has("preview.stopLocalServer"));
    assert.isFalse(ALLOW_LISTS.phone.tags.has("subscribeDiscoveredLocalServers"));
    assert.strictEqual(ALLOW_LISTS.browser.tags.size, 233);
    assert.strictEqual(ALLOW_LISTS.browser.commands.size, 41);
  });

  it("every allowed tag and command type exists in T3's contracts at the imported version", () => {
    const tags = new Set(WsRpcGroup.requests.keys());
    const commands = t3CommandTypes();
    assert.isAbove(tags.size, 200);
    assert.isAbove(commands.size, 39);
    for (const kind of KINDS) {
      for (const tag of ALLOW_LISTS[kind].tags) assert.isTrue(tags.has(tag), `${kind}: T3 has no tag ${tag}`);
      for (const command of ALLOW_LISTS[kind].commands) {
        if (NOT_IN_T3.has(command)) continue;
        assert.isTrue(commands.has(command), `${kind}: T3 has no command type ${command}`);
      }
    }
    // The exception stays exact: once the fork's T3 has the command, this fails and the entry goes.
    for (const command of NOT_IN_T3) assert.isFalse(commands.has(command), `${command} is in T3 now`);
    assert.isTrue(ALLOW_LISTS.browser.commands.has("thread.worktree.move"));
    assert.isFalse(ALLOW_LISTS.phone.commands.has("thread.worktree.move"));
  });

  it("what the browser is refused by design is in neither of its tables", () => {
    const refusedTags = Object.keys(file.browserRefusedByDesign.tags);
    const refusedCommands = Object.keys(file.browserRefusedByDesign.commands);
    assert.strictEqual(refusedTags.length, 27);
    assert.strictEqual(refusedCommands.length, 2);
    for (const tag of refusedTags) assert.isFalse(ALLOW_LISTS.browser.tags.has(tag), tag);
    for (const command of refusedCommands) assert.isFalse(ALLOW_LISTS.browser.commands.has(command), command);
  });

  it("what the browser is refused by design the phone is refused too", () => {
    for (const tag of Object.keys(file.browserRefusedByDesign.tags)) assert.isFalse(ALLOW_LISTS.phone.tags.has(tag), tag);
    for (const command of Object.keys(file.browserRefusedByDesign.commands)) {
      assert.isFalse(ALLOW_LISTS.phone.commands.has(command), command);
    }
  });

  it("a tablet uses the phone's table, a browser the browser's, anything else the phone's", () => {
    assert.strictEqual(tableFor(MODEL.phone), "phone");
    assert.strictEqual(tableFor(MODEL.tablet), "phone");
    assert.strictEqual(tableFor(MODEL.browser), "browser");
    assert.strictEqual(tableFor(undefined), "phone");
  });
});
