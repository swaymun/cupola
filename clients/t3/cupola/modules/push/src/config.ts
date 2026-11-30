/**
 * Where pushes are sent, as the Rust host reads it from its environment on every call
 * (crates/wonderd/src/push.rs `endpoint`, `config`).
 */
import * as Option from "effect/Option";

export type Env = Readonly<Record<string, string | undefined>>;

/** crates/wonderd/src/push.rs OFFICIAL_ENDPOINT */
export const OFFICIAL_ENDPOINT = "https://wonder-push.saimun-shahee.workers.dev";

/**
 * crates/wonderd/src/push.rs endpoint. `WONDER_PUSH_ENDPOINT`, else the official service: an https
 * origin and nothing more (no credentials, query or fragment; the path is `/`), without its
 * trailing slashes. Anything else is no endpoint, and registration answers 503.
 */
export function endpoint(env: Env): Option.Option<string> {
  const value = env["WONDER_PUSH_ENDPOINT"] ?? OFFICIAL_ENDPOINT;
  if (!URL.canParse(value)) return Option.none();
  const url = new URL(value);
  // `Url::query()` and `fragment()` are `Some("")` for a bare `?` or `#`, which `href` keeps.
  const plain =
    url.protocol === "https:" &&
    url.hostname !== "" &&
    url.username === "" &&
    url.password === "" &&
    !url.href.includes("?") &&
    !url.href.includes("#") &&
    url.pathname === "/";
  return plain ? Option.some(value.replace(/\/+$/, "")) : Option.none();
}

/** crates/wonderd/src/push.rs config: the `json!` it answers (written with sorted keys). */
export const configuration = (env: Env) => ({
  endpoint: Option.getOrNull(endpoint(env)),
  topic: env["WONDER_PUSH_TOPIC"] ?? "com.swaymun.wonder",
  environment: env["WONDER_PUSH_ENVIRONMENT"] ?? "production",
  previewVersion: 1,
});

const HEX = "[0-9a-fA-F]";
const UUID_FORMS = [
  new RegExp(`^${HEX}{8}-${HEX}{4}-${HEX}{4}-${HEX}{4}-${HEX}{12}$`),
  new RegExp(`^${HEX}{32}$`),
  new RegExp(`^\\{${HEX}{8}-${HEX}{4}-${HEX}{4}-${HEX}{4}-${HEX}{12}\\}$`),
  new RegExp(`^urn:uuid:${HEX}{8}-${HEX}{4}-${HEX}{4}-${HEX}{4}-${HEX}{12}$`),
];

/** `uuid::Uuid::parse_str(..).is_ok()`: hyphenated, 32 hex digits, braced, or a `urn:uuid:`. */
export const isUuid = (value: string): boolean => UUID_FORMS.some((form) => form.test(value));

/**
 * `URL_SAFE_NO_PAD.decode`: the unpadded URL-safe alphabet only, with no stray bits after the last
 * byte. None for anything else.
 */
export function decodeBase64Url(value: string): Option.Option<Uint8Array> {
  if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) return Option.none();
  const bytes = Buffer.from(value, "base64url");
  return bytes.toString("base64url") === value ? Option.some(new Uint8Array(bytes)) : Option.none();
}
