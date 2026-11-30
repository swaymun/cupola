// @effect-diagnostics nodeBuiltinImport:off -- reads and writes the checked-in route snapshot.
/**
 * The routes and methods this host serves to a phone, as tests/fixtures/phone-routes/host.json
 * records them. scripts/check-phone-routes compares every path and method the phone (apps/ios,
 * apps/native) names with that file, so the file must be what the host serves: this test builds a
 * host with every Cupola module and fails when the two differ.
 *
 * Regenerate after a route change: CUPOLA_WRITE_PHONE_ROUTES=1 pnpm --filter ./cupola/server exec vp test run test/phoneRoutes.test.ts
 */
import * as NodeChild from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Assets from "../../modules/http-bridge/src/assets.ts";
import * as HttpBridge from "../../modules/http-bridge/src/index.ts";
import * as Uploads from "../../modules/http-bridge/src/uploads.ts";
import * as Protocol from "../../modules/rpc-core/src/protocol.ts";
import { HostRouter } from "../../modules/rpc-core/src/router.ts";
import { RpcMethods } from "../../modules/rpc-core/src/server.ts";
import { makeTestHost } from "../../modules/rpc-core/src/testing.ts";
import * as Voice from "../../modules/voice/src/index.ts";
import { cupolaModules } from "../src/modules.generated.ts";
import { T3_IMPORT_PATH } from "../src/t3Import.ts";

const REPO = NodePath.resolve(import.meta.dirname, "../../../../..");
const SNAPSHOT = NodePath.join(REPO, "tests/fixtures/phone-routes/host.json");

/**
 * Groups whose Layer needs T3's own server: http-bridge is added over a stand-in origin, voice's T3
 * routes over a stand-in T3 (its voice mode as is), t3-socket adds no route.
 */
const NEEDS_T3 = new Set(["http-bridge", "voice", "t3-socket"]);

/** `{device_id}` and `{deviceId}` are the same segment: a phone only ever fills it in. */
const shape = (route: string): string => route.replace(/\{[^}]+\}/g, "{}");

describe("the routes a phone may call", () => {
  it("are the ones tests/fixtures/phone-routes/host.json records", async () => {
    const stand = Layer.succeed(Assets.T3Origin, Assets.originOf("http://127.0.0.1:9"));
    const standT3 = Layer.succeed(
      Voice.T3Voice.T3Voice,
      Voice.T3Voice.T3Voice.of({
        origin: "http://127.0.0.1:9",
        tokenFor: Effect.fn("standIn.tokenFor")(function* () {
          return "stand-in";
        }),
      }),
    );
    const host = await makeTestHost({
      modules: [
        ...cupolaModules.filter((entry) => !NEEDS_T3.has(entry.group)).map((entry) => entry.layer),
        HttpBridge.layerOver(stand),
        Voice.layerVoiceMode,
        Voice.T3Voice.layerOver(standT3),
      ] as never,
    });
    try {
      const { served, registered, advertised } = await host.run(
        Effect.gen(function* () {
          const router = yield* HostRouter;
          const methods = yield* RpcMethods;
          return {
            served: yield* router.routes,
            registered: (name: string) => methods.find(name) !== undefined,
            advertised: methods.adverts().flatMap((advert) => advert.methods),
          };
        }),
      );
      const routes = new Set([
        ...served,
        // Served by the server itself (t3Import.ts), which needs T3's database.
        `GET ${T3_IMPORT_PATH}`,
        `POST ${T3_IMPORT_PATH}`,
        // Served by the supervisor's own listener (rescue.ts), before the router.
        "POST /api/v1/rescue/{command}",
      ]);
      const shapes = new Set([...routes].map(shape));
      // A table method is served when the route it calls is, or when the connection itself answers it.
      const methods = Protocol.METHODS.filter((entry) =>
        entry.route !== undefined
          ? shapes.has(shape(entry.route))
          : entry.name === "initialize" || entry.name === "http.request" || registered(entry.name),
      ).map((entry) => entry.name);
      const actual = {
        comment:
          "What this host serves to a phone. Written by clients/t3/cupola/server/test/phoneRoutes.test.ts (CUPOLA_WRITE_PHONE_ROUTES=1); read by scripts/check-phone-routes. Do not edit by hand.",
        routes: [...routes].toSorted(),
        // t3-socket (index.ts) registers t3.open, t3.send and t3.close over T3's socket.
        rpcMethods: [...methods, ...advertised, "t3.open", "t3.send", "t3.close"].toSorted(),
        // T3's own relative URLs the phone receives and maps onto the bridge routes above.
        t3Prefixes: { [Assets.T3_PREFIX]: Assets.ROUTE, [Uploads.T3_PREFIX]: Uploads.ROUTE },
      };
      const text = `${JSON.stringify(actual, null, 2)}\n`;
      if (process.env.CUPOLA_WRITE_PHONE_ROUTES === "1") NodeFS.writeFileSync(SNAPSHOT, text);
      assert.strictEqual(
        NodeFS.readFileSync(SNAPSHOT, "utf8"),
        text,
        "tests/fixtures/phone-routes/host.json is stale: rerun this test with CUPOLA_WRITE_PHONE_ROUTES=1, then scripts/check-phone-routes",
      );
    } finally {
      await host.close();
    }
  });

  it("serve every path and method the phone names (scripts/check-phone-routes)", () => {
    // A route this host stops serving must leave the phone first.
    const run = NodeChild.spawnSync("python3", ["-I", NodePath.join(REPO, "scripts/check-phone-routes")], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.strictEqual(run.status, 0, `${run.stdout}${run.stderr}`);
  });
});
