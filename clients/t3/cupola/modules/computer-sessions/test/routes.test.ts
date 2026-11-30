// @effect-diagnostics nodeBuiltinImport:off -- reads this module's own module.json.
/**
 * The module's Layer on a throwaway host: every route module.json names is served, the routes
 * read their extractors in axum's order, and a host that starts ends the views a previous run
 * left open (crates/wonderd/src/main.rs retire_durable_sessions). These have no Rust test of
 * their own: the Rust route table is one file (lib.rs `router`) and its start is `main`.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { Router } from "@cupola/module-rpc-core";
import { makeTestHost } from "@cupola/module-rpc-core/testing";
import { ComputerSessions } from "@cupola/store";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { layer } from "../src/index.ts";
import { session } from "./support.ts";

const declared = (): ReadonlyArray<string> => {
  const manifest: unknown = JSON.parse(
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", "module.json"), "utf8"),
  );
  const routes = (manifest as { readonly httpRoutes?: unknown }).httpRoutes;
  assert.isTrue(Array.isArray(routes));
  return (routes as ReadonlyArray<unknown>).map(String);
};

describe("computer-sessions routes", () => {
  it("serves every route module.json names", async () => {
    const host = await makeTestHost({ modules: [layer] });
    try {
      const served = await host.run(Effect.flatMap(Router.HostRouter, (router) => router.routes));
      for (const route of declared()) assert.include(served, route, route);
      // Only the computer view: Cupola serves no setting for agents' computer use.
      for (const route of served) assert.match(route, /^[A-Z]+ \/api\/v1\/computer\//, route);
    } finally {
      await host.close();
    }
  });

  it("answers the owner at the computer as the Rust handlers do", async () => {
    const host = await makeTestHost({ modules: [layer] });
    try {
      const body = { clientRequestId: "r0", conversationId: "wonder-host-view", hostInstallationId: "x" };
      // `owner_device`: a computer view belongs to a paired device.
      const created = await host.owner("POST", "/api/v1/computer/sessions", body);
      assert.deepStrictEqual([created.status, created.text], [401, "paired device required"]);
      // axum reads the body before the handler runs, so a malformed one is refused first.
      const malformed = await host.owner("POST", "/api/v1/computer/sessions", { conversationId: "c" });
      assert.strictEqual(malformed.status, 422);
      assert.include(malformed.text, "clientRequestId: Missing field");
      // `Query<GenerationQuery>` is read before the handler too.
      const query = await host.owner("GET", "/api/v1/computer/sessions/s?generation=x");
      assert.deepStrictEqual(
        [query.status, query.text],
        [400, "Failed to deserialize query string: invalid digit found in string"],
      );
    } finally {
      await host.close();
    }
  });

  it("a generation or sequence beyond what a row can hold matches nothing", async () => {
    const host = await makeTestHost({ modules: [layer] });
    try {
      // u64::MAX is a valid `generation` on the wire; no stored session has it.
      const read = await host.owner("GET", "/api/v1/computer/sessions/s?generation=18446744073709551615");
      assert.strictEqual(read.status, 401);
      const over = await host.owner("GET", "/api/v1/computer/sessions/s?generation=18446744073709551616");
      assert.deepStrictEqual(
        [over.status, over.text],
        [400, "Failed to deserialize query string: number too large to fit in target type"],
      );
    } finally {
      await host.close();
    }
  });

  it("a host that starts ends the views a previous run left open", async () => {
    // The store first, with a row a stopped host left as live; then this module starts over it.
    const host = await makeTestHost();
    try {
      const after = await host.run(
        Effect.gen(function* () {
          const store = yield* ComputerSessions.ComputerSessionStore;
          const left = yield* store.insertComputerSession(
            session({ hostInstallationId: host.state.hostInstallationId, state: "live" }),
          );
          yield* Effect.scoped(Layer.build(layer));
          return [left.state, yield* store.computerSession(left.id)] as const;
        }),
      );
      assert.strictEqual(after[0], "live");
      assert.strictEqual(Option.getOrThrow(after[1]).state, "ended");
    } finally {
      await host.close();
    }
  });
});
