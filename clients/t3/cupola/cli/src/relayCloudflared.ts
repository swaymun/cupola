// @effect-diagnostics globalTimers:off -- the CLI waits for the host's download outside any Effect runtime.
// @effect-diagnostics globalDate:off -- the CLI is plain Node outside any Effect runtime; deadlines are wall-clock.
/**
 * `cupola setup --cloudflared yes|no`: the relay's `cloudflared` on this computer, and the one
 * question before Cupola downloads it (`GET`/`POST /api/v1/relay/cloudflared` with the loopback
 * capability; clients/t3/cupola/modules/relay). The phone and the extension answer the same
 * question; whichever answers first decides. Yes waits while the host downloads and checks it.
 */
import { CliError } from "./paths.ts";

/** One owner request to the host: the status and JSON body of its answer. */
export type Requester = (
  method: "GET" | "POST",
  path: string,
  body?: unknown,
) => Promise<{ readonly status: number; readonly json: unknown }>;

/** The host's answer (relay.ts `CloudflaredView`), `null` where a field does not apply. */
export interface CloudflaredStatus {
  readonly state: "ready" | "installing" | "failed" | "needed" | "declined" | "manual";
  readonly source: "override" | "managed" | "path" | null;
  readonly version: string | null;
  readonly question: string | null;
  readonly detail: string | null;
}

const PATH = "/api/v1/relay/cloudflared";
const STATES = ["ready", "installing", "failed", "needed", "declined", "manual"] as const;
/** The host gives a download 10 minutes; the CLI waits a little longer for its answer. */
const INSTALL_WAIT_MS = 660_000;
const POLL_MS = 500;

const field = (value: unknown, name: string): unknown =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined;
const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

function parse(status: number, json: unknown): CloudflaredStatus {
  if (status === 404 || status === 405) {
    throw new CliError("Cupola on this computer cannot download cloudflared. Update Cupola, or install cloudflared yourself.");
  }
  const state = field(json, "state");
  if (status !== 200 || !STATES.includes(state as CloudflaredStatus["state"])) {
    throw new CliError(`Cupola on this computer did not answer about cloudflared (HTTP ${status}). Try again, or check \`cupola status\`.`);
  }
  const source = field(json, "source");
  return {
    state: state as CloudflaredStatus["state"],
    source: source === "override" || source === "managed" || source === "path" ? source : null,
    version: textOrNull(field(json, "version")),
    question: textOrNull(field(json, "question")),
    detail: textOrNull(field(json, "detail")),
  };
}

/** `y`, `yes` (any case) is yes; `n`, `no` or an empty line is no; anything else asks again. */
function readAnswer(line: string): boolean | undefined {
  const word = line.trim().toLowerCase();
  if (word === "y" || word === "yes") return true;
  if (word === "" || word === "n" || word === "no") return false;
  return undefined;
}

export interface RelayCloudflaredOptions {
  /** `--yes` or `--no`; undefined asks with `ask`, or only reports without it. */
  readonly choice: boolean | undefined;
  /** The terminal's question, when it is interactive; undefined at end of input. */
  readonly ask?: ((prompt: string) => Promise<string | undefined>) | undefined;
  /** For tests: how long to wait for a download, and between looks. */
  readonly waitMs?: number;
  readonly pollMs?: number;
}

/** Reads the state, answers the question when there is one and an answer, and waits out a download. */
export async function relayCloudflared(request: Requester, options: RelayCloudflaredOptions): Promise<CloudflaredStatus> {
  const read = async () => {
    const answer = await request("GET", PATH);
    return parse(answer.status, answer.json);
  };
  let current = await read();
  if (current.question === null) return current;
  let choice = options.choice;
  while (choice === undefined && options.ask !== undefined) {
    const line = await options.ask(`${current.question} [y/N] `);
    if (line === undefined) return current;
    choice = readAnswer(line);
  }
  if (choice === undefined) return current;
  const answered = await request("POST", PATH, { install: choice });
  current = parse(answered.status, answered.json);
  const deadline = Date.now() + (options.waitMs ?? INSTALL_WAIT_MS);
  while (choice && current.state === "installing" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? POLL_MS));
    current = await read();
  }
  return current;
}

/** What the terminal shows. */
export function relayCloudflaredText(status: CloudflaredStatus): string {
  switch (status.state) {
    case "ready":
      return status.source === "managed"
        ? `cloudflared is ready: Cupola's copy, version ${status.version ?? "unknown"}.`
        : status.source === "override"
          ? "cloudflared is ready: the one WONDER_CLOUDFLARED names."
          : "cloudflared is ready: the one installed on this computer.";
    case "installing":
      return "Cupola is still downloading cloudflared. Run `cupola setup --cloudflared yes` again to see when it is done.";
    case "needed":
      return `${status.question ?? ""} Run \`cupola setup --cloudflared yes\` to download it, or \`--cloudflared no\` to install it yourself.`;
    default:
      return status.detail ?? "";
  }
}
