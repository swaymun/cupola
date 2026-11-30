/**
 * Does an asset's body match the type T3 served it as? The host checks this before a T3 asset
 * (`assets.createUrl`'s signed URL) reaches a device through `http.request`, so a page, picture or
 * download that is not what its type says is refused instead of shown or saved.
 *
 * The check reads the first bytes for a format's signature, as a browser's sniffer does, and
 * compares families, not exact names (a QuickTime movie and an MP4 share ISO BMFF). A type it has
 * no signature for passes unless the body is plainly another known format.
 */

/** A body format recognized by its first bytes. */
type Family =
  | "png"
  | "jpeg"
  | "gif"
  | "webp"
  | "ico"
  | "tiff"
  | "pdf"
  | "isobmff"
  | "matroska"
  | "mpeg-audio"
  | "wav"
  | "ogg"
  | "flac"
  | "zip"
  | "gzip"
  | "sqlite"
  | "woff"
  | "woff2"
  | "sfnt";

const ascii = (bytes: Uint8Array, at: number, text: string): boolean =>
  bytes.length >= at + text.length && [...text].every((char, index) => bytes[at + index] === char.charCodeAt(0));
const starts = (bytes: Uint8Array, prefix: ReadonlyArray<number>): boolean =>
  bytes.length >= prefix.length && prefix.every((byte, index) => bytes[index] === byte);

const SIGNATURES: ReadonlyArray<readonly [Family, (bytes: Uint8Array) => boolean]> = [
  ["png", (b) => starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ["jpeg", (b) => starts(b, [0xff, 0xd8, 0xff])],
  ["gif", (b) => ascii(b, 0, "GIF87a") || ascii(b, 0, "GIF89a")],
  ["webp", (b) => ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP")],
  ["wav", (b) => ascii(b, 0, "RIFF") && ascii(b, 8, "WAVE")],
  ["ico", (b) => starts(b, [0x00, 0x00, 0x01, 0x00]) && b.length >= 6],
  ["tiff", (b) => starts(b, [0x49, 0x49, 0x2a, 0x00]) || starts(b, [0x4d, 0x4d, 0x00, 0x2a])],
  ["pdf", (b) => ascii(b, 0, "%PDF-")],
  ["isobmff", (b) => ascii(b, 4, "ftyp")],
  ["matroska", (b) => starts(b, [0x1a, 0x45, 0xdf, 0xa3])],
  ["mpeg-audio", (b) => ascii(b, 0, "ID3") || (b.length >= 2 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0)],
  ["ogg", (b) => ascii(b, 0, "OggS")],
  ["flac", (b) => ascii(b, 0, "fLaC")],
  ["zip", (b) => starts(b, [0x50, 0x4b, 0x03, 0x04]) || starts(b, [0x50, 0x4b, 0x05, 0x06])],
  ["gzip", (b) => starts(b, [0x1f, 0x8b])],
  ["sqlite", (b) => ascii(b, 0, "SQLite format 3\u0000")],
  ["woff", (b) => ascii(b, 0, "wOFF")],
  ["woff2", (b) => ascii(b, 0, "wOF2")],
  ["sfnt", (b) => starts(b, [0x00, 0x01, 0x00, 0x00]) || ascii(b, 0, "OTTO")],
];

/** The family each type with a signature must have. Types are compared lower case, without parameters. */
const FAMILY_OF: ReadonlyMap<string, Family> = new Map<string, Family>([
  ["image/png", "png"],
  ["image/apng", "png"],
  ["image/jpeg", "jpeg"],
  ["image/jpg", "jpeg"],
  ["image/pjpeg", "jpeg"],
  ["image/gif", "gif"],
  ["image/webp", "webp"],
  ["image/x-icon", "ico"],
  ["image/vnd.microsoft.icon", "ico"],
  ["image/tiff", "tiff"],
  ["application/pdf", "pdf"],
  ["image/avif", "isobmff"],
  ["image/heic", "isobmff"],
  ["image/heif", "isobmff"],
  ["video/mp4", "isobmff"],
  ["video/quicktime", "isobmff"],
  ["video/3gpp", "isobmff"],
  ["video/x-m4v", "isobmff"],
  ["audio/mp4", "isobmff"],
  ["audio/x-m4a", "isobmff"],
  ["audio/m4a", "isobmff"],
  ["video/webm", "matroska"],
  ["audio/webm", "matroska"],
  ["video/x-matroska", "matroska"],
  ["audio/mpeg", "mpeg-audio"],
  ["audio/mp3", "mpeg-audio"],
  ["audio/wav", "wav"],
  ["audio/wave", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/ogg", "ogg"],
  ["video/ogg", "ogg"],
  ["application/ogg", "ogg"],
  ["audio/flac", "flac"],
  ["audio/x-flac", "flac"],
  ["application/zip", "zip"],
  ["application/x-zip-compressed", "zip"],
  ["application/java-archive", "zip"],
  ["application/x-java-archive", "zip"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "zip"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "zip"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "zip"],
  ["application/vnd.oasis.opendocument.text", "zip"],
  ["application/vnd.oasis.opendocument.spreadsheet", "zip"],
  ["application/vnd.oasis.opendocument.presentation", "zip"],
  ["application/epub+zip", "zip"],
  ["application/gzip", "gzip"],
  ["application/x-gzip", "gzip"],
  ["application/vnd.sqlite3", "sqlite"],
  ["application/x-sqlite3", "sqlite"],
  ["font/woff", "woff"],
  ["font/woff2", "woff2"],
  ["font/ttf", "sfnt"],
  ["font/otf", "sfnt"],
]);

/** Types that say nothing about the body (T3's `GENERIC_MIME_TYPES`): any body matches. */
const GENERIC = new Set([
  "application/octet-stream",
  "binary/octet-stream",
  "application/unknown",
  "video/mp2t",
  "video/vnd.dlna.mpeg-tts",
]);

const TEXT_APPLICATION = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/ecmascript",
  "application/x-ndjson",
  "application/rtf",
  "application/toml",
  "application/yaml",
  "application/x-yaml",
  "application/sql",
]);

/** The type without parameters, lower case: `text/html; charset=utf-8` is `text/html`. */
export const essence = (contentType: string): string => (contentType.split(";", 1)[0] ?? "").trim().toLowerCase();

const textual = (type: string): boolean =>
  type.startsWith("text/") || TEXT_APPLICATION.has(type) || type.endsWith("+json") || type.endsWith("+xml");

const sniffFamily = (body: Uint8Array): Family | undefined => SIGNATURES.find(([, test]) => test(body))?.[0];

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Text a browser would show as text: UTF-8 (a UTF-16 byte-order mark also counts) without NUL bytes. */
function isText(body: Uint8Array): boolean {
  if (starts(body, [0xfe, 0xff]) || starts(body, [0xff, 0xfe])) return true;
  if (body.includes(0)) return false;
  try {
    utf8.decode(body);
    return true;
  } catch {
    return false;
  }
}

/** Whether `contentType` names a format this file knows by its first bytes, or a picture, sound or movie. */
export const promisesFormat = (contentType: string): boolean => {
  const declared = essence(contentType);
  return FAMILY_OF.has(declared) || /^(image|audio|video)\//.test(declared);
};

export type Verdict =
  | { readonly _tag: "Match" }
  | { readonly _tag: "Mismatch"; readonly declared: string; readonly found: string };

/** Whether `body` is what `contentType` says. A missing type never matches. */
export function check(contentType: string | undefined, body: Uint8Array): Verdict {
  const declared = contentType === undefined ? "" : essence(contentType);
  if (declared === "" || !declared.includes("/")) {
    return { _tag: "Mismatch", declared: declared === "" ? "(none)" : declared, found: "a body without a type" };
  }
  if (GENERIC.has(declared)) return { _tag: "Match" };
  const found = sniffFamily(body);
  const wanted = FAMILY_OF.get(declared);
  if (wanted !== undefined) {
    return found === wanted ? { _tag: "Match" } : { _tag: "Mismatch", declared, found: found ?? describe(body) };
  }
  // Text is judged as text: a note that happens to begin with "%PDF-" or "ID3" is still a note.
  if (textual(declared)) return isText(body) ? { _tag: "Match" } : { _tag: "Mismatch", declared, found: found ?? "binary data" };
  // A type without a signature here: it passes unless the body is another known format, or text
  // where a picture, sound or movie was promised.
  if (found !== undefined) return { _tag: "Mismatch", declared, found };
  if (/^(image|audio|video)\//.test(declared) && body.length > 0 && isText(body)) {
    return { _tag: "Mismatch", declared, found: "text" };
  }
  return { _tag: "Match" };
}

const describe = (body: Uint8Array): string => (body.length === 0 ? "an empty body" : isText(body) ? "text" : "unrecognized data");
