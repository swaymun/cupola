/**
 * Push notifications: registrations, routes, intents, the outbox, presence and suppression
 * (`cupola_push_registrations`, `cupola_push_routes`, `cupola_push_intents`, `cupola_push_outbox`,
 * `cupola_push_presence`, `cupola_push_suppressed`).
 *
 * Ported from crates/wonder-store/src/push.rs, one Rust function to one member, same order. The
 * notification text functions of that file come first; they touch no table.
 *
 * Not here, because they read chat tables (T3 owns chats): `push_preview`,
 * `agent_notification_preview`, `agent_notification_file`, `followed_native_threads`,
 * `approval_push_conversation` and `resolve_approval_intents`. `distribute_push` and
 * `begin_push_attempt` are ported without their chat-table checks; each says what it leaves out.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { type StoreError, StoreRowNotFoundError } from "./Errors.ts";
import * as Sql from "./Sql.ts";

/** An `i64` kept in an INTEGER column: seconds, counters and row ids, always below 2^53. */
const StoredI64 = Schema.Int.check(
  Schema.isBetween({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }),
);

/** crates/wonder-store/src/push.rs PushDelivery */
export const PushDelivery = Schema.Struct({
  id: Schema.String,
  registrationId: Schema.String,
  endpoint: Schema.String,
  senderSecret: Schema.String,
  routeId: Schema.String,
  kind: Schema.String,
  attempts: StoredI64,
  previewKey: Schema.OptionFromNullOr(Schema.String),
  sourceKey: Schema.String,
  sourceConversation: Schema.String,
  conversationId: Schema.String,
  /**
   * Persisted next_attempt is also the claim's lease identity. A replacement claim can only be
   * taken after it expires and gets a later deadline. Private in Rust: callers pass it back as is.
   */
  claimUntil: StoredI64,
});
export type PushDelivery = typeof PushDelivery.Type;

/** crates/wonder-store/src/push.rs PushAttempt (only `attempts` is public in Rust). */
export interface PushAttempt {
  readonly attempts: number;
  readonly id: string;
  readonly claimUntil: number;
  readonly registrationId: string;
  readonly endpoint: string;
  readonly senderSecret: string;
}

/** crates/wonder-store/src/push.rs PushRevocation */
export const PushRevocation = Schema.Struct({
  id: Schema.String,
  endpoint: Schema.String,
  senderSecret: Schema.String,
});
export type PushRevocation = typeof PushRevocation.Type;

/**
 * crates/wonder-store/src/push.rs PushOpen. A tap opens the chat, or one of its Project's files in
 * the chat that has it. The field names are the stored JSON's.
 */
export const PushOpen = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("thread") }),
  Schema.Struct({
    kind: Schema.Literal("file"),
    fileId: Schema.String,
    conversationId: Schema.String,
  }),
]);
export type PushOpen = typeof PushOpen.Type;

/** crates/wonder-store/src/push.rs AgentNotification: one an agent asked for, before fan-out. */
export interface AgentNotification {
  readonly conversationId: string;
  readonly clientRequestId: string;
  readonly dedupeKey: string;
  readonly title: string;
  readonly body: string;
  readonly open: PushOpen;
}

/**
 * crates/wonder-store/src/push.rs AgentNotificationOutcome.
 * - `Queued`: a new notification is on its way to the owner's phones.
 * - `Coalesced`: one with the same dedupe key is still waiting to be sent; it now carries this
 *   content and no second notification is sent. Once that one has been sent, the same key queues
 *   a new notification instead.
 * - `RateLimited`: the chat already sent its allowance in the window; nothing was sent.
 * - `NoPhone`: no phone has Cupola notifications turned on; nothing was sent.
 */
export type AgentNotificationOutcome = "Queued" | "Coalesced" | "RateLimited" | "NoPhone";

/** At most this many agent notifications per chat in `AGENT_NOTIFY_WINDOW_SECONDS`. */
export const AGENT_NOTIFY_LIMIT = 3;
export const AGENT_NOTIFY_WINDOW_SECONDS = 600;
const AGENT_NOTIFY_PREFIX = "notify:";

/** crates/wonder-store/src/push.rs StoredAgentNotification, the JSON in `preview_body`. */
const StoredAgentNotification = Schema.Struct({
  title: Schema.String,
  body: Schema.String,
  dedupeKey: Schema.String,
  open: PushOpen,
  /** queued or coalesced: a coalesced call is kept only to answer retries. */
  state: Schema.String,
});
type StoredAgentNotification = typeof StoredAgentNotification.Type;
const decodeStoredAgentNotification = Schema.decodeOption(
  Schema.fromJsonString(StoredAgentNotification),
);

/** `serde_json::to_string(&StoredAgentNotification)`: the same keys in the same order. */
const encodeStoredAgentNotification = (stored: StoredAgentNotification): string =>
  JSON.stringify({
    title: stored.title,
    body: stored.body,
    dedupeKey: stored.dedupeKey,
    open:
      stored.open.kind === "file"
        ? { kind: "file", fileId: stored.open.fileId, conversationId: stored.open.conversationId }
        : { kind: "thread" },
    state: stored.state,
  });

/** crates/wonder-store/src/push.rs PushQuestion */
export interface PushQuestion {
  readonly id: string;
  readonly body: string;
}

/** crates/wonder-store/src/push.rs PushQuestionOption */
export interface PushQuestionOption {
  readonly label: string;
  readonly description: Option.Option<string>;
}

/** crates/wonder-store/src/push.rs PushOptionQuestion */
export interface PushOptionQuestion {
  readonly id: string;
  readonly body: string;
  readonly options: ReadonlyArray<PushQuestionOption>;
}

/** The fields of the Rust `StoredApproval` (a chat row) that `notification_command` reads. */
export interface NotificationApproval {
  readonly state: string;
  readonly method: string;
  readonly paramsJson: string;
  readonly actionNonce: string;
}

// Rust's `char` classes. JavaScript's `\s` and `trim()` differ from `char::is_whitespace` on
// U+0085 and U+FEFF, so the Unicode White_Space set is spelled out.
const WHITE_SPACE = "\\t-\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const whitespace = new RegExp(`[${WHITE_SPACE}]`);
const leadingWhitespace = new RegExp(`^[${WHITE_SPACE}]+`);
const trailingWhitespace = new RegExp(`[${WHITE_SPACE}]+$`);
const trimStart = (value: string): string => value.replace(leadingWhitespace, "");
const trimEnd = (value: string): string => value.replace(trailingWhitespace, "");
const trim = (value: string): string => trimEnd(trimStart(value));
const isWhitespace = (char: string): boolean => whitespace.test(char);
/** `char::is_control` */
const control = /\p{Cc}/u;
/** A control character or a bidirectional override or isolate. */
const controlOrBidi = /[\p{Cc}‪-‮⁦-⁩]/u;
/** `char::is_alphanumeric` */
const alphanumeric = /[\p{Alphabetic}\p{N}]/u;
const asciiPunctuation = /^[!-/:-@[-`{-~]$/;
const asciiDigits = /^[0-9]+$/;

const encoder = new TextEncoder();
/** Rust `str::len()`: UTF-8 bytes. */
const byteLength = (value: string): number => encoder.encode(value).length;
/** `char::len_utf8` */
const charByteLength = (char: string): number => {
  const point = char.codePointAt(0) ?? 0;
  return point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
};

type JsonObject = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
/** `Value::get`: `undefined` is Rust's `None`; a stored `null` stays `null`. */
const get = (object: JsonObject, key: string): unknown =>
  Object.hasOwn(object, key) ? object[key] : undefined;
const isPresent = (value: unknown): boolean => value !== undefined && value !== null;
const parseJson = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));

// crates/wonder-store/src/push.rs notification_question
// Preserve the existing API capability: older phones require the complete
// display body, including all choices, within its original 382-byte budget.
export const notificationQuestion = (params: unknown): Option.Option<PushQuestion> => {
  const parsed = notificationQuestionForm(params);
  if (Option.isNone(parsed)) return Option.none();
  const form = parsed.value;
  if (form.options.length > 4) return Option.none();
  const parts = [
    form.body,
    ...form.options.map((option) =>
      Option.isSome(option.description)
        ? `${option.label}: ${option.description.value}`
        : option.label,
    ),
  ];
  const body = parts.join("\n");
  return byteLength(body) <= 382 ? Option.some({ id: form.id, body }) : Option.none();
};

// crates/wonder-store/src/push.rs notification_option_question
export const notificationOptionQuestion = (params: unknown): Option.Option<PushOptionQuestion> => {
  const parsed = notificationQuestionForm(params);
  if (Option.isNone(parsed)) return Option.none();
  const form = parsed.value;
  const unique = new Set(form.options.map((option) => option.label));
  return form.options.length > 0 && unique.size === form.options.length
    ? Option.some(form)
    : Option.none();
};

const QUESTION_PARAMS = new Set([
  "threadId",
  "turnId",
  "itemId",
  "kind",
  "agentFamily",
  "questions",
  "isBlocking",
  "autoResolutionMs",
  "_wonderRuntimeId",
  "_wonderRequestId",
  "_wonderQuestionDeadlineMs",
  "_wonderSupportsQuestionReply",
]);
const QUESTION_FIELDS = new Set([
  "id",
  "header",
  "question",
  "options",
  "isOther",
  "isSecret",
  "multiSelect",
]);

/** Not blank, within `limit` bytes, and free of control and bidirectional characters. */
const displayText = (value: string, limit: number): boolean =>
  trim(value) !== "" && byteLength(value) <= limit && !controlOrBidi.test(value);

// crates/wonder-store/src/push.rs notification_question_form
// One parser owns the complete eligible form. New encrypted question routes
// carry its prompt and every option separately instead of changing the old API.
const notificationQuestionForm = (params: unknown): Option.Option<PushOptionQuestion> => {
  if (!isObject(params)) return Option.none();
  const kind = get(params, "kind");
  if (
    get(params, "_wonderSupportsQuestionReply") !== true ||
    typeof get(params, "isBlocking") !== "boolean" ||
    (kind !== undefined && kind !== "question") ||
    Object.keys(params).some((key) => !QUESTION_PARAMS.has(key))
  ) {
    return Option.none();
  }
  const questions = get(params, "questions");
  if (!Array.isArray(questions) || questions.length !== 1) return Option.none();
  const question: unknown = questions[0];
  if (!isObject(question)) return Option.none();
  const isSecret = get(question, "isSecret");
  const multiSelect = get(question, "multiSelect");
  if (
    Object.keys(question).some((key) => !QUESTION_FIELDS.has(key)) ||
    get(question, "isOther") !== true ||
    (isSecret !== undefined && isSecret !== false) ||
    (multiSelect !== undefined && multiSelect !== false)
  ) {
    return Option.none();
  }
  const id = get(question, "id");
  if (typeof id !== "string") return Option.none();
  for (const field of ["threadId", "turnId", "itemId"]) {
    const value = get(params, field);
    if (typeof value !== "string") return Option.none();
    if (!displayText(value, 256) || whitespace.test(value)) return Option.none();
  }
  if (!displayText(id, 256) || whitespace.test(id)) return Option.none();
  const prompt = get(question, "question");
  if (typeof prompt !== "string" || !displayText(prompt, 300)) return Option.none();
  const parts: Array<string> = [];
  const header = get(question, "header");
  if (isPresent(header)) {
    if (typeof header !== "string") return Option.none();
    if (header !== "") {
      if (!displayText(header, 80)) return Option.none();
      parts.push(header);
    }
  }
  parts.push(prompt);
  const choices: Array<PushQuestionOption> = [];
  const options = get(question, "options");
  if (isPresent(options)) {
    // Keep the entire list. The encrypted APNs envelope has its own byte
    // budget; never truncate a question into a different set of choices.
    if (!Array.isArray(options) || options.length > 32) return Option.none();
    for (const option of options) {
      if (!isObject(option)) return Option.none();
      if (Object.keys(option).some((key) => key !== "label" && key !== "description")) {
        return Option.none();
      }
      const label = get(option, "label");
      if (typeof label !== "string" || !displayText(label, 120)) return Option.none();
      const stored = get(option, "description");
      if (isPresent(stored) && typeof stored !== "string") return Option.none();
      const description = typeof stored === "string" ? stored : "";
      if (description !== "" && !displayText(description, 160)) return Option.none();
      choices.push({
        label,
        description: description !== "" ? Option.some(description) : Option.none(),
      });
    }
  }
  const body = parts.join("\n");
  return byteLength(body) <= 382 ? Option.some({ id, body, options: choices }) : Option.none();
};

const COMMAND_PARAMS = new Set([
  "threadId",
  "turnId",
  "itemId",
  "approvalId",
  "kind",
  "command",
  "cwd",
  "reason",
  "commandActions",
  "availableDecisions",
  "startedAtMs",
  "agentFamily",
  "supportsDenyMessage",
  "_wonderRuntimeId",
  "_wonderRequestId",
]);
const ONE_TIME_DECISIONS = new Set(["accept", "decline", "cancel", "acceptForSession"]);

// crates/wonder-store/src/push.rs notification_command
// A short, complete command can be reviewed in the expanded notification.
// Unknown or richer consent stays in the app, including stdin and file changes.
export const notificationCommand = (approval: NotificationApproval): Option.Option<string> => {
  const parsed = parseJson(approval.paramsJson);
  if (Option.isNone(parsed)) return Option.none();
  const params = parsed.value;
  if (!isObject(params)) return Option.none();
  if (
    approval.state !== "pending" ||
    approval.method !== "item/commandExecution/requestApproval" ||
    get(params, "kind") !== "command" ||
    approval.actionNonce === "" ||
    Object.entries(params).some(([key, value]) => value !== null && !COMMAND_PARAMS.has(key))
  ) {
    return Option.none();
  }
  const choices = get(params, "availableDecisions");
  if (isPresent(choices)) {
    if (!Array.isArray(choices)) return Option.none();
    if (!choices.includes("accept") || !choices.includes("decline")) return Option.none();
    // These alternatives do not change the notification's one-time
    // accept/decline actions. Remembered choices stay inside the app and
    // are validated against the authenticated provider at resolution.
    const rememberedIds = new Set<string>();
    for (const choice of choices) {
      if (typeof choice === "string" && ONE_TIME_DECISIONS.has(choice)) continue;
      if (!isObject(choice) || Object.keys(choice).length !== 1) return Option.none();
      const family = get(params, "agentFamily");
      if (family !== "opencode" && family !== "cursor") return Option.none();
      const option = get(choice, family === "opencode" ? "opencodePermission" : "acpPermission");
      if (!isObject(option) || Object.keys(option).length !== 2) return Option.none();
      const id = get(option, "optionId");
      const kind = get(option, "kind");
      if (typeof id !== "string" || typeof kind !== "string") return Option.none();
      if (
        trim(id) === "" ||
        (kind !== "allow_always" && kind !== "reject_always") ||
        rememberedIds.has(id)
      ) {
        return Option.none();
      }
      rememberedIds.add(id);
    }
  }
  const command = get(params, "command");
  const cwd = get(params, "cwd");
  if (typeof command !== "string" || typeof cwd !== "string") return Option.none();
  const storedReason = get(params, "reason");
  const reason = typeof storedReason === "string" ? storedReason : "";
  if (
    trim(command) === "" ||
    trim(cwd) === "" ||
    byteLength(command) > 120 ||
    byteLength(cwd) > 100 ||
    byteLength(reason) > 160 ||
    [command, cwd, reason].some((value) => controlOrBidi.test(value))
  ) {
    return Option.none();
  }
  return Option.some([reason, command, cwd].filter((value) => value !== "").join("\n"));
};

// crates/wonder-store/src/push.rs excerpt
// Bound UTF-8 bytes before encryption, including JSON's worst-case escaping.
export const excerpt = (value: string, budget: number): string => {
  let result = "";
  let length = 0;
  for (const char of trim(value)) {
    if (control.test(char) && char !== "\n") continue;
    const size = charByteLength(char);
    if (length + size > budget) {
      result += "…";
      break;
    }
    result += char;
    length += size;
  }
  return result;
};

/** Rust `str::lines`: split on `\n`, a `\r` before it removed, no empty last line. */
const lines = (text: string): Array<string> => {
  const parts = text.split("\n");
  const last = parts.pop() ?? "";
  const result = parts.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  if (last !== "") result.push(last);
  return result;
};

/** How many times `char` repeats at the start of `value`. */
const leadingRun = (value: string, char: string): number => {
  let length = 0;
  while (value[length] === char) length++;
  return length;
};

const BULLETS = ["- ", "* ", "+ "];

// crates/wonder-store/src/push.rs plain_reply
/**
 * A finished reply as notification text: Markdown structure becomes plain lines and emphasis, code
 * and link markup is removed, while the words, code contents and anything that is not well-formed
 * markup stay as written. Only replies use this; approval and question bodies stay byte-identical.
 */
export const plainReply = (input: string): string => {
  // Callers bound replies to 1000 characters; this keeps the cost bounded
  // for any other caller too.
  const text = Array.from(input).slice(0, 4000).join("");
  const output: Array<string> = [];
  let fence: Option.Option<readonly [open: string, length: number]> = Option.none();
  // An indented code block starts after a blank line (or another code
  // line), never inside a paragraph or a list item.
  let afterBlank = true;
  let inCode = false;
  let inList = false;
  for (const line of lines(text)) {
    const trimmed = trimStart(line);
    let indent = 0;
    for (const char of line.slice(0, line.length - trimmed.length)) indent += char === "\t" ? 4 : 1;
    const first = trimmed.charAt(0);
    const marker = first === "`" || first === "~" ? Option.some(first) : Option.none<string>();
    const run = Option.isSome(marker) ? leadingRun(trimmed, marker.value) : 0;
    if (Option.isSome(fence)) {
      const [open, length] = fence.value;
      if (
        Option.isSome(marker) &&
        marker.value === open &&
        run >= length &&
        trim(trimmed.slice(run)) === ""
      ) {
        fence = Option.none();
      } else {
        output.push(trimEnd(line));
      }
      continue;
    }
    if (trimmed === "") {
      afterBlank = true;
      output.push("");
      continue;
    }
    const wasBlank = afterBlank;
    afterBlank = false;
    if (indent >= 4 && (wasBlank || inCode) && !inList) {
      inCode = true;
      output.push(trimEnd(trimmed));
      continue;
    }
    inCode = false;
    const split = trimmed.search(/[.)]/);
    const ordered =
      split >= 1 &&
      split <= 9 &&
      asciiDigits.test(trimmed.slice(0, split)) &&
      trimmed.startsWith(" ", split + 1);
    const bullet = BULLETS.some((prefix) => trimmed.startsWith(prefix));
    if (bullet || ordered) {
      inList = true;
    } else if (indent < 2 && wasBlank) {
      inList = false;
    }
    if (
      Option.isSome(marker) &&
      indent <= 3 &&
      run >= 3 &&
      !(marker.value === "`" && trimmed.slice(run).includes("`"))
    ) {
      fence = Option.some([marker.value, run]);
      continue;
    }
    const compact = Array.from(trimmed).filter((char) => !isWhitespace(char));
    const rule = (char: string) => compact.length >= 3 && compact.every((x) => x === char);
    if (indent <= 3 && (rule("-") || rule("*") || rule("_") || rule("="))) continue;
    if (
      trimmed.startsWith("|") &&
      compact.includes("-") &&
      compact.every((char) => char === "|" || char === "-" || char === ":")
    ) {
      continue;
    }
    let rest = trimmed;
    while (rest.startsWith(">")) {
      const quoted = rest.slice(1);
      rest = quoted.startsWith(" ") ? quoted.slice(1) : quoted;
    }
    const hashes = leadingRun(rest, "#");
    let prefix = "";
    if (hashes >= 1 && hashes <= 6 && (rest[hashes] === " " || rest[hashes] === "\t")) {
      // A closing run of #s counts only after a space: "C#" keeps its #.
      const heading = trim(rest.slice(hashes));
      const open = heading.replace(/#+$/, "");
      rest = open === "" || open.endsWith(" ") || open.endsWith("\t") ? trimEnd(open) : heading;
    } else {
      const item = BULLETS.find((candidate) => rest.startsWith(candidate));
      if (item !== undefined) {
        prefix = "• ";
        rest = trimStart(rest.slice(item.length));
      }
    }
    const row = trimEnd(rest);
    const plain =
      rest.startsWith("|") && row.endsWith("|") && row.length > 1
        ? row
            .slice(1, -1)
            .split("|")
            .map((cell) => plainInline(trim(cell)))
            .join(" · ")
        : plainInline(row);
    output.push(`${prefix}${plain}`);
  }
  // Paragraphs stay apart by one blank line, however many the reply used.
  let result = "";
  let blank = false;
  for (const line of output) {
    if (trim(line) === "") {
      blank = true;
      continue;
    }
    if (result !== "") result += blank ? "\n\n" : "\n";
    blank = false;
    result += line;
  }
  const trimmedResult = trim(result);
  // A reply made only of markup keeps its own text.
  return trimmedResult === "" ? trim(text) : trimmedResult;
};

// crates/wonder-store/src/push.rs plain_inline
/**
 * Inline Markdown: code spans, emphasis, strikethrough, links, images, autolinks and backslash
 * escapes. Unmatched delimiters stay literal.
 */
const plainInline = (text: string): string => {
  const chars = Array.from(text);
  let out = "";
  let i = 0;
  const runAt = (at: number, char: string): number => {
    let length = 0;
    while (chars[at + length] === char) length++;
    return length;
  };
  while (i < chars.length) {
    const c = chars[i] ?? "";
    const next = chars[i + 1];
    if (c === "\\" && next !== undefined && asciiPunctuation.test(next)) {
      out += next;
      i += 2;
      continue;
    }
    if (c === "`") {
      const length = runAt(i, "`");
      let j = i + length;
      while (j < chars.length) {
        const close = runAt(j, "`");
        if (close === length) {
          const code = chars.slice(i + length, j).join("");
          out +=
            byteLength(code) > 2 && code.startsWith(" ") && code.endsWith(" ")
              ? code.slice(1, -1)
              : code;
          i = j + length;
          break;
        }
        j += Math.max(close, 1);
      }
      if (j >= chars.length) {
        out += chars.slice(i, i + length).join("");
        i += length;
      }
      continue;
    }
    if (c === "!" || c === "[") {
      const open = c === "!" ? i + 1 : i;
      if (chars[open] === "[") {
        const link = linkAt(chars, open);
        if (Option.isSome(link)) {
          const [label, end] = link.value;
          out += plainInline(label);
          i = end;
          continue;
        }
      }
    } else if (c === "<") {
      const close = chars.indexOf(">", i + 1);
      if (close !== -1) {
        const inner = chars.slice(i + 1, close).join("");
        if (!whitespace.test(inner) && (inner.includes("://") || inner.startsWith("mailto:"))) {
          out += inner;
          i = close + 1;
          continue;
        }
      }
    } else if (c === "*" || c === "_" || c === "~") {
      const length = runAt(i, c);
      const before = i > 0 ? chars[i - 1] : undefined;
      const after = chars[i + length];
      const opens =
        after !== undefined &&
        !isWhitespace(after) &&
        (c !== "_" || !(before !== undefined && alphanumeric.test(before))) &&
        (c !== "~" || length === 2) &&
        length <= 3;
      let close = -1;
      if (opens) {
        for (let j = i + length + 1; j < chars.length; j++) {
          const previous = chars[j - 1] ?? "";
          const following = chars[j + length];
          if (
            runAt(j, c) === length &&
            previous !== c &&
            !isWhitespace(previous) &&
            (c !== "_" || !(following !== undefined && alphanumeric.test(following)))
          ) {
            close = j;
            break;
          }
        }
      }
      if (close !== -1) {
        out += plainInline(chars.slice(i + length, close).join(""));
        i = close + length;
      } else {
        out += chars.slice(i, i + length).join("");
        i += length;
      }
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
};

// crates/wonder-store/src/push.rs link_at
/** `[label](destination)` starting at `open`: the label and the index after it. */
const linkAt = (
  chars: ReadonlyArray<string>,
  open: number,
): Option.Option<readonly [label: string, end: number]> => {
  let depth = 0;
  let close = -1;
  for (let index = open; index < chars.length; index++) {
    if (chars[index] === "[") {
      depth += 1;
    } else if (chars[index] === "]") {
      depth -= 1;
      if (depth === 0) {
        close = index;
        break;
      }
    }
  }
  if (close === -1 || chars[close + 1] !== "(") return Option.none();
  const end = chars.indexOf(")", close + 2);
  if (end === -1) return Option.none();
  if (chars.slice(close + 2, end).includes("\n")) return Option.none();
  return Option.some([chars.slice(open + 1, close).join(""), end + 1]);
};

// crates/wonder-store/src/push.rs question_text
export const questionText = (value: unknown): string => {
  if (!Array.isArray(value)) return "";
  const texts: Array<string> = [];
  for (const question of value.slice(0, 3)) {
    if (!isObject(question)) continue;
    const title = get(question, "title");
    const text = title !== undefined ? title : get(question, "question");
    if (typeof text === "string") texts.push(excerpt(text, 300));
  }
  return texts.join("\n");
};

// crates/wonder-store/src/push.rs approval_preview
export const approvalPreview = (params: unknown): readonly [label: string, body: string] => {
  const fields: JsonObject = isObject(params) ? params : {};
  const questions = questionText(get(fields, "questions"));
  if (questions !== "") return ["Question", questions];
  const parts: Array<string> = [];
  for (const key of ["message", "reason", "command", "filePath", "grantRoot", "url"]) {
    const value = get(fields, key);
    if (typeof value === "string" && trim(value) !== "") {
      const text = excerpt(value, 600);
      if (!parts.includes(text)) parts.push(text);
    }
  }
  return ["Approval requested", parts.join("\n")];
};

export class PushStore extends Context.Service<
  PushStore,
  {
    /**
     * Record a notification an agent sent on purpose, through the same intents and outbox as
     * every other push. A retry with the same request ID returns the first answer. One with a
     * dedupe key whose notification is still waiting to be sent updates it instead of sending
     * another, and a chat sends at most `AGENT_NOTIFY_LIMIT` per window.
     */
    readonly enqueueAgentNotification: (
      notification: AgentNotification,
    ) => Effect.Effect<AgentNotificationOutcome, StoreError>;
    readonly pushEnabled: Effect.Effect<boolean, StoreError>;
    /**
     * Record a notification for work done outside Wonder in a followed thread. The source key
     * makes each turn or prompt notify once. True when it was recorded.
     */
    readonly enqueueExternalPush: (
      sourceKey: string,
      conversation: string,
      kind: string,
      previewBody: Option.Option<string>,
    ) => Effect.Effect<boolean, StoreError>;
    /**
     * The reason for an external push ended before it was sent: cancel deliveries still pending
     * and keep the intent from being fanned out. One already delivered stays delivered.
     */
    readonly withdrawExternalPush: (sourceKey: string) => Effect.Effect<void, StoreError>;
    /**
     * Fails with `StoreRowNotFoundError` when the device is not an active remote device, when
     * the registration id belongs to another device, or when it was revoked.
     */
    readonly registerPush: (
      device: string,
      id: string,
      endpoint: string,
      secret: string,
    ) => Effect.Effect<void, StoreError>;
    /** Fails with `StoreRowNotFoundError` unless `id` is the device's active registration. */
    readonly registerPushPreview: (
      device: string,
      id: string,
      key: string,
    ) => Effect.Effect<void, StoreError>;
    /**
     * `conversation` is what the phone has open: none for an older phone that reports nothing
     * (everything stays quiet while it is in front), `""` for no conversation open.
     */
    readonly pushPresence: (
      device: string,
      foreground: boolean,
      conversation: Option.Option<string>,
      issued: number,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    readonly revokePush: (device: string) => Effect.Effect<void, StoreError>;
    readonly pushRoute: (
      device: string,
      route: string,
    ) => Effect.Effect<Option.Option<string>, StoreError>;
    /**
     * Fans undistributed intents out to the outbox, one route and delivery per phone that may
     * receive it, then prunes week-old routes and intents and expires day-old deliveries.
     *
     * Left out, because they read chat tables: Rust first gives approval intents their
     * conversation (`resolve_approval_intents`); it sends to the intent's verified Project
     * thread (a child task's intent goes to its parent, and an intent for a chat that is not a
     * Project thread is dropped), honours the chat's notification level (mute; follow for child
     * completions), and drops an approval or question that is no longer pending. Here every
     * intent with a conversation goes to that conversation.
     */
    readonly distributePush: Effect.Effect<void, StoreError>;
    readonly nextPush: Effect.Effect<Option.Option<PushDelivery>, StoreError>;
    /**
     * Spend a transport attempt only after preparation, immediately before executing HTTP. The
     * atomic update rechecks eligibility and proves that this delivery still owns the unexpired,
     * persisted claim.
     *
     * Left out, because they read chat tables: the Rust statement also refuses a muted chat, an
     * approval that is no longer pending and a question that is answered or expired.
     */
    readonly beginPushAttempt: (
      delivery: PushDelivery,
    ) => Effect.Effect<Option.Option<PushAttempt>, StoreError>;
    /**
     * The Worker no longer recognizes this capability. Retire it and cancel its queued
     * deliveries atomically, preserving other devices and any replacement capability installed
     * while HTTP was in flight. Normal revocation cleanup can remove the retired record
     * afterwards.
     */
    readonly retirePushRegistration: (attempt: PushAttempt) => Effect.Effect<void, StoreError>;
    /**
     * Preparation failed or content disappeared. Keep backoff without spending an attempt, and
     * never let an expired worker finish a replacement claim.
     */
    readonly finishPushClaim: (
      delivery: PushDelivery,
      state: string,
    ) => Effect.Effect<void, StoreError>;
    readonly finishPushAttempt: (
      attempt: PushAttempt,
      state: string,
    ) => Effect.Effect<void, StoreError>;
    readonly nextPushRevocation: Effect.Effect<Option.Option<PushRevocation>, StoreError>;
    readonly finishPushRevocation: (id: string) => Effect.Effect<void, StoreError>;
  }
>()("@cupola/store/Push/PushStore") {}

const RecentAgentNotification = Schema.Struct({ id: StoredI64, previewBody: Schema.String });

const PushIntent = Schema.Struct({
  id: StoredI64,
  kind: Schema.String,
  conversationId: Schema.String,
  createdAt: StoredI64,
});

const AdmittedAttempt = Schema.Struct({ attempts: StoredI64, claimUntil: StoredI64 });

/** sqlx `query_scalar(...).fetch_one`: no row is `RowNotFound`. Local to this file. */
const scalarOne = <S extends Schema.Top>(
  operation: string,
  schema: S,
  statement: Statement.Statement<unknown>,
): Effect.Effect<S["Type"], StoreError, S["DecodingServices"]> =>
  Sql.scalarOptional(operation, schema, statement).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new StoreRowNotFoundError({ operation })),
        onSome: (value) => Effect.succeed(value),
      }),
    ),
  );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const transaction = <A>(operation: string, body: Effect.Effect<A, StoreError>) =>
    Sql.transaction(sql, operation, body);

  // crates/wonder-store/src/push.rs finish_owned_push
  const finishOwnedPush = Effect.fn("PushStore.finishOwnedPush")(
    (id: string, attempts: number, claimUntil: number, state: string) =>
      Sql.execute(
        "finishOwnedPush",
        sql`UPDATE cupola_push_outbox SET state=${state},next_attempt=unixepoch()+MIN(3600,60*(1<<attempts)) WHERE id=${id} AND state='pending' AND attempts=${attempts} AND next_attempt=${claimUntil} AND next_attempt>unixepoch()`,
      ),
  );

  return PushStore.of({
    // crates/wonder-store/src/push.rs enqueue_agent_notification
    enqueueAgentNotification: Effect.fn("PushStore.enqueueAgentNotification")((notification) => {
      const key = `${AGENT_NOTIFY_PREFIX}${notification.conversationId}:${notification.clientRequestId}`;
      return transaction(
        "enqueueAgentNotification",
        Effect.gen(function* () {
          const earlier = yield* Sql.scalarOptional(
            "enqueueAgentNotification",
            Schema.NullOr(Schema.String),
            sql`SELECT preview_body AS value FROM cupola_push_intents WHERE source_key=${key}`,
          ).pipe(Effect.map(Option.flatMap(Option.fromNullOr)));
          if (Option.isSome(earlier)) {
            const state = Option.match(decodeStoredAgentNotification(earlier.value), {
              onNone: () => "",
              onSome: (stored) => stored.state,
            });
            return state === "coalesced" ? "Coalesced" : "Queued";
          }
          const phones = yield* scalarOne(
            "enqueueAgentNotification",
            Sql.SqliteBoolean,
            sql`SELECT EXISTS(SELECT 1 FROM cupola_push_registrations WHERE revoked=0) AS value`,
          );
          if (!phones) return "NoPhone";
          const rows = yield* Sql.all(
            "enqueueAgentNotification",
            RecentAgentNotification,
            sql`SELECT id,preview_body AS "previewBody" FROM cupola_push_intents WHERE substr(source_key,1,length(${AGENT_NOTIFY_PREFIX}))=${AGENT_NOTIFY_PREFIX} AND conversation_id=${notification.conversationId} AND created_at>=unixepoch()-${AGENT_NOTIFY_WINDOW_SECONDS} AND preview_body IS NOT NULL ORDER BY id DESC`,
          );
          const recent = rows.flatMap((row) =>
            Option.match(decodeStoredAgentNotification(row.previewBody), {
              onNone: () => [],
              onSome: (stored) => (stored.state === "queued" ? [{ id: row.id, stored }] : []),
            }),
          );
          const stored: StoredAgentNotification = {
            title: notification.title,
            body: notification.body,
            dedupeKey: notification.dedupeKey,
            open: notification.open,
            state: "queued",
          };
          // The newest notification with this key, while it still waits to be
          // sent: not yet fanned out, or with a send to some phone pending.
          // Once it has gone out, an update is news and sends a new push.
          let waiting = Option.none<number>();
          const same = recent.find((entry) => entry.stored.dedupeKey === notification.dedupeKey);
          if (same !== undefined) {
            const unsent = yield* scalarOne(
              "enqueueAgentNotification",
              Sql.SqliteBoolean,
              sql`SELECT distributed=0 OR EXISTS(SELECT 1 FROM cupola_push_outbox WHERE intent_id=${same.id} AND state='pending') AS value FROM cupola_push_intents WHERE id=${same.id}`,
            );
            if (unsent) waiting = Option.some(same.id);
          }
          let outcome: AgentNotificationOutcome;
          let recorded = stored;
          if (Option.isSome(waiting)) {
            // The pending send carries the newest content.
            yield* Sql.execute(
              "enqueueAgentNotification",
              sql`UPDATE cupola_push_intents SET preview_body=${encodeStoredAgentNotification(stored)} WHERE id=${waiting.value}`,
            );
            recorded = { ...stored, state: "coalesced" };
            outcome = "Coalesced";
          } else if (recent.length >= AGENT_NOTIFY_LIMIT) {
            return "RateLimited";
          } else {
            outcome = "Queued";
          }
          // A coalesced call is recorded already distributed, so it never
          // sends and only answers its own retries.
          yield* Sql.execute(
            "enqueueAgentNotification",
            sql`INSERT INTO cupola_push_intents(source_key,conversation_id,kind,preview_body,distributed) VALUES(${key},${notification.conversationId},'attention',${encodeStoredAgentNotification(recorded)},${outcome === "Coalesced" ? 1 : 0})`,
          );
          return outcome;
        }),
      );
    }),

    // crates/wonder-store/src/push.rs push_enabled
    pushEnabled: scalarOne(
      "pushEnabled",
      Sql.SqliteBoolean,
      sql`SELECT EXISTS(SELECT 1 FROM cupola_push_registrations WHERE revoked=0) AS value`,
    ),

    // crates/wonder-store/src/push.rs enqueue_external_push
    enqueueExternalPush: Effect.fn("PushStore.enqueueExternalPush")(
      (sourceKey, conversation, kind, previewBody) =>
        Sql.affected(
          "enqueueExternalPush",
          sql`INSERT OR IGNORE INTO cupola_push_intents(source_key,conversation_id,kind,preview_body) SELECT ${`external:${sourceKey}`},${conversation},${kind},${Option.getOrNull(Option.map(previewBody, (body) => excerpt(body, 1000)))} WHERE EXISTS(SELECT 1 FROM cupola_push_registrations WHERE revoked=0)`,
        ).pipe(Effect.map((rows) => rows === 1)),
    ),

    // crates/wonder-store/src/push.rs withdraw_external_push
    withdrawExternalPush: Effect.fn("PushStore.withdrawExternalPush")((sourceKey) => {
      const key = `external:${sourceKey}`;
      return transaction(
        "withdrawExternalPush",
        Effect.gen(function* () {
          yield* Sql.execute(
            "withdrawExternalPush",
            sql`UPDATE cupola_push_outbox SET state='cancelled' WHERE state='pending' AND intent_id=(SELECT id FROM cupola_push_intents WHERE source_key=${key})`,
          );
          yield* Sql.execute(
            "withdrawExternalPush",
            sql`UPDATE cupola_push_intents SET distributed=1 WHERE source_key=${key}`,
          );
        }),
      );
    }),

    // crates/wonder-store/src/push.rs register_push
    registerPush: Effect.fn("PushStore.registerPush")((device, id, endpoint, secret) =>
      transaction(
        "registerPush",
        Effect.gen(function* () {
          // A racing device revocation cannot restore delivery authority.
          const active = yield* scalarOne(
            "registerPush",
            Sql.SqliteBoolean,
            sql`SELECT EXISTS(SELECT 1 FROM cupola_devices WHERE id=${device} AND revoked_at IS NULL AND forgotten=0 AND is_local=0) AS value`,
          );
          if (!active) {
            return yield* new StoreRowNotFoundError({ operation: "registerPush" });
          }
          const owner = yield* Sql.scalarOptional(
            "registerPush",
            Schema.String,
            sql`SELECT device_id AS value FROM cupola_push_registrations WHERE id=${id}`,
          );
          if (Option.isSome(owner) && owner.value !== device) {
            return yield* new StoreRowNotFoundError({ operation: "registerPush" });
          }
          yield* Sql.execute(
            "registerPush",
            sql`UPDATE cupola_push_registrations SET revoked=1 WHERE device_id=${device} AND id!=${id}`,
          );
          yield* Sql.execute(
            "registerPush",
            sql`UPDATE cupola_push_outbox SET state='cancelled' WHERE registration_id IN(SELECT id FROM cupola_push_registrations WHERE device_id=${device} AND revoked=1) AND state='pending'`,
          );
          const changed = yield* Sql.affected(
            "registerPush",
            sql`INSERT INTO cupola_push_registrations(id,device_id,endpoint,sender_secret) VALUES(${id},${device},${endpoint},${secret}) ON CONFLICT(id) DO UPDATE SET endpoint=excluded.endpoint,sender_secret=excluded.sender_secret WHERE cupola_push_registrations.revoked=0`,
          );
          if (changed !== 1) {
            return yield* new StoreRowNotFoundError({ operation: "registerPush" });
          }
        }),
      ),
    ),

    // crates/wonder-store/src/push.rs register_push_preview
    registerPushPreview: Effect.fn("PushStore.registerPushPreview")(function* (device, id, key) {
      const rows = yield* Sql.affected(
        "registerPushPreview",
        sql`UPDATE cupola_push_registrations SET preview_key=${key} WHERE id=${id} AND device_id=${device} AND revoked=0 AND EXISTS(SELECT 1 FROM cupola_devices WHERE id=${device} AND revoked_at IS NULL AND forgotten=0)`,
      );
      if (rows !== 1) {
        return yield* new StoreRowNotFoundError({ operation: "registerPushPreview" });
      }
    }),

    // crates/wonder-store/src/push.rs push_presence
    pushPresence: Effect.fn("PushStore.pushPresence")(
      (device, foreground, reported, issued, now) =>
        transaction(
          "pushPresence",
          Effect.gen(function* () {
            const until = foreground ? now + 45_000 : 0;
            const conversation = foreground ? Option.getOrNull(reported) : "";
            const changed = yield* Sql.affected(
              "pushPresence",
              sql`INSERT INTO cupola_push_presence(device_id,issued_at_ms,foreground_until_ms,conversation_id) SELECT ${device},${issued},${until},${conversation} WHERE EXISTS(SELECT 1 FROM cupola_devices WHERE id=${device} AND revoked_at IS NULL AND forgotten=0 AND is_local=0) ON CONFLICT(device_id) DO UPDATE SET issued_at_ms=excluded.issued_at_ms,foreground_until_ms=excluded.foreground_until_ms,conversation_id=excluded.conversation_id WHERE excluded.issued_at_ms>cupola_push_presence.issued_at_ms`,
            );
            if (foreground && changed === 1) {
              // What arrived for the open conversation was seen on screen.
              yield* Sql.execute(
                "pushPresence",
                sql`INSERT OR IGNORE INTO cupola_push_suppressed SELECT id,${device} FROM cupola_push_intents WHERE distributed=0 AND (${conversation} IS NULL OR (conversation_id!='' AND conversation_id=${conversation}))`,
              );
              yield* Sql.execute(
                "pushPresence",
                sql`UPDATE cupola_push_outbox SET state='suppressed' WHERE state='pending' AND registration_id IN(SELECT id FROM cupola_push_registrations WHERE device_id=${device}) AND (${conversation} IS NULL OR conversation_id=${conversation})`,
              );
            }
          }),
        ),
    ),

    // crates/wonder-store/src/push.rs revoke_push
    revokePush: Effect.fn("PushStore.revokePush")((device) =>
      transaction(
        "revokePush",
        Effect.gen(function* () {
          yield* Sql.execute(
            "revokePush",
            sql`UPDATE cupola_push_registrations SET revoked=1 WHERE device_id=${device}`,
          );
          yield* Sql.execute(
            "revokePush",
            sql`UPDATE cupola_push_outbox SET state='cancelled' WHERE registration_id IN(SELECT id FROM cupola_push_registrations WHERE device_id=${device}) AND state='pending'`,
          );
        }),
      ),
    ),

    // crates/wonder-store/src/push.rs push_route
    pushRoute: Effect.fn("PushStore.pushRoute")((device, route) =>
      Sql.scalarOptional(
        "pushRoute",
        Schema.String,
        sql`SELECT r.conversation_id AS value FROM cupola_push_routes r JOIN cupola_devices d ON d.id=r.device_id WHERE r.id=${route} AND r.device_id=${device} AND d.revoked_at IS NULL`,
      ),
    ),

    // crates/wonder-store/src/push.rs distribute_push
    distributePush: transaction(
      "distributePush",
      Effect.gen(function* () {
        const rows = yield* Sql.all(
          "distributePush",
          PushIntent,
          sql`SELECT id,kind,conversation_id AS "conversationId",created_at AS "createdAt" FROM cupola_push_intents WHERE distributed=0 AND conversation_id!='' ORDER BY id LIMIT 100`,
        );
        for (const row of rows) {
          const nowSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000);
          const target =
            row.createdAt + 86400 < nowSeconds
              ? Option.none<string>()
              : Option.some(row.conversationId);
          if (Option.isSome(target)) {
            const recipients = yield* Sql.scalarAll(
              "distributePush",
              Schema.String,
              sql`SELECT r.id AS value FROM cupola_push_registrations r JOIN cupola_devices d ON d.id=r.device_id WHERE r.revoked=0 AND d.revoked_at IS NULL AND NOT EXISTS(SELECT 1 FROM cupola_push_presence p WHERE p.device_id=d.id AND p.foreground_until_ms>unixepoch('subsec')*1000 AND (p.conversation_id IS NULL OR p.conversation_id=${target.value})) AND NOT EXISTS(SELECT 1 FROM cupola_push_suppressed s WHERE s.intent_id=${row.id} AND s.device_id=d.id)`,
            );
            for (const registration of recipients) {
              const route = SecureRandom.uuidV4Unsafe();
              yield* Sql.execute(
                "distributePush",
                sql`INSERT INTO cupola_push_routes(id,device_id,conversation_id) SELECT ${route},device_id,${target.value} FROM cupola_push_registrations WHERE id=${registration}`,
              );
              yield* Sql.execute(
                "distributePush",
                sql`INSERT OR IGNORE INTO cupola_push_outbox(id,registration_id,intent_id,route_id,conversation_id,kind) VALUES(${SecureRandom.uuidV4Unsafe()},${registration},${row.id},${route},${target.value},${row.kind})`,
              );
            }
          }
          yield* Sql.execute(
            "distributePush",
            sql`UPDATE cupola_push_intents SET distributed=1 WHERE id=${row.id}`,
          );
        }
        yield* Sql.execute(
          "distributePush",
          sql`DELETE FROM cupola_push_routes WHERE created_at<unixepoch()-604800`,
        );
        yield* Sql.execute(
          "distributePush",
          sql`DELETE FROM cupola_push_intents WHERE created_at<unixepoch()-604800`,
        );
        yield* Sql.execute(
          "distributePush",
          sql`UPDATE cupola_push_outbox SET state='expired' WHERE state='pending' AND created_at<unixepoch()-86400`,
        );
      }),
    ),

    // crates/wonder-store/src/push.rs next_push
    nextPush: transaction(
      "nextPush",
      Effect.gen(function* () {
        // An interrupted final send must not leave an exhausted row reserved.
        yield* Sql.execute(
          "nextPush",
          sql`UPDATE cupola_push_outbox SET state='failed' WHERE state='pending' AND attempts>=5 AND next_attempt<=unixepoch()`,
        );
        const row = yield* Sql.optional(
          "nextPush",
          PushDelivery,
          sql`SELECT o.id,o.registration_id AS "registrationId",r.endpoint,r.sender_secret AS "senderSecret",o.route_id AS "routeId",o.kind,o.attempts,r.preview_key AS "previewKey",i.source_key AS "sourceKey",i.conversation_id AS "sourceConversation",o.conversation_id AS "conversationId",o.next_attempt AS "claimUntil" FROM cupola_push_outbox o JOIN cupola_push_intents i ON i.id=o.intent_id JOIN cupola_push_registrations r ON r.id=o.registration_id JOIN cupola_devices d ON d.id=r.device_id WHERE o.state='pending' AND o.attempts<5 AND o.next_attempt<=unixepoch() AND r.revoked=0 AND d.revoked_at IS NULL AND NOT EXISTS(SELECT 1 FROM cupola_push_presence p WHERE p.device_id=d.id AND p.foreground_until_ms>unixepoch('subsec')*1000 AND (p.conversation_id IS NULL OR p.conversation_id=o.conversation_id)) ORDER BY o.created_at LIMIT 1`,
        );
        if (Option.isNone(row)) return Option.none<PushDelivery>();
        const claimUntil = yield* scalarOne(
          "nextPush",
          StoredI64,
          sql`UPDATE cupola_push_outbox SET next_attempt=unixepoch()+60 WHERE id=${row.value.id} RETURNING next_attempt AS value`,
        );
        return Option.some({ ...row.value, claimUntil });
      }),
    ),

    // crates/wonder-store/src/push.rs begin_push_attempt
    beginPushAttempt: Effect.fn("PushStore.beginPushAttempt")((delivery) =>
      Sql.optional(
        "beginPushAttempt",
        AdmittedAttempt,
        sql`UPDATE cupola_push_outbox AS o
          SET attempts=attempts+1,
              next_attempt=unixepoch()+MIN(3600,60*(1<<(attempts+1)))
          WHERE o.id=${delivery.id} AND o.state='pending' AND o.attempts=${delivery.attempts} AND o.attempts<5
            AND o.next_attempt=${delivery.claimUntil} AND o.next_attempt>unixepoch()
            AND o.created_at>=unixepoch()-86400
            AND o.registration_id=${delivery.registrationId}
            AND EXISTS(
              SELECT 1 FROM cupola_push_registrations r
              JOIN cupola_devices d ON d.id=r.device_id
              JOIN cupola_push_intents i ON i.id=o.intent_id
              WHERE r.id=o.registration_id AND r.revoked=0 AND d.revoked_at IS NULL
                AND r.endpoint=${delivery.endpoint} AND r.sender_secret=${delivery.senderSecret} AND r.preview_key IS ${Option.getOrNull(delivery.previewKey)}
                AND i.source_key=${delivery.sourceKey} AND i.conversation_id=${delivery.sourceConversation}
                AND NOT EXISTS(SELECT 1 FROM cupola_push_presence p WHERE p.device_id=d.id
                  AND p.foreground_until_ms>unixepoch('subsec')*1000
                  AND (p.conversation_id IS NULL OR p.conversation_id=o.conversation_id))
                AND NOT EXISTS(SELECT 1 FROM cupola_push_suppressed s
                  WHERE s.intent_id=i.id AND s.device_id=d.id))
          RETURNING attempts,next_attempt AS "claimUntil"`,
      ).pipe(
        Effect.map(
          Option.map(
            (row): PushAttempt => ({
              attempts: row.attempts,
              id: delivery.id,
              claimUntil: row.claimUntil,
              registrationId: delivery.registrationId,
              endpoint: delivery.endpoint,
              senderSecret: delivery.senderSecret,
            }),
          ),
        ),
      ),
    ),

    // crates/wonder-store/src/push.rs retire_push_registration
    retirePushRegistration: Effect.fn("PushStore.retirePushRegistration")((attempt) =>
      transaction(
        "retirePushRegistration",
        Effect.gen(function* () {
          const retired = yield* Sql.affected(
            "retirePushRegistration",
            sql`UPDATE cupola_push_registrations SET revoked=1 WHERE id=${attempt.registrationId} AND endpoint=${attempt.endpoint} AND sender_secret=${attempt.senderSecret} AND revoked=0`,
          );
          if (retired === 1) {
            yield* Sql.execute(
              "retirePushRegistration",
              sql`UPDATE cupola_push_outbox SET state=CASE WHEN id=${attempt.id} THEN 'failed' ELSE 'cancelled' END WHERE registration_id=${attempt.registrationId} AND state='pending'`,
            );
          }
        }),
      ),
    ),

    // crates/wonder-store/src/push.rs finish_push_claim
    finishPushClaim: Effect.fn("PushStore.finishPushClaim")((delivery, state) =>
      finishOwnedPush(delivery.id, delivery.attempts, delivery.claimUntil, state),
    ),

    // crates/wonder-store/src/push.rs finish_push_attempt
    finishPushAttempt: Effect.fn("PushStore.finishPushAttempt")((attempt, state) =>
      finishOwnedPush(attempt.id, attempt.attempts, attempt.claimUntil, state),
    ),

    // crates/wonder-store/src/push.rs next_push_revocation
    nextPushRevocation: transaction(
      "nextPushRevocation",
      Effect.gen(function* () {
        const row = yield* Sql.optional(
          "nextPushRevocation",
          PushRevocation,
          sql`SELECT id,endpoint,sender_secret AS "senderSecret" FROM cupola_push_registrations WHERE revoked=1 AND revoke_attempts<5 AND next_revoke<=unixepoch() LIMIT 1`,
        );
        if (Option.isSome(row)) {
          yield* Sql.execute(
            "nextPushRevocation",
            sql`UPDATE cupola_push_registrations SET revoke_attempts=revoke_attempts+1,next_revoke=unixepoch()+3600 WHERE id=${row.value.id}`,
          );
        }
        return row;
      }),
    ),

    // crates/wonder-store/src/push.rs finish_push_revocation
    finishPushRevocation: Effect.fn("PushStore.finishPushRevocation")((id) =>
      Sql.execute(
        "finishPushRevocation",
        sql`DELETE FROM cupola_push_registrations WHERE id=${id} AND revoked=1`,
      ),
    ),
  });
});

export const layer = Layer.effect(PushStore, make);
