// relay, push, presence, live-activity, voice, host-update, diagnostics, settings, secrets-store,
// terminal, lan.
import { Connection, ownerSocket, phone, PUBLIC_ORIGIN, signedAction } from "../device.ts";
import { eventually } from "../host.ts";
import { scenario } from "../scenario.ts";

const INIT = { protocolVersion: 1, clientInfo: { name: "cupola-oracle", version: "1" } };
const NOBODY = "00000000-0000-4000-8000-000000000000";

scenario("relay", "settings-and-enable", async ({ host, device, track, settle }) => {
  const { paired, sealed } = await device();
  const owner = track(await Connection.owner(host));
  await owner.call("initialize", INIT);
  const grant = "A".repeat(43);
  const label = "k7xq2abcdefghijklmnopqrstu";
  const enable = async () => ({
    grant,
    label,
    signed: await signedAction(paired, "relay.enable", "/api/v1/relay/enable", { grant, label }, "allowed"),
  });
  await owner.call("relay.status");
  await sealed.call("relay.status");
  await host.owner("GET", "/api/v1/relay");
  await sealed.http("GET", "/api/v1/relay");
  // A device cannot allow the relay, and cannot turn it on before the owner allows it.
  await sealed.call("relay.set", { allowed: true });
  await sealed.http("PUT", "/api/v1/relay/settings", { allowed: true });
  await sealed.call("relay.enable", await enable());
  await owner.call("relay.enable", { grant, label });
  await owner.call("relay.set", { allowed: "yes" });
  await owner.call("relay.set", { allowed: true });
  await settle();
  await owner.call("relay.status");
  await sealed.call("relay.enable", { grant, label });
  await sealed.call("relay.enable", { ...(await enable()), grant: "short" });
  // Over HTTP the signed fields sit beside the grant.
  await sealed.http("POST", "/api/v1/relay/enable", { grant, label, ...(await signedAction(paired, "relay.enable", "/api/v1/relay/enable", { grant, label }, "allowed")) });
  await sealed.http("POST", "/api/v1/relay/enable", { grant, label });
  await owner.call("relay.enable", { grant, label: "UPPER" });
  await host.owner("PUT", "/api/v1/relay/settings", { allowed: false });
  await settle();
  await owner.call("relay.status");
  await owner.call("relay.set", { allowed: false });
  // Allowed again, a phone's well-formed grant is taken; the relay service of this throwaway host
  // is a name that cannot resolve, so the tunnel never starts. Nothing is read after this: what
  // the status says next depends on how far the failed attempt got.
  await owner.call("relay.set", { allowed: true });
  await settle();
  await sealed.call("relay.enable", await enable());
});

scenario("push", "registration", async ({ host, device }) => {
  const { paired, sealed } = await device();
  const call = phone(host, paired);
  const id = "11111111-2222-4333-8444-555555555555";
  const senderSecret = "s".repeat(43);
  const previewKey = Buffer.alloc(32, 7).toString("base64url");
  await host.owner("GET", "/api/v1/push/config");
  await sealed.http("GET", "/api/v1/push/config");
  await call("GET", "/api/v1/push/config");
  // The push service of this throwaway host is a name that cannot resolve, so a well-formed
  // registration is refused as unverified.
  const register = "/api/v1/push/registration";
  await sealed.http("POST", register, { id, senderSecret, ...(await signedAction(paired, "push.register", register, [id, senderSecret])) });
  await call("POST", register, { id, senderSecret, previewKey, ...(await signedAction(paired, "push.register", register, [id, senderSecret, previewKey])) });
  await sealed.http("POST", register, { id, senderSecret });
  await sealed.http("POST", register, { id: "not-a-uuid", senderSecret, ...(await signedAction(paired, "push.register", register, ["not-a-uuid", senderSecret])) });
  await sealed.http("POST", register, { id, senderSecret: "short", ...(await signedAction(paired, "push.register", register, [id, "short"])) });
  await sealed.http("POST", register, { id, senderSecret, extra: 1 });
  // A signature made for another action, and a signed action replayed.
  const signed = await signedAction(paired, "push.revoke", "/api/v1/push/revoke", []);
  await sealed.http("POST", register, { id, senderSecret, ...signed });
  await sealed.http("POST", "/api/v1/push/revoke", signed);
  await sealed.http("POST", "/api/v1/push/revoke", signed);
  await sealed.http("POST", "/api/v1/push/revoke", {});
  await call("POST", "/api/v1/push/revoke", await signedAction(paired, "push.revoke", "/api/v1/push/revoke", []));
  await sealed.http("GET", "/api/v1/push/routes/not-a-uuid");
  await sealed.http("GET", `/api/v1/push/routes/${NOBODY}`);
  // The computer's owner has no device to register.
  await host.owner("POST", register, { id, senderSecret });
  await host.owner("POST", "/api/v1/push/revoke", {});
  await host.owner("GET", `/api/v1/push/routes/${NOBODY}`);
});

scenario("presence", "foreground-background", async ({ host, device }) => {
  const { paired, sealed } = await device();
  const call = phone(host, paired);
  const path = "/api/v1/push/presence";
  const conversationId = "11111111-2222-4333-8444-666666666666";
  await sealed.http("POST", path, { state: "foreground", ...(await signedAction(paired, "push.presence", path, ["foreground"])) });
  await sealed.http("POST", path, { state: "foreground", conversationId, ...(await signedAction(paired, "push.presence", path, ["foreground", conversationId])) });
  await call("POST", path, { state: "background", ...(await signedAction(paired, "push.presence", path, ["background"])) });
  await sealed.http("POST", path, { state: "asleep", ...(await signedAction(paired, "push.presence", path, ["asleep"])) });
  await sealed.http("POST", path, { state: "foreground" });
  // Signed for another state than the one sent.
  await sealed.http("POST", path, { state: "foreground", ...(await signedAction(paired, "push.presence", path, ["background"])) });
  const stale = await signedAction(paired, "push.presence", path, ["background"]);
  await sealed.http("POST", path, { state: "background", ...stale, issuedAtMs: stale.issuedAtMs - 10 * 60 * 1000 });
  await host.owner("POST", path, { state: "foreground" });
});

scenario("live-activity", "register", async ({ host, device }) => {
  const { paired, sealed } = await device();
  const path = "/api/v1/push/live-activity";
  const token = "ab".repeat(32);
  for (const kind of ["start", "update", "foreground", "ended", "dismissed"]) {
    const sent = kind === "ended" || kind === "dismissed" ? "" : token;
    await sealed.http("POST", path, { kind, token: sent, ...(await signedAction(paired, "push.liveActivity", path, [kind, sent])) });
  }
  await sealed.http("POST", path, { kind: "paused", token, ...(await signedAction(paired, "push.liveActivity", path, ["paused", token])) });
  await sealed.http("POST", path, { kind: "start", token: "xyz", ...(await signedAction(paired, "push.liveActivity", path, ["start", "xyz"])) });
  await sealed.http("POST", path, { kind: "start", token });
  await host.owner("POST", path, { kind: "start", token });
});

scenario("voice", "settings-dictionary-panels", async ({ host, device, track, settle }) => {
  const { paired, sealed } = await device();
  const call = phone(host, paired);
  const owner = track(await Connection.owner(host));
  await owner.call("initialize", INIT);
  const panel = "panel-oracle-0001";
  await owner.call("voice.status");
  await sealed.call("voice.status");
  await host.owner("GET", "/api/v1/voice");
  await sealed.http("GET", "/api/v1/voice/credits");
  // A key that is not shaped like one is refused before anything is asked of the provider.
  await sealed.call("voice.setKey", { apiKey: "not-a-key" });
  await sealed.http("PUT", "/api/v1/voice/openai-key", { apiKey: "" });
  await owner.call("voice.setKey", {});
  await sealed.call("voice.removeKey");
  await host.owner("DELETE", "/api/v1/voice/openai-key");
  await sealed.http("GET", "/api/v1/voice/settings");
  await sealed.http("PUT", "/api/v1/voice/settings", { sessionLimitMinutes: 20, dailyMinutes: 60, dailyDollars: 2.5, keepTranscripts: true });
  await settle();
  await host.owner("GET", "/api/v1/voice/settings");
  await sealed.http("PUT", "/api/v1/voice/settings", { sessionLimitMinutes: 0 });
  await sealed.http("PUT", "/api/v1/voice/settings", { unknown: true });
  await call("PUT", "/api/v1/voice/settings", { dailyMinutes: null, dailyDollars: null, keepTranscripts: false });
  await settle();
  await owner.call("voice.dictionary");
  await sealed.call("voice.dictionary");
  await owner.call("voice.updateDictionary", { add: ["Cupola", "wonderd", "Kubernetes"] });
  await owner.call("voice.updateDictionary", { add: ["cupola"], remove: ["Kubernetes", "missing"] });
  await host.owner("GET", "/api/v1/voice/dictionary");
  await sealed.http("GET", "/api/v1/voice/dictionary");
  await host.owner("PUT", "/api/v1/voice/dictionary", { add: ["x".repeat(500)] });
  await host.owner("PUT", "/api/v1/voice/dictionary", { remove: ["Cupola", "wonderd"] });
  // No key: a session cannot start. Usage and transcript reports for a panel are still taken.
  await sealed.http("POST", "/api/v1/voice/sessions", { panelId: panel });
  await sealed.http("POST", "/api/v1/voice/sessions", { panelId: "x" });
  await sealed.http("POST", `/api/v1/voice/panels/${panel}/usage`, { connectedSeconds: 12 });
  await sealed.http("POST", `/api/v1/voice/panels/${panel}/usage`, { connectedSeconds: 30, events: [{ source: "response", id: "resp_1", usage: { total_tokens: 10 } }] });
  await sealed.http("POST", `/api/v1/voice/panels/${panel}/transcript`, {
    entries: [
      { id: "e1", speaker: "owner", text: "What is the status?", atMs: 1000 },
      { id: "e2", speaker: "voice", text: "Everything is idle.", atMs: 2000 },
    ],
  });
  await sealed.http("GET", "/api/v1/voice/transcripts");
  await sealed.http("GET", `/api/v1/voice/transcripts/${panel}`);
  await sealed.http("GET", "/api/v1/voice/transcripts/panel-unknown-0001");
  await sealed.http("DELETE", `/api/v1/voice/panels/${panel}`);
  await sealed.http("DELETE", "/api/v1/voice/transcripts");
  await host.owner("GET", "/api/v1/voice/transcripts");
  await sealed.http("GET", "/api/v1/voice/credits");
});

scenario("secrets-store", "voice-key-file", async ({ host, device }) => {
  // The credential store has no route of its own: on Linux it is 0600 files under the data
  // folder. What a client can see of it is whether voice is configured.
  const { sealed } = await device();
  await sealed.call("voice.status");
  await sealed.call("voice.removeKey");
  await sealed.call("voice.status");
  await host.owner("GET", "/api/v1/voice");
});

scenario("host-update", "work-prepare-cancel", async ({ host, device, track }) => {
  const { sealed } = await device();
  const owner = track(await Connection.owner(host));
  await owner.call("initialize", INIT);
  const requestId = "11111111-2222-4333-8444-777777777777";
  await owner.call("update.work");
  await host.owner("GET", "/api/v1/host/update/work");
  await sealed.call("update.work");
  await sealed.http("GET", "/api/v1/host/update/work");
  await sealed.http("POST", "/api/v1/host/update/prepare", { requestId });
  await owner.call("update.cancel", { requestId });
  await owner.call("update.prepare", { requestId: "not-a-uuid" });
  await owner.call("update.prepare", { requestId, consentedRunning: 0 });
  await owner.call("update.prepare", { requestId, consentedRunning: 0 });
  await owner.call("update.work");
  await owner.call("host.status");
  await owner.call("update.cancel", { requestId: NOBODY });
  await owner.call("update.cancel", { requestId });
  await owner.call("update.cancel", { requestId });
  await host.owner("POST", "/api/v1/host/update/prepare", { requestId });
  await host.owner("POST", "/api/v1/host/update/cancel", { requestId });
  await host.owner("POST", "/api/v1/host/update/prepare", {});
});

scenario("diagnostics", "batches", async ({ host, device }) => {
  const { paired, sealed } = await device();
  const call = phone(host, paired);
  const path = "/api/v1/diagnostics/batches";
  const batch = {
    version: 1,
    id: "11111111-2222-4333-8444-888888888888",
    sessionId: "11111111-2222-4333-8444-999999999999",
    profile: "diagnostics",
    build: "1",
    appVersion: "1.0",
    deviceModel: "iPhone17,1",
    osVersion: "19.0",
    events: [{ operation: "launch", phase: "start", elapsedMs: 0, durationMs: 0, count: 0, bytes: 0 }],
  };
  await sealed.http("POST", path, batch);
  await sealed.http("POST", path, batch);
  await call("POST", path, { ...batch, appVersion: "2.0" });
  await sealed.http("POST", path, { ...batch, id: "11111111-2222-4333-8444-aaaaaaaaaaaa", events: [] });
  await sealed.http("POST", path, { ...batch, version: 2 });
  await sealed.http("POST", path, { version: 1 });
  await sealed.http("POST", path, { ...batch, id: "11111111-2222-4333-8444-bbbbbbbbbbbb", events: [{ operation: "launch", phase: "start", elapsedMs: 0, durationMs: 0, count: 0, bytes: 0, text: "content" }] });
  await host.owner("POST", path, batch);
  await host.plain("POST", path, batch);
});

scenario("settings", "reads-and-writes", async ({ host, device, settle }) => {
  const { paired, sealed } = await device();
  const call = phone(host, paired);
  const reads = [
    "default-models",
    "model-visibility",
    "thread-tools",
    "chat-detail",
    "custom-instructions",
    "claude-app",
    "provider-runtime",
    "file-restore",
    "projects",
  ];
  for (const name of reads) await host.owner("GET", `/api/v1/settings/${name}`);
  for (const name of reads) await sealed.http("GET", `/api/v1/settings/${name}`);
  await call("GET", "/api/v1/settings/default-models");
  await host.plain("GET", "/api/v1/settings/default-models");
  const put = async (path: string, body: unknown) => {
    await sealed.http("PUT", `/api/v1/settings/${path}`, body);
    await settle();
  };
  await put("default-models", { startsInT3Code: true });
  await put("default-models", { startsInT3Code: false });
  await put("default-models/codex", { model: null });
  await put("default-models/claude", { model: "no-such-model" });
  await put("default-models/unknown", { model: null });
  await put("model-visibility/codex", { hiddenModels: ["gpt-hidden"] });
  await put("model-visibility/codex", { hiddenModels: [] });
  await put("thread-tools/codex", { enabled: false });
  await put("thread-tools/codex", { enabled: true });
  await put("thread-tools/t3agent", { enabled: true });
  await put("chat-detail/claude", { detail: "thinking" });
  await put("chat-detail/claude", { detail: "everything" });
  await put("chat-detail/claude", { detail: "loud" });
  await put("custom-instructions/codex", { enabled: true, text: "Answer briefly." });
  await put("custom-instructions/codex", { enabled: true, text: "" });
  await put("custom-instructions/codex", { enabled: false, text: "" });
  await put("custom-instructions/cursor", { enabled: true, text: "Answer briefly." });
  await put("claude-app", { enabled: true });
  await put("claude-app", { enabled: false });
  await put("provider-runtime/codex", { binary: null, arguments: "", env: [] });
  await put("provider-runtime/claude", { binary: "/no/such/binary", arguments: "--flag", env: [{ name: "ORACLE", value: "1" }] });
  await put("provider-runtime/claude", { binary: null, arguments: "", env: [] });
  await put("file-restore/claude", { enabled: true });
  await put("file-restore/claude", { enabled: false });
  await put("file-restore/codex", { enabled: true });
  await put("projects", { includeWorktrees: true, autoArchive: { idleDays: 14, onMerge: true }, resumeAfterLimit: true, continueAfterRestart: true });
  await put("projects", { includeWorktrees: false, autoArchive: { idleDays: 0, onMerge: false }, resumeAfterLimit: false, continueAfterRestart: false });
  await host.owner("PUT", "/api/v1/settings/chat-detail/codex", { detail: "conversation" });
  await settle();
  for (const name of reads) await host.owner("GET", `/api/v1/settings/${name}`);
});

scenario("terminal", "refusals", async ({ host, device, track }) => {
  // A terminal belongs to a Project conversation; these are the answers for one the host does not
  // know. `terminal/live-shell` opens terminals in a real chat (`host.chat()`).
  const { sealed } = await device();
  const owner = track(await Connection.owner(host));
  await owner.call("initialize", INIT);
  const terminalId = "11111111-2222-4333-8444-eeeeeeeeeeee";
  await sealed.http("GET", `/api/v1/conversations/${NOBODY}/terminals`);
  await sealed.http("POST", `/api/v1/conversations/${NOBODY}/terminals`, { cols: 80, rows: 24 });
  await sealed.http("POST", `/api/v1/conversations/${NOBODY}/terminals`, { cols: 1, rows: 24 });
  await host.owner("GET", `/api/v1/conversations/${NOBODY}/terminals`);
  await sealed.http("DELETE", `/api/v1/terminals/${terminalId}`);
  await host.owner("DELETE", `/api/v1/terminals/${terminalId}`);
  await sealed.call("terminal.attach", { terminalId, cols: 80, rows: 24 });
  await sealed.call("terminal.attach", { terminalId, fromOffset: 0 });
  await sealed.call("terminal.attach", {});
  await sealed.call("terminal.input", { terminalId, data: Buffer.from("ls\n").toString("base64") });
  await sealed.call("terminal.input", { terminalId, data: "not base64!" });
  await sealed.call("terminal.resize", { terminalId, cols: 100, rows: 30 });
  await sealed.call("terminal.resize", { terminalId, cols: 1, rows: 0 });
  await sealed.call("terminal.ack", { terminalId, offset: 0 });
  await sealed.call("terminal.detach", { terminalId });
  // Only a sealed device connection serves the terminal methods.
  await owner.call("terminal.attach", { terminalId });
  const upgrade = { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "b3JhY2xlLW9yYWNsZS1vcmFjbA==" };
  await host.plain("GET", `/api/v1/terminals/${terminalId}/socket`, undefined, upgrade);
  await host.plain("GET", `/api/v1/terminals/${terminalId}/socket`);
});

scenario("lan", "host-proof", async ({ host, device }) => {
  const { sealed } = await device();
  const nonce = "0123456789abcdef0123456789abcdef";
  await host.plain("GET", `/api/v1/host/proof?nonce=${nonce}`, undefined, { origin: PUBLIC_ORIGIN });
  await host.plain("GET", `/api/v1/host/proof?nonce=${nonce}`);
  await host.plain("GET", `/api/v1/host/proof?nonce=${nonce}`, undefined, { origin: "https://example.invalid" });
  await host.plain("GET", "/api/v1/host/proof?nonce=short", undefined, { origin: PUBLIC_ORIGIN });
  await host.plain("GET", "/api/v1/host/proof", undefined, { origin: PUBLIC_ORIGIN });
  await host.plain("GET", `/api/v1/host/proof?nonce=${nonce.toUpperCase()}`, undefined, { origin: PUBLIC_ORIGIN });
  await sealed.http("GET", `/api/v1/host/proof?nonce=${nonce}`);
  // Without a home network listener the host publishes one route and has no home offer to make.
  await host.owner("GET", "/api/v1/host/status");
  await host.owner("POST", "/api/v1/pairing/offers", { route: "home" });
});

scenario(
  "terminal",
  "live-shell",
  async ({ host, device, settle }) => {
    const chat = await host.chat();
    const { sealed } = await device();
    const list = `/api/v1/conversations/${chat.conversationId}/terminals`;
    await sealed.http("GET", list);
    const created = await sealed.http("POST", list, { cols: 80, rows: 24 });
    const terminalId = (created.json as { id: string }).id;
    await sealed.http("GET", list);
    /** Everything the shell has written to this connection so far. */
    const written = () =>
      sealed.notifications
        .filter((entry) => entry.method === "terminal.output" && entry.params?.terminalId === terminalId)
        .map((entry) => Buffer.from(String(entry.params.data), "base64").toString("utf8"))
        .join("");
    const shown = (text: string) => eventually(`the shell to print ${JSON.stringify(text)}`, () => written().includes(text));
    const type = (text: string) => sealed.call("terminal.input", { terminalId, data: Buffer.from(text).toString("base64") });
    /** Output of `id` has arrived since this connection had `count` notifications. */
    const streams = (id: string, count: number) =>
      eventually("terminal output", () =>
        sealed.notifications.slice(count).some((entry) => entry.method === "terminal.output" && entry.params?.terminalId === id),
      );
    let mark = sealed.notifications.length;
    await sealed.call("terminal.attach", { terminalId, cols: 80, rows: 24 });
    await streams(terminalId, mark);
    // A marker the shell computes, so it is in the output once and not in the echo of the input.
    await type("echo oracle-$((40+2))-ready\n");
    await shown("oracle-42-ready");
    await sealed.call("terminal.ack", { terminalId, offset: Buffer.byteLength(written()) });
    await sealed.call("terminal.resize", { terminalId, cols: 100, rows: 30 });
    await type("echo size-$(stty size | tr ' ' x)-done\n");
    await shown("size-30x100-done");
    await sealed.call("terminal.attach", { terminalId });
    await sealed.call("terminal.detach", { terminalId });
    await sealed.call("terminal.detach", { terminalId });
    await sealed.call("terminal.input", { terminalId, data: Buffer.from("echo detached\n").toString("base64") });
    // Attached again from the start of the output, then the shell ends.
    mark = sealed.notifications.length;
    await sealed.call("terminal.attach", { terminalId, fromOffset: 0, cols: 80, rows: 24 });
    await streams(terminalId, mark);
    await type("exit 3\n");
    await sealed.notification("the shell's exit", (entry) => entry.method === "terminal.exit" || entry.method === "terminal.closed");
    await settle();
    await sealed.http("GET", list);
    await sealed.http("DELETE", `/api/v1/terminals/${terminalId}`);
    await sealed.http("DELETE", `/api/v1/terminals/${terminalId}`);
    // A second terminal, closed by the owner while a device is attached.
    const second = ((await sealed.http("POST", list, { cols: 120, rows: 40 })).json as { id: string }).id;
    mark = sealed.notifications.length;
    await sealed.call("terminal.attach", { terminalId: second });
    await streams(second, mark);
    await host.owner("GET", list);
    // The terminal's own WebSocket, as the owner: the upgrade is recorded, its frames are not.
    await ownerSocket(host, `/api/v1/terminals/${second}/socket`, {});
    await host.owner("DELETE", `/api/v1/terminals/${second}`);
    await sealed.notification("the terminal's end", (entry) => entry.method === "terminal.closed" && entry.params?.terminalId === second);
    await sealed.http("GET", list);
  },
  { replay: true },
);
