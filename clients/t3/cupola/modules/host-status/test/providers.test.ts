// @effect-diagnostics nodeBuiltinImport:off -- T3's provider snapshots are files the tests write.
/**
 * Execution readiness, provider runtimes and runtime capabilities, from what T3's server knows
 * about its providers (its provider snapshots, `<baseDir>/caches/<instanceId>.json`).
 *
 * The Rust tests here are crates/wonderd/src/ingestion.rs `mod tests` (readiness),
 * crates/wonderd/src/provider_runtime.rs `providers_report_runtime_state_and_reconnect_locally`
 * (`GET /api/v1/host/providers`) and crates/wonderd/src/rpc/tests.rs `device_contract`'s
 * `host.providers`, each under its Rust name. In Rust a provider's state is set on its runtime
 * (`set_runtime_incompatible`, a started runtime); here it is a snapshot T3 wrote, or the Codex
 * binary the host was given (`WONDER_CODEX_BIN`). The tests that are not Rust tests say so.
 */
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as RpcCore from "@cupola/module-rpc-core";
import { Protocol } from "@cupola/module-rpc-core";
import { makeTestHost, type TestHost } from "@cupola/module-rpc-core/testing";
import { assert, describe, it } from "@effect/vitest";

import { code, connected, ok, pairedPhone, SESSION_COOKIE, signedChallenge } from "../../rpc-core/test/hostHelpers.ts";
import { layerFromProviderCache, Readiness } from "../src/index.ts";
import { validateHttpContract } from "./contract.ts";

const { codes } = Protocol;

/** `value["a"]["b"]` of serde_json: undefined where the path does not lead. */
function at(value: unknown, ...path: ReadonlyArray<string | number>): unknown {
  let current = value;
  for (const key of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as { readonly [key: string]: unknown })[String(key)];
  }
  return current;
}

type Snapshot = { readonly [key: string]: unknown };

/** A provider snapshot as T3's ProviderRegistry writes it (`writeProviderStatusCache`). */
const snapshot = (driver: string, fields: Snapshot = {}): Snapshot => ({
  instanceId: driver,
  driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-17T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...fields,
});

/** One row of `GET /api/v1/host/providers` for a `snapshot` that is ready, with these differences. */
const row = (fields: Snapshot): Snapshot => ({
  id: "",
  driver: "",
  name: "",
  enabled: true,
  installed: true,
  running: true,
  ready: true,
  starting: false,
  incompatible: false,
  updatePending: false,
  status: "ready",
  signedIn: "authenticated",
  version: "1.0.0",
  detail: null,
  checkedAt: "2026-11-17T00:00:00.000Z",
  ...fields,
});

/** T3's provider status cache folder, holding these snapshots. */
function providerCache(...snapshots: ReadonlyArray<Snapshot>): {
  readonly dir: string;
  readonly write: (...next: ReadonlyArray<Snapshot>) => void;
  readonly remove: () => void;
} {
  const dir = NodeFs.mkdtempSync(NodePath.join(NodeOs.tmpdir(), "cupola-t3-caches-"));
  const write = (...next: ReadonlyArray<Snapshot>) => {
    for (const file of NodeFs.readdirSync(dir)) NodeFs.rmSync(NodePath.join(dir, file));
    for (const entry of next) {
      NodeFs.writeFileSync(NodePath.join(dir, `${String(entry["instanceId"])}.json`), `${JSON.stringify(entry, null, 2)}\n`);
    }
  };
  write(...snapshots);
  return { dir, write, remove: () => NodeFs.rmSync(dir, { recursive: true, force: true }) };
}

/** A Codex binary whose `--version` fails, as the oracle hosts get (`/bin/false`). */
const REFUSED_CODEX = "/bin/false";
/** A Codex binary whose `--version` succeeds. */
const PASSING_CODEX = "/bin/true";

async function hostWith(cacheDir: string | undefined, codexBin?: string): Promise<TestHost> {
  return makeTestHost({
    modules: [RpcCore.layer, layerFromProviderCache(cacheDir)],
    config: { codexBin },
  });
}

const readyz = (host: TestHost) => host.request({ method: "GET", path: "/readyz" });

describe("crates/wonderd/src/ingestion.rs mod tests: readiness", () => {
  // Codex refused, no other provider: the report names the refused runtime in the owner's words,
  // and runtime capabilities says the same.
  it("unsupported_codex_is_reported_not_ready_in_user_language", async () => {
    const cache = providerCache();
    const host = await hostWith(cache.dir, REFUSED_CODEX);
    try {
      const capabilities = await host.owner("GET", "/api/v1/runtime/capabilities");
      assert.deepStrictEqual([capabilities.status, capabilities.text], [503, Readiness.CODEX_UNSUPPORTED_DETAIL]);
      const response = await readyz(host);
      assert.strictEqual(response.status, 503);
      validateHttpContract("executionReadiness", response.json);
      assert.strictEqual(at(response.json, "ready"), false);
      assert.strictEqual(at(response.json, "reason"), "runtime_incompatible");
      assert.deepStrictEqual(at(response.json, "providers"), [
        { id: "codex", ready: false, detail: Readiness.CODEX_UNSUPPORTED_DETAIL, reason: "runtime_incompatible" },
      ]);
    } finally {
      await host.close();
    }
    // Clearing incompatibility alone cannot establish a live transport: a Codex that answers
    // `--version` is not ready until T3 reports it.
    const cleared = await hostWith(cache.dir, PASSING_CODEX);
    try {
      const response = await readyz(cleared);
      assert.strictEqual(response.status, 503);
      assert.strictEqual(at(response.json, "ready"), false);
    } finally {
      await cleared.close();
      cache.remove();
    }
  });

  // One provider Cupola refuses is that provider's problem: while another can run work, `/readyz`
  // stays 200 and names the refused provider. (Rust refuses Claude here; in the fork only the
  // Codex binary can be refused, so Codex is the refused one and Claude, which T3 reports ready,
  // runs work.)
  it("one_refused_provider_keeps_readyz_ready_and_is_reported_on_its_own", async () => {
    const cache = providerCache(snapshot("claudeAgent"));
    const host = await hostWith(cache.dir, REFUSED_CODEX);
    try {
      const response = await readyz(host);
      assert.strictEqual(response.status, 200);
      validateHttpContract("executionReadiness", response.json);
      assert.strictEqual(at(response.json, "ready"), true);
      assert.strictEqual(at(response.json, "reason"), "ready");
      const providers = at(response.json, "providers") as ReadonlyArray<Snapshot>;
      const byId = (id: string) => providers.find((provider) => provider["id"] === id);
      assert.strictEqual(byId("claude")?.["ready"], true);
      assert.strictEqual(byId("codex")?.["ready"], false);
      assert.strictEqual(byId("codex")?.["reason"], "runtime_incompatible");
    } finally {
      await host.close();
      cache.remove();
    }
  });

  it("readiness_reason_separates_missing_runtime_from_recovery", async () => {
    const cache = providerCache();
    const host = await hostWith(cache.dir);
    try {
      const response = await readyz(host);
      assert.strictEqual(at(response.json, "ready"), false);
      assert.strictEqual(at(response.json, "reason"), "runtime_unavailable");
      // A runtime that runs but cannot take work (signed out) is not a missing runtime.
      cache.write(snapshot("codex", { auth: { status: "unauthenticated" } }));
      const recovering = await readyz(host);
      assert.strictEqual(at(recovering.json, "ready"), false);
      assert.strictEqual(at(recovering.json, "reason"), "recovering");
    } finally {
      await host.close();
      cache.remove();
    }
  });
});

describe("crates/wonderd/src/provider_runtime.rs mod tests", () => {
  // The reconnect half of this test (`POST /api/v1/host/providers/{id}/reconnect`) restarts a
  // Rust runtime; in the fork T3 owns its providers, and that route is not this module's.
  it("providers_report_runtime_state_and_reconnect_locally", async () => {
    // In the fork the rows are T3's own providers, so T3 has reported both here.
    const cache = providerCache(snapshot("codex"), snapshot("claudeAgent"));
    const host = await hostWith(cache.dir, REFUSED_CODEX);
    try {
      const refused = await host.request({ method: "GET", path: "/api/v1/host/providers" });
      assert.notStrictEqual(refused.status, 200, "Only the Mac may read runtime state");
      const reply = await host.owner("GET", "/api/v1/host/providers");
      assert.strictEqual(reply.status, 200, reply.text);
      assert.strictEqual(at(reply.json, "providers", 0, "id"), "codex");
      assert.strictEqual(at(reply.json, "providers", 0, "incompatible"), true);
      assert.strictEqual(at(reply.json, "providers", 0, "running"), false);
      assert.strictEqual(at(reply.json, "providers", 0, "detail"), Readiness.CODEX_UNSUPPORTED_DETAIL);
      assert.strictEqual(at(reply.json, "providers", 1, "id"), "claudeAgent");
      assert.strictEqual(at(reply.json, "providers", 1, "running"), true);
      assert.strictEqual(at(reply.json, "providers", 1, "starting"), false);
    } finally {
      await host.close();
      cache.remove();
    }
  });
});

describe("crates/wonderd/src/rpc/tests.rs: host.providers", () => {
  // device_contract: provider runtimes are the computer's to read.
  it("a_paired_device_proves_its_session_and_keeps_todays_limits", async () => {
    const cache = providerCache();
    const host = await makeTestHost({ modules: [RpcCore.layer, layerFromProviderCache(cache.dir)] });
    try {
      const key = await pairedPhone(host);
      const { base } = await host.listen();
      const phone = await connected(`${base.replace("http://", "ws://")}/api/v1/rpc`, {
        origin: host.config.publicOrigin,
        cookie: SESSION_COOKIE,
        "x-wonder-csrf": "csrf-token",
      });
      const challenge = ok(await phone.call("auth.challenge"));
      ok(await phone.call("initialize", { protocolVersion: 1, clientInfo: { name: "phone" }, auth: signedChallenge(key, challenge) }));
      assert.strictEqual(code(await phone.call("host.providers")), codes.forHttpStatus(403));
    } finally {
      await host.close();
      cache.remove();
    }
  });
});

describe("what T3 knows about its providers, as the Rust host reports it", () => {
  // Not a Rust test: the mapping of T3's snapshots, provider by provider.
  it("ready, signed out, failing, disabled and missing providers", async () => {
    const cache = providerCache(
      snapshot("codex"),
      snapshot("claudeAgent", { auth: { status: "unauthenticated" } }),
      snapshot("cursor", { status: "error", message: "Cursor exited." }),
      snapshot("opencode", { installed: false, status: "error" }),
      snapshot("grok", { displayName: "Grok" }),
      snapshot("codex_work", { driver: "codex", instanceId: "codex_work", enabled: false }),
    );
    const host = await hostWith(cache.dir);
    try {
      const response = await readyz(host);
      assert.strictEqual(response.status, 200);
      // `not_set_up` is a provider reason the Rust host sends (ingestion.rs provider_readiness) that
      // the HTTP contract's `executionReadiness` does not list (README, "Known Rust quirks").
      assert.deepStrictEqual(response.json, {
        ready: true,
        detail: "Ready",
        reason: "ready",
        providers: [
          {
            id: "claude",
            ready: false,
            detail: "This agent isn’t set up on your computer yet.",
            reason: "not_set_up",
          },
          { id: "codex", ready: true, detail: "Ready", reason: "ready" },
          { id: "cursor", ready: false, detail: Readiness.RECONNECTING_DETAIL, reason: "runtime_unavailable" },
        ],
      });
      const status = await host.owner("GET", "/api/v1/host/status");
      assert.strictEqual(at(status.json, "state"), "ready");
      assert.deepStrictEqual(at(status.json, "execution"), response.json);

      // Every provider T3 has, as T3 reports it: the four families first, then the rest.
      const providers = await host.owner("GET", "/api/v1/host/providers");
      assert.deepStrictEqual(providers.json, {
        checked: true,
        providers: [
          row({ id: "codex", driver: "codex", name: "Codex" }),
          row({
            id: "codex_work",
            driver: "codex",
            name: "Codex",
            enabled: false,
            running: false,
            ready: false,
            detail: "Turned off in Cupola’s settings.",
          }),
          row({
            id: "claudeAgent",
            driver: "claudeAgent",
            name: "Claude",
            ready: false,
            signedIn: "unauthenticated",
            detail: "Sign in to Claude on this computer.",
          }),
          row({
            id: "opencode",
            driver: "opencode",
            name: "OpenCode",
            installed: false,
            running: false,
            ready: false,
            status: "error",
            detail: "OpenCode is not installed on this computer.",
          }),
          row({
            id: "cursor",
            driver: "cursor",
            name: "Cursor",
            running: false,
            ready: false,
            status: "error",
            detail: "Cursor exited.",
          }),
          row({ id: "grok", driver: "grok", name: "Grok" }),
        ],
      });
    } finally {
      await host.close();
      cache.remove();
    }
  });

  // Not a Rust test: no snapshot written yet (T3 still starting), or no T3 at all.
  it("a host whose T3 has reported nothing has no provider ready", async () => {
    for (const dir of [undefined, NodePath.join(NodeOs.tmpdir(), "cupola-no-such-cache")]) {
      const host = await hostWith(dir);
      try {
        const response = await readyz(host);
        assert.strictEqual(response.status, 503);
        assert.deepStrictEqual(response.json, {
          ready: false,
          detail: Readiness.RECONNECTING_DETAIL,
          reason: "runtime_unavailable",
          providers: [],
        });
        // Nothing is said of a provider T3 has not reported: no row, and `checked` says so.
        const providers = await host.owner("GET", "/api/v1/host/providers");
        assert.deepStrictEqual(providers.json, { checked: false, providers: [] });
      } finally {
        await host.close();
      }
    }
  });

  // Not a Rust test: T3's agents that no Rust family names (an ACP agent here) have no row, but a
  // host whose only agent is one of them takes work; signed out, it is recovering, not missing.
  it("an agent with no Rust family makes the host ready without a row of its own", async () => {
    const acp = snapshot("acpRegistry", { instanceId: "oracleReplay" });
    const cache = providerCache(acp);
    const host = await hostWith(cache.dir);
    try {
      const response = await readyz(host);
      assert.strictEqual(response.status, 200, response.text);
      validateHttpContract("executionReadiness", response.json);
      assert.deepStrictEqual(response.json, { ready: true, detail: "Ready", reason: "ready", providers: [] });
      const status = await host.owner("GET", "/api/v1/host/status");
      assert.strictEqual(at(status.json, "state"), "ready");
      cache.write({ ...acp, auth: { status: "unauthenticated" } });
      const signedOut = await readyz(host);
      assert.deepStrictEqual([signedOut.status, at(signedOut.json, "reason")], [503, "recovering"]);
      cache.write({ ...acp, status: "error" });
      const failing = await readyz(host);
      assert.deepStrictEqual([failing.status, at(failing.json, "reason")], [503, "runtime_unavailable"]);
      cache.write({ ...acp, enabled: false });
      assert.strictEqual((await readyz(host)).status, 503);
    } finally {
      await host.close();
      cache.remove();
    }
  });

  // Not a Rust test: a second instance of a family's driver is that family's, so it cannot make a
  // host whose Codex Cupola refuses ready.
  it("a refused Codex stays refused whatever other Codex instance T3 runs", async () => {
    const cache = providerCache(snapshot("codex_work", { driver: "codex", instanceId: "codex_work" }));
    const host = await hostWith(cache.dir, REFUSED_CODEX);
    try {
      const response = await readyz(host);
      assert.strictEqual(response.status, 503);
      assert.strictEqual(at(response.json, "reason"), "runtime_incompatible");
    } finally {
      await host.close();
      cache.remove();
    }
  });

  // Not a Rust test (LIVE-CHECK-2 finding 4): what is wrong with a provider is T3's own finding, in
  // Cupola's name. No row blames a Cupola runtime: the agents are the programs on the computer.
  it("a provider's detail is what T3 found, never a missing Cupola runtime", async () => {
    const cache = providerCache(
      snapshot("claudeAgent", {
        installed: false,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: "Claude Agent CLI (`claude`) was not found on PATH.",
      }),
      snapshot("cursor", { enabled: false, installed: false, status: "disabled", message: "Cursor is disabled in T3 Code settings." }),
      snapshot("codex", { status: "warning", message: "Codex CLI is out of date." }),
    );
    const host = await hostWith(cache.dir);
    try {
      const reply = await host.owner("GET", "/api/v1/host/providers");
      const rows = at(reply.json, "providers") as ReadonlyArray<Snapshot>;
      assert.deepStrictEqual(
        rows.map((entry) => [entry["id"], entry["running"], entry["ready"], entry["detail"]]),
        [
          ["codex", true, true, "Codex CLI is out of date."],
          ["claudeAgent", false, false, "Claude Agent CLI (`claude`) was not found on PATH."],
          ["cursor", false, false, "Cursor is disabled in Cupola settings."],
        ],
      );
      assert.notMatch(reply.text, /runtime is missing|Reinstall Cupola|T3 Code/);
    } finally {
      await host.close();
      cache.remove();
    }
  });

  // Not a Rust test: a snapshot T3 could not have written is ignored, as T3's own reader does.
  it("an unreadable snapshot is skipped", async () => {
    const cache = providerCache(snapshot("codex"));
    NodeFs.writeFileSync(NodePath.join(cache.dir, "claudeAgent.json"), "{not json");
    NodeFs.writeFileSync(NodePath.join(cache.dir, "notes.txt"), "not a snapshot");
    const host = await hostWith(cache.dir);
    try {
      const response = await readyz(host);
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(at(response.json, "providers"), [{ id: "codex", ready: true, detail: "Ready", reason: "ready" }]);
    } finally {
      await host.close();
      cache.remove();
    }
  });
});

describe("crates/wonderd/src/lib.rs runtime_capabilities", () => {
  // Not a Rust test: the Skills T3's Codex reported, in the Rust host's summary form.
  it("lists the enabled Codex Skills T3 found, and says Apps and MCP status cannot be loaded", async () => {
    const cache = providerCache(
      snapshot("codex", {
        skills: [
          { name: "review", path: "/skills/review", enabled: true, shortDescription: "Review a change", description: "Long" },
          { name: "plain", path: "/skills/plain", enabled: true, description: "Only a description" },
          { name: "bare", path: "/skills/bare", enabled: true },
          { name: "off", path: "/skills/off", enabled: false },
        ],
      }),
    );
    const host = await hostWith(cache.dir);
    try {
      const reply = await host.owner("GET", "/api/v1/runtime/capabilities");
      assert.strictEqual(reply.status, 200, reply.text);
      assert.deepStrictEqual(Object.keys(reply.json as object), ["apps", "skills", "mcpServers", "warnings", "refreshedAt"]);
      assert.deepStrictEqual(at(reply.json, "apps"), []);
      assert.deepStrictEqual(at(reply.json, "skills"), [
        { name: "review", description: "Review a change", enabled: true, pluginId: null },
        { name: "plain", description: "Only a description", enabled: true, pluginId: null },
        { name: "bare", description: "Available Skill", enabled: true, pluginId: null },
      ]);
      assert.deepStrictEqual(at(reply.json, "mcpServers"), []);
      assert.deepStrictEqual(at(reply.json, "warnings"), [
        "Available Apps could not be loaded.",
        "MCP connection status could not be loaded.",
      ]);
      assert.match(String(at(reply.json, "refreshedAt")), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
      // The owner's or a paired device's; nobody else's.
      const refused = await host.request({ method: "GET", path: "/api/v1/runtime/capabilities" });
      assert.deepStrictEqual([refused.status, refused.text], [403, "origin rejected"]);
    } finally {
      await host.close();
      cache.remove();
    }
  });

  // Not a Rust test: Codex not ready is the Rust host's failed start, in its words.
  it("answers 503 with why Codex cannot start", async () => {
    const cache = providerCache(snapshot("codex", { status: "error" }));
    const host = await hostWith(cache.dir);
    try {
      const reply = await host.owner("GET", "/api/v1/runtime/capabilities");
      assert.deepStrictEqual(
        [reply.status, reply.text],
        [503, "Codex could not start on your computer. Check that the Codex CLI is installed and signed in."],
      );
    } finally {
      await host.close();
      cache.remove();
    }
  });
});

// Not a Rust test: the Rust host read usage from its own runtimes. In the fork each provider's
// limits are the ones its harness gave T3 (`usageLimits` on its snapshot); Cupola estimates nothing.
describe("GET /api/v1/account/usage: each provider's limits from T3's snapshots", () => {
  it("lists every enabled provider, with windows or why it has none, and keeps the phone's family shape", async () => {
    const cache = providerCache(
      snapshot("claudeAgent", {
        auth: { status: "authenticated", email: "owner@example.com" },
        usageLimits: {
          checkedAt: "2026-11-28T10:00:00.000Z",
          windows: [
            { id: "five_hour", kind: "session", label: "Session", usedPercent: 14, resetsAt: "2026-11-28T12:00:00.000Z", windowDurationMins: 300 },
            { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 41.5, windowDurationMins: 10080 },
          ],
        },
      }),
      snapshot("codex", { usageLimits: { checkedAt: "2026-11-28T10:00:00.000Z", windows: [], unavailable: { reason: "probeFailed" } } }),
      snapshot("cursor", { usageLimits: { checkedAt: "2026-11-28T10:00:00.000Z", windows: [], unavailable: { reason: "unsupported" } } }),
      snapshot("opencode"),
      snapshot("grok", { enabled: false }),
      snapshot("antigravity", { installed: false }),
    );
    const host = await hostWith(cache.dir);
    try {
      const refused = await host.request({ method: "GET", path: "/api/v1/account/usage" });
      assert.notStrictEqual(refused.status, 200, "Only the owner may read account usage");

      const all = await host.owner("GET", "/api/v1/account/usage");
      assert.strictEqual(all.status, 200, all.text);
      const rows = at(all.json, "providers") as ReadonlyArray<Snapshot>;
      assert.deepStrictEqual(
        rows.map((provider) => [provider["instanceId"], provider["available"], provider["unavailableReason"]]),
        [
          ["codex", false, "probeFailed"],
          ["claudeAgent", true, null],
          ["opencode", false, "unsupported"],
          ["cursor", false, "unsupported"],
        ],
      );
      assert.deepStrictEqual(at(rows[1], "windows", 0), {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent: 14,
        remainingPercent: 86,
        windowDurationMins: 300,
        resetsAt: Date.parse("2026-11-28T12:00:00.000Z"),
      });
      assert.strictEqual(at(rows[1], "accountLabel"), "owner@example.com");

      const claude = await host.owner("GET", "/api/v1/account/usage?agentFamily=claude");
      assert.strictEqual(claude.status, 200, claude.text);
      assert.strictEqual(at(claude.json, "agentFamily"), "claude");
      assert.strictEqual(at(claude.json, "accountKey"), "claude:owner@example.com");
      assert.strictEqual(at(claude.json, "windows", 1, "id"), "seven_day");
      assert.strictEqual(at(claude.json, "windows", 1, "remainingPercent"), 58.5);

      assert.strictEqual((await host.owner("GET", "/api/v1/account/usage?agentFamily=codex")).status, 503);
      assert.strictEqual((await host.owner("GET", "/api/v1/account/usage?agentFamily=cursor")).status, 501);
      assert.strictEqual((await host.owner("GET", "/api/v1/account/usage?agentFamily=grok")).status, 400);
    } finally {
      await host.close();
      cache.remove();
    }
  }, 10_000);
});
