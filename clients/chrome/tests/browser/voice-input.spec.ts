/**
 * Voice input in T3's own composer, in the real extension against a throwaway Cupola host
 * (tsHost.ts): the person chooses this computer under Settings → Voice → Transcribe with, the
 * composer's microphone asks the browser for the microphone, the recording goes to the computer
 * and T3 transcribes it there with a local model, and the transcript lands in the draft.
 *
 * The microphone is Chromium's fake capture device playing `fixtures/dictation.wav` over and over
 * (`--use-file-for-fake-audio-capture`; the file has silence before and after the sentence). The
 * device starts playing before the recording does, so the test finishes after one whole sentence
 * heard from its start: a pause, the sentence, a pause, and its permission prompt is answered "Allow" by
 * `--use-fake-ui-for-media-stream`: headless Chromium draws no prompt (it is the browser's own UI,
 * not the page's), so no capture shows it. The waveform rising with the file's speech and the
 * transcript are what show the page opened the microphone.
 *
 * T3 transcribes with "Whisper Base English" (84 MB) from its own model list. The host's HOME
 * holds the Hugging Face cache T3 looks in before it downloads, so "Download" uses that copy and
 * nothing is fetched while the test runs. The copy is fetched once per machine into
 * `CUPOLA_SPEECH_CACHE` (default `~/.cache/cupola-speech-fixture`) from the address and revision
 * T3 pins, and kept only when its SHA-256 is the one T3 pins.
 *
 * Captures go to .local/evidence/W18-VOICE-CHROME/ui/ (`CUPOLA_CAPTURE_PREFIX=before` names a run on
 * the build without the change).
 */
import * as Crypto from "node:crypto";
import * as FS from "node:fs";
import * as OS from "node:os";
import * as Path from "node:path";
import { chromium, expect, test, type BrowserContext, type Page } from "@playwright/test";

import { CALL_LOG_REQUEST, type CallLogEntry } from "../../extension/src/seam/protocol.ts";
import { EXTENSION_ID, extensionArgs } from "./extension.ts";
import { pairWithCommand } from "./pairing.ts";
import { startTsHost, t3Dir, tsHostAvailable, type TsHost } from "./tsHost.ts";

const origin = `chrome-extension://${EXTENSION_ID}`;
const evidenceDir = Path.resolve(import.meta.dirname, "../../../../.local/evidence/W18-VOICE-CHROME/ui");
const capturePrefix = process.env.CUPOLA_CAPTURE_PREFIX ?? "after";
const COMPUTER = "Studio computer";
const PROJECT = "voice-project";
const DICTATION = Path.resolve(import.meta.dirname, "fixtures/dictation.wav");
/**
 * What `fixtures/dictation.wav` says ("Please summarize the open pull requests."), as words to find.
 * Whisper Base hears "pull" as "poll" on this recording, so that one word may be either.
 */
const SAID = /please summari[sz]e the open p[ou]ll requests/i;
const MODEL_ID = "handy-computer/whisper-base.en-gguf";
const SILERO_ID = "handy-computer/silero-vad-v6.2-gguf";

test.describe.configure({ mode: "serial" });
test.setTimeout(240_000);

interface PinnedModel {
  readonly id: string;
  readonly revision: string;
  readonly filename: string;
  readonly size: number;
  readonly sha256: string;
}

/** T3's pinned files: its model list, and the silence filter (apps/server/src/speech/silero.ts). */
function pinnedModels(): ReadonlyArray<PinnedModel> {
  const speech = Path.join(t3Dir, "upstream/apps/server/src/speech");
  const catalog = JSON.parse(FS.readFileSync(Path.join(speech, "catalog.json"), "utf8")) as { models: ReadonlyArray<PinnedModel> };
  const model = catalog.models.find((entry) => entry.id === MODEL_ID);
  if (model === undefined) throw new Error(`T3's model list no longer has ${MODEL_ID}; pick another small English model for this test.`);
  const silero = FS.readFileSync(Path.join(speech, "silero.ts"), "utf8");
  const field = (name: string) => new RegExp(`${name}: "?([^",\\n]+)"?`).exec(silero)?.[1]?.replaceAll("_", "") ?? "";
  return [model, { id: field("id"), revision: field("revision"), filename: field("filename"), size: Number(field("size")), sha256: field("sha256") }];
}

/** The Hugging Face cache layout T3 looks in (SpeechModelStore.ts `knownCopies`). */
const cachedPath = (cache: string, model: PinnedModel) =>
  Path.join(cache, "hub", `models--${model.id.replace("/", "--")}`, "snapshots", model.revision, model.filename);

const sha256Of = (file: string): string => Crypto.createHash("sha256").update(FS.readFileSync(file)).digest("hex");

/** The pinned files in the cache, fetched once from the address T3 pins and kept only when whole. */
async function speechCache(): Promise<string> {
  const cache = process.env.CUPOLA_SPEECH_CACHE ?? Path.join(OS.homedir(), ".cache/cupola-speech-fixture");
  for (const model of pinnedModels()) {
    if (model.id !== SILERO_ID && model.id !== MODEL_ID) throw new Error(`unexpected model ${model.id}`);
    const file = cachedPath(cache, model);
    if (FS.existsSync(file) && FS.statSync(file).size === model.size) continue;
    FS.mkdirSync(Path.dirname(file), { recursive: true });
    const response = await fetch(`https://huggingface.co/${model.id}/resolve/${model.revision}/${model.filename}`);
    if (!response.ok) throw new Error(`${model.filename}: HTTP ${response.status}`);
    const partial = `${file}.part`;
    FS.writeFileSync(partial, Buffer.from(await response.arrayBuffer()));
    if (sha256Of(partial) !== model.sha256) {
      FS.rmSync(partial, { force: true });
      throw new Error(`${model.filename} is not the file T3 pins (SHA-256 differs).`);
    }
    FS.renameSync(partial, file);
  }
  return cache;
}

let host: TsHost;
let context: BrowserContext;
let page: Page;
let profile: string;
let hostHome: string;
const pageLog: Array<string> = [];

const capture = (name: string) => page.screenshot({ path: Path.join(evidenceDir, `${capturePrefix}-${name}`) });

const callLog = (): Promise<ReadonlyArray<CallLogEntry>> =>
  page.evaluate((request) => chrome.runtime.sendMessage(request) as Promise<ReadonlyArray<CallLogEntry>>, CALL_LOG_REQUEST);

async function t3Call<T>(target: Page, tag: string, payload: unknown): Promise<T> {
  return target.evaluate(
    ({ tag, payload }) =>
      new Promise<unknown>((resolve, reject) => {
        const socket = new WebSocket("ws://this-computer.cupola.invalid/ws");
        const timer = setTimeout(() => reject(new Error(`${tag}: no answer in 30 s`)), 30_000);
        socket.addEventListener("open", () => socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] })));
        socket.addEventListener("message", (event: MessageEvent) => {
          const frame = JSON.parse(String(event.data)) as { _tag: string; requestId?: string; exit?: { _tag: string; value?: unknown } };
          if (frame._tag !== "Exit" || frame.requestId !== "1") return;
          clearTimeout(timer);
          socket.close();
          if (frame.exit?._tag === "Success") resolve(frame.exit.value);
          else reject(new Error(`${tag} failed: ${JSON.stringify(frame).slice(0, 600)}`));
        });
      }),
    { tag, payload },
  ) as Promise<T>;
}

/** One of T3's voice calls from the tab, as T3's app makes it: to "this computer", through the worker. */
async function voiceApi(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  return page.evaluate(
    async ({ method, path, body }) => {
      const response = await fetch(`http://this-computer.cupola.invalid/api/voice/${path}`, {
        method,
        ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
      const text = await response.text();
      let json: unknown = text;
      try {
        json = JSON.parse(text);
      } catch {
        // A sentence.
      }
      return { status: response.status, json };
    },
    { method, path, body },
  );
}

const composer = () => page.locator('[data-testid="composer-editor"]').first();
const waveformBars = '[data-chat-composer-footer] [aria-hidden] > span.origin-center, form [aria-hidden] > span.origin-center';

test.beforeAll(async () => {
  test.skip(!tsHostAvailable(), "clients/t3 is not installed: run bash clients/t3/check.sh --only install.");
  FS.mkdirSync(evidenceDir, { recursive: true });
  const cache = await speechCache();
  hostHome = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-voice-home-"));
  FS.mkdirSync(Path.join(hostHome, ".cache"), { recursive: true });
  FS.symlinkSync(cache, Path.join(hostHome, ".cache", "huggingface"));
  host = await startTsHost({ hostName: COMPUTER, home: hostHome });
  profile = FS.mkdtempSync(Path.join(OS.tmpdir(), "cupola-chrome-voice-"));
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: { width: 1360, height: 860 },
    args: [
      ...extensionArgs(),
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      `--use-file-for-fake-audio-capture=${DICTATION}`,
      // Audio is processed in real time from the first frame. With the default output a headless
      // Chromium on a Linux box delivers no input frames for its first ~2 s, then real time.
      "--disable-audio-output",
    ],
  });
  page = await context.newPage();
  page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
  await page.goto(`${origin}/pair.html`);
  await pairWithCommand(page, host);
  await page.goto(`${origin}/index.html`);
  await t3Call(page, "projects.createNew", { name: PROJECT });
});

test.afterEach(async ({}, info) => {
  if (info.status === info.expectedStatus) return;
  console.log(`page console:\n${pageLog.slice(-60).join("\n")}`);
  console.log(`call log:\n${JSON.stringify(await callLog().catch(() => null))}`);
  console.log(`host output (tail):\n${(host?.output() ?? "").split("\n").slice(-60).join("\n")}`);
  await page?.screenshot({ path: Path.join(evidenceDir, `${capturePrefix}-failure-${info.title.replace(/\W+/g, "-").slice(0, 40)}.png`) }).catch(() => {});
});

test.afterAll(async () => {
  await context?.close();
  await host?.stop();
  if (profile) FS.rmSync(profile, { recursive: true, force: true });
  if (hostHome) FS.rmSync(hostHome, { recursive: true, force: true });
});

test("the composer's microphone dictates into the draft through the computer", async () => {
  // A new chat's composer, with T3's microphone in it.
  await page.goto(`${origin}/index.html`);
  await expect(composer()).toBeVisible({ timeout: 30_000 });
  const microphone = page.getByRole("button", { name: "Start voice input" }).first();
  await expect(microphone).toBeVisible({ timeout: 20_000 });
  await capture("1-composer.png");

  // With no destination chosen yet, the microphone opens Settings → Voice; choose this computer.
  await microphone.click();
  const destination = page.getByRole("combobox", { name: "Transcribe with" });
  await expect(destination).toBeVisible({ timeout: 20_000 });
  await destination.click();
  await page.getByRole("option", { name: COMPUTER, exact: true }).click();
  await expect(destination).toContainText(COMPUTER);
  // The computer says it can transcribe here, through the worker and the computer's voice routes.
  const status = await voiceApi("GET", "status");
  expect(status.status, JSON.stringify(status.json)).toBe(200);
  expect(status.json).toMatchObject({ supported: true, supportsStreaming: false, supportsBufferedStreaming: false });
  await capture("2-voice-settings.png");

  // The model: T3's Download finds the copy in the computer's Hugging Face cache, then Use model.
  const downloaded = await voiceApi("POST", "models/download", { modelId: MODEL_ID });
  expect(downloaded.status, JSON.stringify(downloaded.json)).toBe(200);
  const selected = await voiceApi("POST", "models/select", { modelId: MODEL_ID });
  expect(selected.status, JSON.stringify(selected.json)).toBe(200);
  await expect.poll(async () => ((await voiceApi("GET", "status")).json as { state?: string }).state, { timeout: 30_000 }).not.toBe("missing-model");
  await page.reload();
  await expect(page.getByText("Whisper Base English").first()).toBeVisible({ timeout: 30_000 });
  await capture("3-model-ready.png");

  // Back to a new chat: the microphone records.
  await page.goto(`${origin}/index.html`);
  await expect(composer()).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Start voice input" }).first().click();
  const finish = page.getByRole("button", { name: "Finish voice input" }).first();
  await expect(finish).toBeVisible({ timeout: 30_000 });
  // The newest waveform bars (20 a second): the file's sentence lifts them, its pauses let them rest.
  // A pause, then the whole sentence, then a pause: one sentence heard from its start.
  const newest = (state: "speech" | "pause") =>
    page.waitForFunction(
      ({ selector, state }) => {
        const bars = [...document.querySelectorAll<HTMLElement>(selector)].slice(-10).map((bar) => Number(bar.style.opacity || "0.3"));
        return bars.length === 10 && (state === "speech" ? bars.some((value) => value > 0.45) : bars.every((value) => value < 0.36));
      },
      { selector: waveformBars, state },
      { timeout: 30_000, polling: 25 },
    );
  await newest("pause");
  await newest("speech");
  await capture("4-recording.png");
  await newest("pause");
  await finish.click();

  // T3 transcribes on the computer; the transcript lands in the draft.
  await expect(composer()).toContainText(SAID, { timeout: 120_000 });
  await capture("5-transcript-in-composer.png");
  const voiceCalls = (await callLog()).filter((entry) => entry.kind === "http" && entry.name.startsWith("POST /api/voice/transcribe"));
  expect(voiceCalls.map((entry) => entry.outcome)).toContain("answered");
  // Nothing about the recording failed in the page.
  expect(pageLog.filter((line) => /Voice transcription failed|Could not start voice input/.test(line))).toEqual([]);
  FS.writeFileSync(
    Path.join(evidenceDir, `${capturePrefix}-transcript.json`),
    JSON.stringify({ said: "Please summarize the open pull requests.", composer: await composer().innerText(), calls: await callLog() }, null, 2),
  );
});
