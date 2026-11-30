// @effect-diagnostics nodeBuiltinImport:off -- a throwaway host's data folder and a stand-in release on loopback.
/**
 * `cupola setup --cloudflared` against a real host's routes (the relay module in a test host) and a
 * stand-in release server on this box: it reports the question without answering it, asks in the
 * terminal, and waits while the host downloads and checks the pinned release.
 */
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import * as RpcCore from "@cupola/module-rpc-core";
import { makeTestHost, TEST_CAPABILITY, type TestHost } from "@cupola/module-rpc-core/testing";
import { assert, describe, it } from "@effect/vitest";

import * as RelayModule from "../../modules/relay/src/index.ts";
import { downloadServer, type Downloads, sha256, tempDir, versionedCloudflared } from "../../modules/relay/test/helpers.ts";
import { Local } from "../src/local.ts";
import { relayCloudflared, relayCloudflaredText } from "../src/relayCloudflared.ts";

const { Relay, Cloudflared } = RelayModule;

async function hostWithRelease(): Promise<{ host: TestHost; local: Local; downloads: Downloads; close: () => Promise<void> }> {
  const scratch = tempDir();
  const release = Buffer.from(versionedCloudflared(Cloudflared.PINNED_VERSION, NodePath.join(scratch, "runs.log")));
  const downloads = await downloadServer(release);
  const host = await makeTestHost({
    modules: [
      RpcCore.layer,
      RelayModule.layerWith({
        cloudflared: Relay.Cloudflared.search([NodePath.join(scratch, "empty")]),
        worker: "",
        timing: Relay.defaultTiming(),
        install: { platform: process.platform, arch: process.arch, asset: { url: downloads.url, sha256: sha256(release), archive: "binary" } },
      }),
    ],
  });
  const { base } = await host.listen();
  const local = new Local(base, TEST_CAPABILITY);
  return {
    host,
    local,
    downloads,
    close: async () => {
      local.close();
      await host.close();
      await downloads.close();
      NodeFs.rmSync(scratch, { recursive: true, force: true });
    },
  };
}

describe("cupola setup --cloudflared", () => {
  it("reports the question without answering it, then asks in the terminal and waits for the download", async () => {
    const t = await hostWithRelease();
    try {
      const request = (method: "GET" | "POST", path: string, body?: unknown) => t.local.request(method, path, body);
      const unanswered = await relayCloudflared(request, { choice: undefined });
      assert.strictEqual(unanswered.state, "needed");
      assert.strictEqual(unanswered.question, Relay.CLOUDFLARED_QUESTION);
      assert.strictEqual(
        relayCloudflaredText(unanswered),
        `${Relay.CLOUDFLARED_QUESTION} Run \`cupola setup --cloudflared yes\` to download it, or \`--cloudflared no\` to install it yourself.`,
      );
      assert.deepStrictEqual(t.downloads.requests, []);

      const prompts: Array<string> = [];
      const replies = ["maybe", "y"];
      const installed = await relayCloudflared(request, {
        choice: undefined,
        ask: (prompt) => {
          prompts.push(prompt);
          return Promise.resolve(replies.shift());
        },
        pollMs: 20,
      });
      assert.deepStrictEqual(prompts, [`${Relay.CLOUDFLARED_QUESTION} [y/N] `, `${Relay.CLOUDFLARED_QUESTION} [y/N] `]);
      assert.strictEqual(installed.state, "ready");
      assert.strictEqual(installed.source, "managed");
      assert.strictEqual(relayCloudflaredText(installed), `cloudflared is ready: Cupola's copy, version ${Cloudflared.PINNED_VERSION}.`);
      assert.deepStrictEqual(t.downloads.requests, ["GET /cloudflared"]);
    } finally {
      await t.close();
    }
  });

  it("--no records the answer and says how to install it by hand", async () => {
    const t = await hostWithRelease();
    try {
      const shown = await relayCloudflared((method, path, body) => t.local.request(method, path, body), { choice: false });
      assert.strictEqual(shown.state, "declined");
      assert.strictEqual(relayCloudflaredText(shown), Relay.NO_CLOUDFLARED_MESSAGE);
      assert.deepStrictEqual(t.downloads.requests, []);
    } finally {
      await t.close();
    }
  });
});
