// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- a stand-in for OpenAI on loopback, the host's log files, and session ends on the wall clock the host reads.
/**
 * The tests of crates/wonderd/src/voice.rs `mod tests`, each under its Rust name, against this
 * module's routes on a test host. OpenAI is a loopback stand-in that accepts only `KEY`, records
 * each request and answers like the real API, including an error that quotes the key.
 */
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import type { Router } from "@cupola/module-rpc-core";
import { makeTestHost, type TestHost } from "@cupola/module-rpc-core/testing";
import * as SecretsStore from "@cupola/module-secrets-store";
import { Voice as VoiceTables } from "@cupola/store";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { layerServices, layerWith, makeHandlers, makeVoice, type VoiceShape } from "../src/index.ts";
import {
  billedSeconds,
  CLIENT_SECRET_SECONDS,
  DEFAULT_MODEL,
  DEVICE_MINTS_MAX,
  PANEL_MINTS_MAX,
  plausibleKey,
  sessionRequest,
  transcriptionPrompt,
  usageCost,
  validModel,
} from "../src/voice.ts";
import { repositoryFile, validateHttpContract } from "./contract.ts";

const KEY = "sk-test-not-a-real-key";
const PANEL = "panel-0001";

/** Endpoint, Authorization header and JSON body of one request. */
type Call = readonly [name: string, auth: string | undefined, body: unknown];

interface OpenAiMock {
  readonly base: string;
  readonly calls: Call[];
  readonly close: () => Promise<void>;
}

async function mockOpenAi(): Promise<OpenAiMock> {
  const calls: Call[] = [];
  const answer = (response: NodeHttp.ServerResponse, status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
  // OpenAI's real 401 quotes a masked fragment of the key it got.
  const rejection = (response: NodeHttp.ServerResponse, auth: string | undefined) =>
    answer(response, 401, { error: { message: `Incorrect API key provided: ${auth ?? ""}` } });
  const server = NodeHttp.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const auth = request.headers.authorization;
      const url = request.url ?? "";
      if (request.method === "GET" && url.startsWith("/v1/models/")) {
        calls.push(["models", auth, undefined]);
        if (auth === `Bearer ${KEY}`) answer(response, 200, { id: DEFAULT_MODEL });
        else rejection(response, auth);
        return;
      }
      if (request.method === "POST" && url === "/v1/realtime/client_secrets") {
        calls.push(["client_secrets", auth, JSON.parse(Buffer.concat(chunks).toString("utf8"))]);
        if (auth === `Bearer ${KEY}`) {
          answer(response, 200, { value: "ek_shortlived", expires_at: 1_900_000_000, session: {} });
        } else rejection(response, auth);
        return;
      }
      response.writeHead(404);
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

interface Fixture {
  readonly host: TestHost;
  readonly voice: VoiceShape;
  readonly mock: OpenAiMock;
  readonly keys: SecretsStore.SecretItem;
  readonly close: () => Promise<void>;
}

async function fixture(): Promise<Fixture> {
  const mock = await mockOpenAi();
  const keys = SecretsStore.memoryItem();
  const voice = makeVoice({ keys, apiBase: mock.base, model: DEFAULT_MODEL });
  const host = await makeTestHost({ modules: [layerWith(voice)] });
  return {
    host,
    voice,
    mock,
    keys,
    close: async () => {
      await host.close();
      await mock.close();
    },
  };
}

const readKey = (f: Fixture) => f.host.run(f.keys.read);
const writeKey = (f: Fixture, key: string) => f.host.run(f.keys.write(key));

async function call(
  host: TestHost,
  method: string,
  path: string,
  body: unknown,
  local: boolean,
): Promise<readonly [number, string]> {
  const answer = await host.request({
    method,
    path,
    body,
    headers: local ? { "x-wonder-loopback-capability": host.config.loopbackCapability } : {},
  });
  return [answer.status, answer.text];
}

const mint = (host: TestHost, panel: string) =>
  call(host, "POST", "/api/v1/voice/sessions", { panelId: panel }, true);

function logs(host: TestHost): string {
  const folder = NodePath.join(host.config.dataDir, "logs");
  if (!NodeFS.existsSync(folder)) return "";
  return NodeFS.readdirSync(folder)
    .map((name) => NodeFS.readFileSync(NodePath.join(folder, name), "utf8"))
    .join("");
}

/** Calls a handler as a paired device would reach it. */
function paired(device: string, method: string, path: string, body?: string): Router.RouteContext {
  return {
    request: {
      method,
      path,
      query: undefined,
      headers: {},
      body: new TextEncoder().encode(body ?? ""),
    },
    params: {},
    authority: {
      localOwner: false,
      owner: true,
      device: { deviceId: device, sessionBinding: "" },
      matchedOrigin: "https://wonder.example.ts.net",
    },
  };
}

const handlers = (f: Fixture) => makeHandlers.pipe(Effect.provide(layerServices(f.voice)));

async function deviceMint(f: Fixture, device: string, body: unknown): Promise<readonly [number, string]> {
  const response = await f.host.run(
    Effect.flatMap(handlers(f), (handlers) =>
      handlers.createSession(paired(device, "POST", "/api/v1/voice/sessions", JSON.stringify(body))),
    ),
  );
  return [response.status, Buffer.from(response.body).toString("utf8")];
}

async function endPanel(f: Fixture, device: string, panel: string): Promise<number> {
  const context = { ...paired(device, "DELETE", `/api/v1/voice/panels/${panel}`), params: { panel } };
  const response = await f.host.run(Effect.flatMap(handlers(f), (handlers) => handlers.endPanel(context)));
  return response.status;
}

const mintsSent = (mock: OpenAiMock) => mock.calls.filter(([name]) => name === "client_secrets").length;

const fixtureJson = (): Record<string, unknown> =>
  JSON.parse(repositoryFile("packages/protocol/fixtures/voice-v1.json")) as Record<string, unknown>;

const parse = (text: string): Record<string, unknown> => {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { text };
  }
};

const nowSeconds = () => Math.trunc(Date.now() / 1000);

async function putSettings(host: TestHost, change: unknown): Promise<readonly [number, Record<string, unknown>]> {
  const [status, text] = await call(host, "PUT", "/api/v1/voice/settings", change, true);
  return [status, parse(text)];
}

async function report(host: TestHost, panel: string, body: unknown): Promise<readonly [number, Record<string, unknown>]> {
  const [status, text] = await call(host, "POST", `/api/v1/voice/panels/${panel}/usage`, body, true);
  return [status, parse(text)];
}

const today = (value: Record<string, unknown>) => value["today"] as Record<string, unknown>;

describe("crates/wonderd/src/voice.rs mod tests", () => {
  // Contract: the owner's words reach the transcriber as its prompt, capped at 100; no words
  // means no prompt.
  it("dictionary_becomes_transcription_prompt", () => {
    const transcription = (body: unknown) =>
      (((((body as Record<string, unknown>)["session"] as Record<string, unknown>)["audio"] as Record<string, unknown>)[
        "input"
      ] as Record<string, unknown>)["transcription"] as Record<string, unknown>);
    const none = sessionRequest("m", []);
    assert.isUndefined(transcription(none)["prompt"]);
    const words = Array.from({ length: 150 }, (_, n) => `w${n}`);
    const body = sessionRequest("m", ["T3", "Cupola"]);
    assert.strictEqual(transcription(body)["prompt"], "The speaker may use these words and names: T3, Cupola.");
    const prompt = transcriptionPrompt(words);
    assert.isDefined(prompt);
    assert.isTrue(prompt!.includes("w99") && !prompt!.includes("w100"));
  });

  // Contract: every voice route requires the owner (this Mac's loopback capability or a paired
  // device session); none answers anonymously.
  it("voice_routes_require_an_owner", async () => {
    const f = await fixture();
    try {
      await writeKey(f, KEY);
      for (const [method, path, body] of [
        ["GET", "/api/v1/voice", undefined],
        ["POST", "/api/v1/voice/sessions", { panelId: PANEL }],
        ["PUT", "/api/v1/voice/openai-key", { apiKey: KEY }],
        ["DELETE", "/api/v1/voice/openai-key", undefined],
      ] as const) {
        const [status, text] = await call(f.host, method, path, body, false);
        assert.isTrue(status === 401 || status === 403, `${method} ${path} answered ${status} without an owner`);
        assert.isTrue(!text.includes("ek_") && !text.includes(KEY));
      }
      assert.deepStrictEqual(f.mock.calls, [], "nothing reached OpenAI");
      assert.strictEqual(await readKey(f), KEY, "key untouched");
    } finally {
      await f.close();
    }
  });

  // Contract: the key goes into the store after OpenAI accepts it, minting returns only an
  // ephemeral secret, and neither responses nor logs carry the key.
  it("saved_key_mints_ephemeral_secrets_without_leaking", async () => {
    const f = await fixture();
    try {
      let [status, text] = await call(f.host, "GET", "/api/v1/voice", undefined, true);
      assert.strictEqual(status, 200);
      assert.include(text, `"configured":false`);

      [status, text] = await mint(f.host, PANEL);
      assert.strictEqual(status, 409, `no key yet: ${text}`);
      assert.include(text, "Add an OpenAI API key");

      [status, text] = await call(f.host, "PUT", "/api/v1/voice/openai-key", { apiKey: `  ${KEY}\n` }, true);
      assert.strictEqual(status, 200, text);
      assert.include(text, `"configured":true`);
      assert.notInclude(text, KEY);
      validateHttpContract("voiceStatus", JSON.parse(text));
      assert.strictEqual(await readKey(f), KEY, "trimmed key stored");

      [status, text] = await mint(f.host, PANEL);
      assert.strictEqual(status, 200, text);
      const body = JSON.parse(text) as Record<string, unknown>;
      validateHttpContract("voiceSession", body);
      assert.strictEqual(body["clientSecret"], "ek_shortlived");
      assert.strictEqual(body["model"], DEFAULT_MODEL);
      assert.strictEqual(body["url"], `wss://api.openai.com/v1/realtime?model=${DEFAULT_MODEL}`);
      assert.notInclude(text, KEY);

      const minted = f.mock.calls.find(([name]) => name === "client_secrets");
      assert.isDefined(minted, "minted with OpenAI");
      const [, auth, sent] = minted!;
      assert.strictEqual(auth, `Bearer ${KEY}`);
      const request = sent as Record<string, Record<string, unknown>>;
      assert.strictEqual((request["expires_after"] as Record<string, unknown>)["seconds"], CLIENT_SECRET_SECONDS);
      assert.strictEqual(request["session"]!["type"], "realtime");
      assert.strictEqual(request["session"]!["model"], DEFAULT_MODEL);
      // The minted session must finish spoken commands automatically with the measured
      // prompt-turn setting, not the slower default timeout.
      const detection = (((request["session"]!["audio"] as Record<string, unknown>)["input"] as Record<string, unknown>)[
        "turn_detection"
      ] as Record<string, unknown>);
      assert.strictEqual(detection["type"], "semantic_vad");
      assert.strictEqual(detection["eagerness"], "high");
      assert.strictEqual(detection["create_response"], true);

      [status, text] = await call(f.host, "DELETE", "/api/v1/voice/openai-key", undefined, true);
      assert.strictEqual(status, 200);
      assert.include(text, `"configured":false`);
      assert.isUndefined(await readKey(f));

      const log = logs(f.host);
      assert.include(log, "voice.session_minted", "minting is logged");
      assert.isTrue(!log.includes(KEY) && !log.includes("sk-proj"), "key in logs");
      assert.notInclude(log, "ek_shortlived", "secret in logs");
    } finally {
      await f.close();
    }
  });

  // Contract: a key OpenAI refuses is not stored, and OpenAI's error text, which quotes the key,
  // is not passed back.
  it("rejected_keys_are_not_stored_or_echoed", async () => {
    const f = await fixture();
    try {
      const wrong = "sk-test-refused-by-api";
      let [status, text] = await call(f.host, "PUT", "/api/v1/voice/openai-key", { apiKey: wrong }, true);
      assert.strictEqual(status, 422);
      assert.include(text, "did not accept");
      assert.isTrue(!text.includes(wrong) && !text.includes("Incorrect API key"));
      assert.isUndefined(await readKey(f));

      [status] = await call(f.host, "PUT", "/api/v1/voice/openai-key", { apiKey: "not a key" }, true);
      assert.strictEqual(status, 422);

      // A stored key that OpenAI later refuses: the mint fails cleanly.
      await writeKey(f, wrong);
      [status, text] = await mint(f.host, PANEL);
      assert.strictEqual(status, 502);
      assert.include(text, "no longer accepts");
      assert.isTrue(!text.includes(wrong) && !text.includes("Incorrect API key"));
      assert.notInclude(logs(f.host), wrong);
    } finally {
      await f.close();
    }
  });

  // Contract: a secret is minted only for an open voice panel of the device asking, within the
  // panel's session limit and reconnect allowance; each refusal reaches neither OpenAI nor the
  // logs' secrets and says why.
  it("mints_need_an_open_panel_within_its_limit", async () => {
    const f = await fixture();
    try {
      await writeKey(f, KEY);
      for (const body of [{}, { panelId: "short" }, { panelId: "panel 0001" }]) {
        const [status, text] = await deviceMint(f, "phone", body);
        assert.strictEqual(status, 409);
        assert.include(text, "Update Cupola on this phone");
      }
      assert.strictEqual(mintsSent(f.mock), 0);

      let [status, text] = await deviceMint(f, "phone", { panelId: PANEL });
      assert.strictEqual(status, 200, text);
      const body = JSON.parse(text) as Record<string, unknown>;
      validateHttpContract("voiceSession", body);
      assert.strictEqual(body["panelId"], PANEL);
      assert.strictEqual(body["sessionLimitSeconds"], 15 * 60);
      assert.strictEqual(body["sessionEndsFor"], "sessionLimit");
      const ends = body["sessionEndsAt"] as number;
      const now = nowSeconds();
      assert.isTrue(ends >= now + 899 && ends <= now + 901, `${ends} vs ${now}`);

      // Another device cannot use this panel.
      [status, text] = await deviceMint(f, "tablet", { panelId: PANEL });
      assert.strictEqual(status, 409);
      assert.include(text, "another device");

      // A reconnect keeps the panel's end; the sixth reconnect is refused.
      for (let n = 1; n < PANEL_MINTS_MAX; n += 1) {
        [status, text] = await deviceMint(f, "phone", { panelId: PANEL });
        assert.strictEqual(status, 200, text);
        assert.strictEqual((JSON.parse(text) as Record<string, unknown>)["sessionEndsAt"], ends);
      }
      [status, text] = await deviceMint(f, "phone", { panelId: PANEL });
      assert.strictEqual(status, 409);
      assert.include(text, "reconnected too many times");

      // A closed panel mints nothing more.
      const second = "panel-0002";
      f.voice.recentMints.clear();
      [status] = await deviceMint(f, "phone", { panelId: second });
      assert.strictEqual(status, 200);
      assert.strictEqual(await endPanel(f, "tablet", second), 404, "only its device ends it");
      assert.strictEqual(await endPanel(f, "phone", second), 204);
      [status, text] = await deviceMint(f, "phone", { panelId: second });
      assert.strictEqual(status, 409);
      assert.include(text, "has ended");

      // A panel past its session limit mints nothing more.
      const nowMs = Date.now();
      await f.host.run(
        Effect.gen(function* () {
          const store = yield* VoiceTables.VoiceStore;
          yield* store.recordVoiceMint("panel-0003", "phone", nowMs - 16 * 60_000, nowMs - 60_000);
        }),
      );
      [status, text] = await deviceMint(f, "phone", { panelId: "panel-0003" });
      assert.strictEqual(status, 409);
      assert.include(text, "reached its 15-minute limit");

      assert.strictEqual(mintsSent(f.mock), PANEL_MINTS_MAX + 1);
      const log = logs(f.host);
      for (const reason of ["invalid_request", "other_device", "panel_mints", "panel_ended", "session_limit"]) {
        assert.include(log, `"reason":"${reason}"`, `${reason} logged`);
      }
      assert.include(log, `"panel":"panel-0001"`, "mint names its panel");
      assert.isTrue(!log.includes("ek_shortlived") && !log.includes(KEY));
    } finally {
      await f.close();
    }
  });

  // Contract: one device mints at most DEVICE_MINTS_MAX secrets per window, counting every
  // request that reached OpenAI; other devices are not held back by it.
  it("mints_are_rate_limited_per_device", async () => {
    const f = await fixture();
    try {
      await writeKey(f, KEY);
      for (let n = 0; n < DEVICE_MINTS_MAX; n += 1) {
        const [status, text] = await deviceMint(f, "phone", { panelId: `panel-a${String(n).padStart(4, "0")}` });
        assert.strictEqual(status, 200, text);
      }
      const [status, text] = await deviceMint(f, "phone", { panelId: "panel-a9999" });
      assert.strictEqual(status, 409);
      assert.include(text, "too many times in the last few minutes");
      const [other] = await deviceMint(f, "tablet", { panelId: "panel-b0001" });
      assert.strictEqual(other, 200);
      assert.strictEqual(mintsSent(f.mock), DEVICE_MINTS_MAX + 1);
      assert.include(logs(f.host), `"reason":"rate_limited"`);
    } finally {
      await f.close();
    }
  });

  // Contract: the owner's daily minutes and dollars are enforced at mint from the usage the
  // phone reported, with a reason the phone shows; the mint tells the phone to end early when
  // today's minutes run out first.
  it("daily_budget_refuses_mints_with_a_reason", async () => {
    const f = await fixture();
    try {
      await writeKey(f, KEY);
      const [settingsStatus, settings] = await putSettings(f.host, { dailyMinutes: 2 });
      assert.strictEqual(settingsStatus, 200, JSON.stringify(settings));

      assert.strictEqual((await mint(f.host, PANEL))[0], 200);
      let [status, result] = await report(f.host, PANEL, { connectedSeconds: 60 });
      assert.strictEqual(status, 200, JSON.stringify(result));
      validateHttpContract("voiceUsageResult", result);
      assert.strictEqual(today(result)["spokenSeconds"], 60);

      // One minute left: the next session ends for the daily limit.
      let [mintStatus, text] = await mint(f.host, "panel-0002");
      assert.strictEqual(mintStatus, 200, text);
      const body = JSON.parse(text) as Record<string, unknown>;
      assert.strictEqual(body["sessionEndsFor"], "dailyLimit");
      const now = nowSeconds();
      const ends = body["sessionEndsAt"] as number;
      assert.isTrue(ends >= now + 59 && ends <= now + 61, `${ends} vs ${now}`);

      // A smaller running total never lowers the count.
      await report(f.host, "panel-0002", { connectedSeconds: 60 });
      await report(f.host, "panel-0002", { connectedSeconds: 30 });
      [mintStatus, text] = await mint(f.host, "panel-0003");
      assert.strictEqual(mintStatus, 409);
      assert.include(text, "Today's voice limit of 2 minutes is used up");

      // Dollars: the fixture's usage costs about $0.0633.
      await putSettings(f.host, { dailyMinutes: null, dailyDollars: 0.05 });
      assert.strictEqual((await mint(f.host, "panel-0004"))[0], 200);
      const usage = fixtureJson()["voiceUsageReport"];
      for (let n = 0; n < 2; n += 1) {
        [status, result] = await report(f.host, "panel-0004", usage);
        assert.strictEqual(status, 200, JSON.stringify(result));
      }
      const [, settingsText] = await call(f.host, "GET", "/api/v1/voice/settings", undefined, true);
      assert.strictEqual(today(JSON.parse(settingsText) as Record<string, unknown>)["estimatedDollars"], 0.07, "events count once");
      [mintStatus, text] = await mint(f.host, "panel-0005");
      assert.strictEqual(mintStatus, 409);
      assert.include(text, "spending limit of $0.05 is used up");
      const log = logs(f.host);
      assert.isTrue(log.includes(`"reason":"daily_minutes"`) && log.includes(`"reason":"daily_cost"`));

      // Reports go only to a panel this device opened.
      [status] = await report(f.host, "panel-none", { connectedSeconds: 1 });
      assert.strictEqual(status, 404);
    } finally {
      await f.close();
    }
  });

  // Contract: a panel the phone never reports on still counts the time it was open on this Mac,
  // up to its session limit.
  it("unreported_panels_count_their_open_time", () => {
    const panel = (connected: number, events: number, ended: number | undefined): VoiceTables.VoicePanel => ({
      id: PANEL,
      deviceId: "phone",
      openedAtMs: 0,
      endsAtMs: 900_000,
      endedAtMs: Option.fromUndefinedOr(ended),
      mints: 1,
      connectedSeconds: connected,
      usageEvents: events,
      costMicrodollars: 0,
    });
    assert.strictEqual(billedSeconds(panel(0, 0, undefined), 120_000), 120);
    assert.strictEqual(billedSeconds(panel(0, 0, 30_000), 120_000), 30);
    assert.strictEqual(billedSeconds(panel(0, 0, undefined), 5_000_000), 900);
    assert.strictEqual(billedSeconds(panel(45, 0, undefined), 120_000), 45);
    assert.strictEqual(billedSeconds(panel(0, 2, undefined), 120_000), 0);
  });

  // Contract: settings default to a 15-minute session, no daily limits and kept transcripts;
  // out-of-range values are refused and unchanged fields stay as they were.
  it("voice_settings_round_trip_with_bounds", async () => {
    const f = await fixture();
    try {
      const [status, text] = await call(f.host, "GET", "/api/v1/voice/settings", undefined, true);
      assert.strictEqual(status, 200);
      let settings = JSON.parse(text) as Record<string, unknown>;
      validateHttpContract("voiceSettings", settings);
      assert.strictEqual(settings["sessionLimitMinutes"], 15);
      assert.strictEqual(settings["sessionLimitMaxMinutes"], 55);
      assert.strictEqual(settings["dailyMinutes"], null);
      assert.strictEqual(settings["dailyDollars"], null);
      assert.strictEqual(settings["keepTranscripts"], true);

      let putStatus: number;
      [putStatus, settings] = await putSettings(f.host, { sessionLimitMinutes: 55, dailyMinutes: 90, dailyDollars: 2.5 });
      assert.strictEqual(putStatus, 200);
      validateHttpContract("voiceSettings", settings);
      assert.strictEqual(settings["dailyDollars"], 2.5);
      for (const [change, reason] of [
        [{ sessionLimitMinutes: 56 }, "1 to 55 minutes"],
        [{ sessionLimitMinutes: 0 }, "1 to 55 minutes"],
        [{ dailyMinutes: 0 }, "daily limit"],
        [{ dailyDollars: 0 }, "spending limit"],
      ] as const) {
        const [refused, answer] = await putSettings(f.host, change);
        assert.strictEqual(refused, 422);
        assert.include(JSON.stringify(answer), reason);
      }
      [, settings] = await putSettings(f.host, { dailyMinutes: null });
      assert.strictEqual(settings["dailyMinutes"], null);
      assert.strictEqual(settings["sessionLimitMinutes"], 55);
      assert.strictEqual(settings["dailyDollars"], 2.5);

      // The mint carries the owner's session limit.
      await writeKey(f, KEY);
      const [, minted] = await mint(f.host, PANEL);
      assert.strictEqual((JSON.parse(minted) as Record<string, unknown>)["sessionLimitSeconds"], 55 * 60);
    } finally {
      await f.close();
    }
  });

  // Contract: transcripts (text only) are kept on this Mac linked to the threads the session
  // acted on while the setting is on, not when it is off, and deleting them all leaves today's
  // usage counted.
  it("transcripts_are_kept_linked_and_deleted", async () => {
    const f = await fixture();
    try {
      await writeKey(f, KEY);
      const fixtures = fixtureJson();
      const transcriptReport = fixtures["voiceTranscriptReport"] as Record<string, unknown>;
      assert.strictEqual((await mint(f.host, PANEL))[0], 200);
      await report(f.host, PANEL, { connectedSeconds: 40 });
      const path = `/api/v1/voice/panels/${PANEL}/transcript`;
      let [status, text] = await call(f.host, "POST", path, transcriptReport, true);
      assert.strictEqual(status, 200, text);
      assert.strictEqual(text, `{"saved":true}`);

      [, text] = await call(f.host, "GET", "/api/v1/voice/transcripts?threadId=conversation-release", undefined, true);
      const list = JSON.parse(text) as Record<string, unknown>;
      validateHttpContract("voiceTranscriptList", list);
      const first = (list["sessions"] as Array<Record<string, unknown>>)[0]!;
      assert.strictEqual(first["id"], PANEL);
      assert.strictEqual(first["preview"], "Tell the release chat the build is green.");
      assert.deepStrictEqual(first["threadIds"], ["conversation-release"]);
      [, text] = await call(f.host, "GET", "/api/v1/voice/transcripts?threadId=other", undefined, true);
      assert.strictEqual(text, `{"sessions":[]}`);
      [, text] = await call(f.host, "GET", `/api/v1/voice/transcripts/${PANEL}`, undefined, true);
      const saved = JSON.parse(text) as Record<string, unknown>;
      validateHttpContract("voiceTranscript", saved);
      assert.deepStrictEqual(saved["entries"], transcriptReport["entries"]);

      // Off: nothing more is kept.
      await putSettings(f.host, { keepTranscripts: false });
      [status, text] = await call(
        f.host,
        "POST",
        path,
        { entries: [{ id: "later", speaker: "owner", text: "Not kept", atMs: 1 }] },
        true,
      );
      assert.strictEqual(status, 200);
      assert.strictEqual(text, `{"saved":false}`);
      [, text] = await call(f.host, "GET", `/api/v1/voice/transcripts/${PANEL}`, undefined, true);
      assert.notInclude(text, "Not kept");

      [status, text] = await call(f.host, "DELETE", "/api/v1/voice/transcripts", undefined, true);
      assert.strictEqual(status, 200);
      assert.strictEqual(text, `{"deletedSessions":1}`);
      [, text] = await call(f.host, "GET", "/api/v1/voice/transcripts", undefined, true);
      assert.strictEqual(text, `{"sessions":[]}`);
      [status] = await call(f.host, "GET", `/api/v1/voice/transcripts/${PANEL}`, undefined, true);
      assert.strictEqual(status, 404);
      [, text] = await call(f.host, "GET", "/api/v1/voice/settings", undefined, true);
      assert.include(text, `"spokenSeconds":40`);

      // Malformed transcripts are refused.
      await putSettings(f.host, { keepTranscripts: true });
      [status] = await call(
        f.host,
        "POST",
        path,
        { entries: [{ id: "x", speaker: "someone", text: "", atMs: 1 }] },
        true,
      );
      assert.strictEqual(status, 422);
    } finally {
      await f.close();
    }
  });

  // Contract: every example in the voice fixture is valid under the HTTP schema, and the
  // fixture's usage prices at the published rates.
  it("voice_fixture_matches_the_schema", () => {
    const fixtures = fixtureJson();
    for (const [definition, example] of Object.entries(fixtures)) validateHttpContract(definition, example);
    const events = (fixtures["voiceUsageReport"] as Record<string, unknown>)["events"] as Array<Record<string, unknown>>;
    const total = events
      .map((event) => usageCost(event["source"] as string, event["usage"]))
      .reduce((sum: number, cost) => sum + cost!, 0);
    // Text in 200×$4 + cached 800×$0.40 + audio in 500×$32 + text out 50×$24 + audio out
    // 700×$64 per 1M, plus 4 s of transcription.
    assert.strictEqual(total, 800 + 320 + 16_000 + 1_200 + 44_800 + 200);
    assert.isUndefined(usageCost("unknown", {}));
  });

  it("key_and_model_shapes", () => {
    assert.isTrue(plausibleKey(KEY));
    assert.isFalse(plausibleKey("sk-short"));
    assert.isFalse(plausibleKey("pk-0123456789012345678901234"));
    assert.isFalse(plausibleKey("sk-0123456789 0123456789"));
    assert.isTrue(validModel("gpt-realtime-2.1-mini"));
    assert.isFalse(validModel("gpt?x=1"));
  });
});
