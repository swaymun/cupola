/**
 * What the recovery route's diagnostics (and `cupola triage`) may hand out: a log line with every
 * private value replaced.
 *
 * Ported from crates/wonderd/src/triage_redaction.rs (the `Redactor` stages, in the order they
 * run) and the line redaction of crates/wonderd/src/logging.rs (`redact_log_line`). Rust's regex
 * crate is Unicode-aware: `\b`, `\w` and `\d` are emulated below with Unicode property classes.
 */
import { Serde } from "@cupola/module-rpc-core";
import * as Result from "effect/Result";

/** crates/wonderd/src/triage_redaction.rs MAX_LINE: the longest line kept, in characters. */
export const MAX_LINE = 400;

/** Rust regex `\w`: Unicode word characters. */
const W = String.raw`\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}`;
/** Rust regex `\b`: a Unicode word boundary. */
const B = String.raw`(?:(?<=[${W}])(?![${W}])|(?<![${W}])(?=[${W}]))`;

const rx = (pattern: string, flags = ""): RegExp => new RegExp(pattern, `gu${flags}`);

/** The stage names of `scrub_line`, and `line-length`. */
export type Stage =
  | "links"
  | "secrets"
  | "conversation"
  | "home-folder"
  | "user-folders"
  | "addresses"
  | "mesh-hostnames"
  | "computer-names"
  | "phone-names"
  | "emails"
  | "line-length";

let disabledStage: Stage | undefined;

/** The Rust tests' `DISABLED` switch: runs `run` with one stage off, to prove that stage is needed. */
export function withDisabledStage<A>(stage: Stage, run: () => A): A {
  disabledStage = stage;
  try {
    return run();
  } finally {
    disabledStage = undefined;
  }
}

// crates/wonderd/src/triage_redaction.rs disabled
function disabled(stage: Stage): boolean {
  return disabledStage === stage;
}

const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");
const charCount = (text: string): number => [...text].length;

/** Rust `str::lines`: split on `\n`, drop one `\r` before it, no empty line after a final newline. */
function rustLines(text: string): Array<string> {
  if (text === "") return [];
  const parts = text.split("\n");
  if (parts.at(-1) === "") parts.pop();
  return parts.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

/** `regex::escape` for a JavaScript `u` pattern (only syntax characters may be escaped there). */
const escapeRegex = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/-]/g, (char) => (char === "-" ? "\\x2d" : `\\${char}`));

/** A plain JSON value, as `scrubValue` takes and returns it. */
export type JsonValue = null | boolean | number | string | ReadonlyArray<JsonValue> | { readonly [key: string]: JsonValue };

/** crates/wonderd/src/triage_redaction.rs Redactor: what the caller knows that no pattern recognises. */
export class Redactor {
  readonly home: string | undefined;
  readonly hostnames: ReadonlyArray<string>;
  readonly deviceNames: ReadonlyArray<string>;

  /**
   * crates/wonderd/src/triage_redaction.rs Redactor::new. `home` is this user's home directory,
   * `hostnames` the computer's own names, `deviceNames` paired phone names and sign-in accounts.
   */
  constructor(home: string | undefined, hostnames: Iterable<string>, deviceNames: Iterable<string>) {
    const keep = (name: string): boolean => charCount(name.trim()) >= 3;
    // Longest first (by UTF-8 length, a stable sort), so "Sam's iPhone 15" goes before "Sam's iPhone".
    const longestFirst = (names: Iterable<string>): Array<string> =>
      [...names].filter(keep).toSorted((left, right) => byteLength(right) - byteLength(left));
    this.hostnames = longestFirst(hostnames);
    this.deviceNames = longestFirst(deviceNames);
    const trimmed = home?.replace(/[/\\]+$/, "");
    this.home = trimmed !== undefined && byteLength(trimmed) > 1 ? trimmed : undefined;
  }

  /** crates/wonderd/src/triage_redaction.rs Redactor::scrub */
  scrub(text: string): string {
    return rustLines(text)
      .map((line) => this.scrubLine(line))
      .join("\n");
  }

  /**
   * crates/wonderd/src/triage_redaction.rs Redactor::scrub_value. Every string in `value`, keys
   * excepted, scrubbed; returns a new value (the Rust function changes its argument in place).
   */
  scrubValue(value: JsonValue): JsonValue {
    if (typeof value === "string") return this.scrub(value);
    if (Array.isArray(value)) return (value as ReadonlyArray<JsonValue>).map((item) => this.scrubValue(item));
    if (value !== null && typeof value === "object") {
      const out: Record<string, JsonValue> = {};
      for (const [key, item] of Object.entries(value as { readonly [key: string]: JsonValue })) {
        const replaced =
          isConversationField(key) && !disabled("conversation")
            ? typeof item === "string" || (item !== null && typeof item === "object")
              ? "<omitted>"
              : item
            : this.scrubValue(item);
        Object.defineProperty(out, key, { value: replaced, enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
    return value;
  }

  // crates/wonderd/src/triage_redaction.rs Redactor::scrub_line
  private scrubLine(line: string): string {
    const stages: ReadonlyArray<readonly [Stage, (text: string) => string]> = [
      ["links", links],
      ["secrets", secrets],
      ["conversation", conversation],
      ["home-folder", (text) => this.homeFolder(text)],
      ["user-folders", userFolders],
      ["addresses", addresses],
      ["mesh-hostnames", meshHostnames],
      ["computer-names", (text) => this.names(text, this.hostnames, "<hostname>")],
      ["phone-names", (text) => this.names(text, this.deviceNames, "<device-name>")],
      ["emails", emails],
    ];
    let text = line;
    for (const [name, stage] of stages) {
      if (!disabled(name)) text = stage(text);
    }
    return disabled("line-length") ? text : truncate(text);
  }

  // crates/wonderd/src/triage_redaction.rs Redactor::home_folder
  private homeFolder(text: string): string {
    const home = this.home;
    if (home === undefined) return text;
    const replaced = replaceCi(text, home, "~");
    // The same folder as Windows writes it with the other slash.
    const flipped = home.includes("\\") ? home.replaceAll("\\", "/") : home.replaceAll("/", "\\");
    return replaceCi(replaced, flipped, "~");
  }

  // crates/wonderd/src/triage_redaction.rs Redactor::names
  private names(text: string, names: ReadonlyArray<string>, replacement: string): string {
    return names.reduce((current, name) => replaceCi(current, name, replacement), text);
  }
}

const UNIX_FOLDERS = rx(String.raw`(?:/home/[^/\s:;,]+|/Users/[^/\s:;,]+|/root${B})`);
const WINDOWS_FOLDERS = rx(String.raw`[A-Z]:[\\/]+Users[\\/]+[^\\/\s:;,]+`, "i");

/** crates/wonderd/src/triage_redaction.rs user_folders: `/home/<user>`, `/Users/<user>`, `C:\Users\<user>`. */
function userFolders(text: string): string {
  return text.replace(UNIX_FOLDERS, () => "~").replace(WINDOWS_FOLDERS, () => "~");
}

const MESH = rx(String.raw`${B}(?:[a-z0-9_-]+\.)+(?:ts\.net|local|lan|home\.arpa|internal|localdomain)${B}`, "i");

// crates/wonderd/src/triage_redaction.rs mesh_hostnames
function meshHostnames(text: string): string {
  return text.replace(MESH, () => "<hostname>");
}

const EMAIL = rx(String.raw`[A-Za-z0-9._%+\-]+@[A-Za-z0-9\-]+(?:\.[A-Za-z0-9\-]+)+`);

// crates/wonderd/src/triage_redaction.rs emails
function emails(text: string): string {
  return text.replace(EMAIL, () => "<email>");
}

/** crates/wonderd/src/triage_redaction.rs replace_ci: case-insensitive literal replacement. */
function replaceCi(text: string, needle: string, replacement: string): string {
  if (needle === "") return text;
  return text.replace(rx(escapeRegex(needle), "i"), () => replacement);
}

const URL_PATTERN = rx(String.raw`${B}([a-z][a-z0-9+.\-]*)://([^\s"'<>)\]]*)`, "i");

// crates/wonderd/src/triage_redaction.rs links
function links(text: string): string {
  return text.replace(URL_PATTERN, (_whole, schemeText: string, rest: string) => {
    const scheme = schemeText.replace(/[A-Z]/g, (char) => char.toLowerCase());
    const web = scheme === "http" || scheme === "https" || scheme === "ws" || scheme === "wss";
    // A query or fragment can follow the host directly: `host?code=…`.
    const found = rest.search(/[/?#]/);
    const pathStart = found < 0 ? rest.length : found;
    const pairing = rest.slice(pathStart).startsWith("/pair") || rest.includes("#");
    if (!web || pairing) return "<pairing-link>";
    const authority = rest.slice(0, pathStart);
    const host = authority.slice(authority.lastIndexOf("@") + 1);
    const path = rest.slice(pathStart).split(/[?#]/)[0] ?? "";
    const query = rest.includes("?") ? "?<redacted>" : "";
    return `${scheme}://${host}${path}${query}`;
  });
}

const HEADER = rx(String.raw`${B}(bearer)\s+[A-Za-z0-9._~+/=\-]{6,}`, "i");
const ASSIGNED = rx(
  String.raw`((?:"|')?[${W}.\-]*(?:token|secret|password|passwd|passphrase|api[_\-]?key|apikey|access[_\-]?key|private[_\-]?key|credential|capability|cookie|signature|authorization|pairing[_\-]?code|verification[_\-]?code|host[_\-]?key[_\-]?pin|voice[_\-]?key|nonce)[${W}.\-]*(?:"|')?\s*[:=]\s*(?:(?:bearer|basic)\s+)?)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;}&]+)`,
  "i",
);
const VENDOR = rx(
  String.raw`${B}(?:sk|pk|rk)-[A-Za-z0-9_\-]{12,}|${B}gh[pousr]_[A-Za-z0-9]{16,}|${B}github_pat_[A-Za-z0-9_]{16,}|${B}tskey-[A-Za-z0-9\-]{8,}|${B}xox[baprs]-[A-Za-z0-9\-]{8,}|${B}AKIA[0-9A-Z]{16}${B}|${B}eyJ[A-Za-z0-9_\-]{6,}\.[A-Za-z0-9_\-]{6,}\.[A-Za-z0-9_\-]*`,
);
const OPAQUE = rx(String.raw`[A-Za-z0-9_\-]{32,}`);

// crates/wonderd/src/triage_redaction.rs secrets
function secrets(text: string): string {
  let out = text.replace(HEADER, (_whole, bearer: string) => `${bearer} <secret>`);
  out = out.replace(ASSIGNED, (_whole, name: string, value: string) => {
    // Keep the quotes, so JSON stays JSON.
    const quote = value[0] === '"' || value[0] === "'" ? value[0] : undefined;
    return quote === undefined ? `${name}<secret>` : `${name}${quote}<secret>${quote}`;
  });
  out = out.replace(VENDOR, () => "<secret>");
  // Keys, pins and pairing secrets are long runs of letters and digits.
  return out.replace(OPAQUE, (run) => (/[A-Za-z]/.test(run) && /[0-9]/.test(run) ? "<secret>" : run));
}

/** crates/wonderd/src/triage_redaction.rs CONVERSATION_FIELDS: JSON fields that carry what an agent said or was told. */
const CONVERSATION_FIELDS: ReadonlyArray<string> = [
  "text",
  "content",
  "prompt",
  "input",
  "output",
  "body",
  "delta",
  "transcript",
  "patch",
  "diff",
  "arguments",
  "instructions",
  "reply",
];

/** crates/wonderd/src/triage_redaction.rs is_conversation_field (`eq_ignore_ascii_case`). */
function isConversationField(key: string): boolean {
  const lowered = key.replace(/[A-Z]/g, (char) => char.toLowerCase());
  return CONVERSATION_FIELDS.includes(lowered);
}

const FIELD = rx(String.raw`"([a-z_]+)"\s*:\s*`, "i");

/**
 * crates/wonderd/src/triage_redaction.rs conversation: a conversation field's string, object or
 * array value is replaced whole; a value cut off by the end of the line goes to its end.
 */
function conversation(text: string): string {
  const field = new RegExp(FIELD.source, FIELD.flags);
  let out = "";
  let last = 0;
  let from = 0;
  for (;;) {
    field.lastIndex = from;
    const found = field.exec(text);
    if (found === null) break;
    const start = found.index;
    const end = start + found[0].length;
    from = end;
    if (start < last || !isConversationField(found[1] ?? "")) continue;
    const valueEnd = jsonValueEnd(text, end);
    if (valueEnd === undefined) continue;
    out += `${text.slice(last, end)}"<omitted>"`;
    last = valueEnd;
    from = valueEnd;
  }
  return out + text.slice(last);
}

/**
 * crates/wonderd/src/triage_redaction.rs json_value_end: where the JSON string, object or array at
 * `start` ends, or the end of `text` when it is cut off; undefined for numbers, booleans and null.
 */
function jsonValueEnd(text: string, start: number): number | undefined {
  const open = text[start];
  if (open !== '"' && open !== "{" && open !== "[") return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') {
        inString = false;
        if (depth === 0) return index + 1;
      }
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") {
      depth = Math.max(0, depth - 1);
      if (depth === 0) return index + 1;
    }
  }
  return text.length;
}

const DEVICE = rx(
  String.raw`${B}(?:devices?|phones?|iphones?|ipads?|android|pixel|galaxy|tablets?|paired|pairing|labels?|named|device[_\-]?name|(?:dis)?connect(?:ed|ing|s|ions?)?|accept(?:ed|s)?|reject(?:ed|s)?|handshakes?|peers?|clients?|joined|authenticated|authorized|attached|subscribed)${B}`,
  "i",
);
// The right single quote as the pattern's own escape: a release's chunks are ASCII (cli/pack/asciiChunks.ts),
// and a tagged template's raw text cannot be escaped for it.
const POSSESSIVE = rx(String.raw`${B}([\p{L}\p{N}_\-]+)['\u2019]s${B}`, "i");
const NOT_NAMES: ReadonlyArray<string> = ["it", "that", "there", "what", "let", "here", "who", "he", "she", "how", "where", "when"];

/**
 * crates/wonderd/src/triage_redaction.rs mentions_device: whether a log line speaks of a phone or
 * paired device, a connection or a remote address, where a phone's name can appear unannounced.
 */
export function mentionsDevice(line: string): boolean {
  return (
    new RegExp(DEVICE.source, "ui").test(line) ||
    addresses(line) !== line ||
    [...line.matchAll(POSSESSIVE)].some((caps) => !NOT_NAMES.includes((caps[1] ?? "").toLowerCase()))
  );
}

// crates/wonderd/src/triage_redaction.rs truncate
function truncate(text: string): string {
  const chars = [...text];
  if (chars.length <= MAX_LINE) return text;
  return `${chars.slice(0, MAX_LINE).join("")}…[truncated]`;
}

/** Rust `Ipv4Addr::from_str`: four decimal octets, no leading zeros, each at most 255. */
function parseIpv4(text: string): ReadonlyArray<number> | undefined {
  const parts = text.split(".");
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^[0-9]{1,3}$/.test(part) || (part.length > 1 && part.startsWith("0"))) return undefined;
    const value = Number(part);
    if (value > 255) return undefined;
    octets.push(value);
  }
  return octets;
}

/** Rust `Ipv6Addr::from_str`: eight 16-bit groups, `::` at most once, an IPv4 tail allowed, no zone. */
function parseIpv6(text: string): ReadonlyArray<number> | undefined {
  const groupsOf = (half: string, allowV4: boolean): number[] | undefined => {
    if (half === "") return [];
    const out: number[] = [];
    const parts = half.split(":");
    for (const [index, part] of parts.entries()) {
      if (allowV4 && index === parts.length - 1 && part.includes(".")) {
        const v4 = parseIpv4(part);
        if (v4 === undefined) return undefined;
        out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
      } else if (/^[0-9A-Fa-f]{1,4}$/.test(part)) {
        out.push(Number.parseInt(part, 16));
      } else {
        return undefined;
      }
    }
    return out;
  };
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  if (halves.length === 1) {
    const groups = groupsOf(text, true);
    return groups !== undefined && groups.length === 8 ? groups : undefined;
  }
  const head = groupsOf(halves[0]!, false);
  const tail = groupsOf(halves[1]!, true);
  if (head === undefined || tail === undefined || head.length + tail.length > 7) return undefined;
  return [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => 0), ...tail];
}

type Address = { readonly v4: ReadonlyArray<number> } | { readonly v6: ReadonlyArray<number> };

/** Rust `IpAddr::from_str`. */
function parseIpAddr(text: string): Address | undefined {
  const v4 = parseIpv4(text);
  if (v4 !== undefined) return { v4 };
  const v6 = parseIpv6(text);
  return v6 === undefined ? undefined : { v6 };
}

// crates/wonderd/src/triage_redaction.rs address_label
function addressLabel(address: Address): string | undefined {
  if ("v4" in address) {
    const [a = 0, b = 0] = address.v4;
    if (a === 127 || address.v4.every((octet) => octet === 0)) return undefined;
    if (a === 100 && b >= 64 && b < 128) return "<tailscale-ip>";
    const isPrivate = a === 10 || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168);
    if (isPrivate || (a === 169 && b === 254)) return "<lan-ip>";
    return "<ip>";
  }
  const segments = address.v6;
  const loopback = segments.slice(0, 7).every((segment) => segment === 0) && segments[7] === 1;
  if (loopback || segments.every((segment) => segment === 0)) return undefined;
  const first = segments[0]!;
  if (first === 0xfd7a && segments[1] === 0x115c && segments[2] === 0xa1e0) return "<tailscale-ip>";
  if ((first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80) return "<lan-ip>";
  return "<ip>";
}

const V4 = rx(String.raw`${B}(?:\p{Nd}{1,3}\.){3}\p{Nd}{1,3}${B}`);
const V6 = rx(String.raw`[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*`);

/** ASCII letters, digits and `_`, as the Rust closure `word` checks a neighbour. */
const isWordChar = (char: string | undefined): boolean => char !== undefined && /^[A-Za-z0-9_]$/.test(char);

// crates/wonderd/src/triage_redaction.rs addresses
function addresses(input: string): string {
  const text = input.replace(V4, (found) => {
    const address = parseIpAddr(found);
    return (address === undefined ? undefined : addressLabel(address)) ?? found;
  });
  // Candidates are runs of hex digits, colons and dots; only a whole run that parses counts.
  let out = "";
  let last = 0;
  for (const found of text.matchAll(V6)) {
    const start = found.index;
    // A match that began inside an address already replaced (with its zone) is not another one.
    if (start < last) continue;
    const whole = found[0];
    const trimmed = whole.replace(/[.:]+$/, "");
    let end: number | undefined;
    let label: string | undefined;
    for (const candidate of [whole, trimmed]) {
      const address = parseIpAddr(candidate);
      const named = address === undefined ? undefined : addressLabel(address);
      if (named !== undefined) {
        end = start + candidate.length;
        label = named;
        break;
      }
    }
    if (end === undefined || label === undefined) continue;
    const before = start > 0 ? [...text.slice(0, start)].at(-1) : undefined;
    const after = [...text.slice(end, end + 2)][0];
    if (isWordChar(before) || isWordChar(after)) continue;
    out += text.slice(last, start) + label;
    last = end;
    // A zone such as `%en0` belongs to the address.
    if (text.startsWith("%", last)) {
      const zone = text.slice(last + 1).search(/[^A-Za-z0-9._-]/);
      last += 1 + (zone < 0 ? text.length - last - 1 : zone);
    }
  }
  return out + text.slice(last);
}

// ----- crates/wonderd/src/logging.rs -----

/** crates/wonderd/src/logging.rs SENSITIVE_KEYS: key fragments whose values are never logged or served. */
export const SENSITIVE_KEYS: ReadonlyArray<string> = [
  "token",
  "secret",
  "cookie",
  "privatekey",
  "authorization",
  "credential",
  "password",
  "prompt",
  "audio",
  "verification",
  "challenge",
  "nonce",
];

/** crates/wonderd/src/logging.rs MAX_LOG_LINE_CHARS: the longest line `redactLogLine` returns. */
export const MAX_LOG_LINE_CHARS = 2000;

const asciiLower = (text: string): string => text.replace(/[A-Z]/g, (char) => char.toLowerCase());

const holdsCredential = (text: string): boolean =>
  text.includes("#secret=") || text.includes("Bearer ") || text.includes("authorization=");

/**
 * crates/wonderd/src/logging.rs redact_log_line: a JSON record through the logger's redaction
 * (written back as serde_json writes a `Value`), any other line through `redactText`; then cut.
 */
export function redactLogLine(input: string): string {
  const line = input.replace(/[\r\n]+$/, "");
  const parsed = Serde.parse(line);
  const value = Result.isSuccess(parsed) ? parsed.success : undefined;
  const isObject = value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Serde.Float);
  const redacted = isObject ? Serde.toStringSorted(redact(value as Serde.Value)) : redactText(line);
  const chars = [...redacted];
  return chars.length > MAX_LOG_LINE_CHARS ? `${chars.slice(0, MAX_LOG_LINE_CHARS).join("")}…` : redacted;
}

/** crates/wonderd/src/logging.rs redact_text: the value of each sensitive `key=value`, or the whole line. */
export function redactText(line: string): string {
  if (holdsCredential(line)) return "[REDACTED]";
  let out = "";
  let rest = line;
  for (let equals = rest.indexOf("="); equals >= 0; equals = rest.indexOf("=")) {
    const before = rest.slice(0, equals + 1);
    const after = rest.slice(equals + 1);
    out += before;
    let keyStart = 0;
    for (let index = equals - 1; index >= 0; index -= 1) {
      if (!/[A-Za-z0-9_-]/.test(before[index]!)) {
        keyStart = index + 1;
        break;
      }
    }
    const key = asciiLower(before.slice(keyStart, equals));
    if (SENSITIVE_KEYS.some((needle) => key.includes(needle))) {
      const found = after.search(/[ &]/);
      const end = found < 0 ? after.length : found;
      if (end > 0) out += "[REDACTED]";
      rest = after.slice(end);
    } else {
      rest = after;
    }
  }
  return out + rest;
}

/** crates/wonderd/src/logging.rs redact: sensitive keys and credential-bearing strings, nested. */
export function redact(value: Serde.Value): Serde.Value {
  if (Array.isArray(value)) return (value as ReadonlyArray<Serde.Value>).map(redact);
  if (value !== null && typeof value === "object" && !(value instanceof Serde.Float)) {
    const out: Record<string, Serde.Value> = {};
    for (const [key, item] of Object.entries(value as { readonly [key: string]: Serde.Value })) {
      const lowered = asciiLower(key);
      const hidden =
        SENSITIVE_KEYS.some((needle) => lowered.includes(needle)) ||
        lowered === "code" ||
        lowered === "phonecode" ||
        lowered === "phone_code";
      Object.defineProperty(out, key, {
        value: hidden ? "[REDACTED]" : redact(item),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  if (typeof value === "string" && holdsCredential(value)) return "[REDACTED]";
  return value;
}
