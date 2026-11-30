/**
 * `cupola allow <code>`: connects the browser whose Cupola connect page shows that code
 * (`POST /api/v1/pairing/local/allow` with the loopback capability; clients/t3/cupola/modules/pairing
 * localCode.ts). Running it here is the owner's approval; the page turns to Connected by itself.
 * Prints which browser it allowed, with the same key fingerprint the page shows.
 */
import { CliError } from "./paths.ts";

/** One owner request to the host: the status and JSON body of its answer. */
export type Poster = (path: string, body: unknown) => Promise<{ readonly status: number; readonly json: unknown }>;

export interface Allowed {
  readonly event: "allowed";
  readonly deviceId: string;
  readonly label: string;
  readonly model: string | null;
  readonly fingerprint: string;
}

const RELOAD = "Reload Cupola's connect page in your browser and run the command it shows.";

const field = (value: unknown, name: string): unknown =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>)[name] : undefined;

/** Asks the host to allow the browser waiting with `code`; a refusal is a sentence a person can act on. */
export async function allowBrowser(post: Poster, code: string | undefined): Promise<Allowed> {
  if (code === undefined || code.trim() === "") {
    throw new CliError("usage: cupola allow CODE (the command Cupola's connect page shows in your browser)", 2);
  }
  const answer = await post("/api/v1/pairing/local/allow", { code });
  const error = field(answer.json, "error");
  if (answer.status === 200) {
    const text = (name: string): string => {
      const value = field(answer.json, name);
      return typeof value === "string" ? value : "";
    };
    const model = field(answer.json, "model");
    return {
      event: "allowed",
      deviceId: text("deviceId"),
      label: text("label"),
      model: typeof model === "string" ? model : null,
      fingerprint: text("fingerprint"),
    };
  }
  switch (error) {
    case "local_code_mismatch": {
      const left = Number(field(answer.json, "triesLeft") ?? 0);
      throw new CliError(
        left > 0
          ? `That code does not match the one your browser shows. Check it and try again (${left} ${left === 1 ? "try" : "tries"} left).`
          : `That code did not match too many times, so the browser's request was closed. ${RELOAD}`,
        1,
        { code: error, retryable: left > 0 },
      );
    }
    case "local_code_malformed":
      throw new CliError("That is not a Cupola connect code. Copy the whole command from Cupola's connect page in your browser.", 1, { code: "local_code_malformed" });
    case "no_local_request":
      throw new CliError(`No browser is waiting to connect. ${RELOAD}`, 1, { code: "no_local_request" });
    case "local_code_expired":
      throw new CliError(`That code expired. ${RELOAD}`, 1, { code: "local_code_expired" });
    case "local_code_used":
      throw new CliError("That code was already used. Your browser is connected; open Cupola there.", 1, { code: "local_code_used" });
    case "local_code_replaced":
      throw new CliError("Your browser has a newer code: the page was reloaded or asked again. Run the command it shows now.", 1, { code: "local_code_replaced" });
    case "local_code_ended":
      throw new CliError(`That request was closed after too many wrong codes. ${RELOAD}`, 1, { code: "local_code_ended" });
    default:
      throw new CliError(
        answer.status === 404 || answer.status === 405
          ? "Cupola on this computer does not support connecting a browser with a code. Update Cupola, then try again."
          : `Cupola on this computer did not allow the browser (HTTP ${answer.status}). Try again, or check \`cupola status\`.`,
      );
  }
}

/** What the terminal shows once allowed. */
export const allowedText = (allowed: Allowed): string =>
  `Allowed “${allowed.label}”${allowed.model === null ? "" : ` (${allowed.model})`}, key ${allowed.fingerprint}. ` +
  "Check that your browser shows the same key; it connects by itself.";
