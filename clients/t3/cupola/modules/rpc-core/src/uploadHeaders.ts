/**
 * How `http.request`'s `upload` reaches the route that stages it (http-bridge `uploads.ts`;
 * RPC.md, "HTTP through `http.request`", Uploads). `dispatchHttp` turns the param into these
 * request headers and the chunk's bytes; the route answers how much it holds in `STAGED`.
 * Cupola's own: the Rust host had no `upload`.
 */

/** The device's path for one upload: T3's `/api/attachments/upload/<signed token>`. */
export const PATH_PREFIX = "/api/v1/t3/attachments/upload/";

export const OFFSET = "x-cupola-upload-offset";
export const TOTAL = "x-cupola-upload-total";
export const SHA256 = "x-cupola-upload-sha256";
/** Response: bytes of this upload the host holds, answered by `http.request` as `staged`. */
export const STAGED = "x-cupola-upload-staged";
/** Response: the call itself was malformed; `http.request` answers `-32602` with this sentence. */
export const INVALID_PARAMS = "x-cupola-invalid-params";

export const isUploadPath = (method: string, path: string): boolean =>
  method === "POST" && path.startsWith(PATH_PREFIX) && !path.slice(PATH_PREFIX.length).includes("/");

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** The chunk a call carries: canonical base64, or nothing for an empty chunk. */
export function chunkBytes(body: string | undefined): Uint8Array | undefined {
  if (body === undefined || body === "") return new Uint8Array();
  return BASE64.test(body) ? new Uint8Array(Buffer.from(body, "base64")) : undefined;
}

export const fromParams = (upload: {
  readonly offset: bigint;
  readonly totalBytes: bigint;
  readonly sha256: string;
  readonly contentType: string;
}): Record<string, string> => ({
  [OFFSET]: String(upload.offset),
  [TOTAL]: String(upload.totalBytes),
  [SHA256]: upload.sha256,
  "content-type": upload.contentType,
});
