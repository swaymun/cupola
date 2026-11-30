import { describe, expect, test } from "bun:test";

import { sha256Hex } from "../../seam/bytes.ts";
import { computerFileAddress, UPLOAD_PULL_BYTES } from "../../seam/protocol.ts";
import { computerFileOf } from "../computerFiles.ts";
import { HostRefused, type HostResponse, type RequestOptions } from "./connection.ts";
import { namedDescriptor } from "./sideChannels.ts";
import {
  assetFromComputer,
  FILE_DAMAGED,
  FILE_GONE,
  fileHeaders,
  uploadToComputer,
  UPLOAD_EXPIRED,
  UPLOAD_HOST_OLD,
  UPLOAD_HOST_SLOW,
  UPLOAD_INTERRUPTED,
  UPLOAD_PATIENCE_MS,
  type FileRequest,
  type UploadTiming,
} from "./t3Files.ts";

const text = (answer: { readonly bytes: Uint8Array }): string => new TextDecoder().decode(answer.bytes);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe("a file from the computer", () => {
  test("is asked for on the computer's path, and shown only when its bytes are the ones the computer named", async () => {
    const asked: Array<string> = [];
    const computer =
      (sha256: string | undefined): FileRequest =>
      async (method, path, _body, options) => {
        asked.push(`${method} ${path} ${JSON.stringify(options)}`);
        return { status: 200, json: null, bytes: PNG, contentType: "image/png", ...(sha256 === undefined ? {} : { sha256 }) };
      };
    const good = await assetFromComputer(computer(await sha256Hex(PNG)), "/api/assets/tok.sig/icon.png", "?v=2");
    expect(asked).toEqual(['GET /api/v1/t3/assets/tok.sig/icon.png?v=2 {"bytes":true}']);
    expect(good.status).toBe(200);
    expect(good.bytes).toEqual(PNG);
    expect(good.headers["content-type"]).toBe("image/png");
    expect(good.headers["x-content-type-options"]).toBe("nosniff");
    // Other bytes, or no hash at all: nothing of the file is shown.
    for (const sha256 of ["0".repeat(64), undefined]) {
      const bad = await assetFromComputer(computer(sha256), "/api/assets/tok.sig/icon.png", "");
      expect(bad.status).toBe(502);
      expect(JSON.parse(text(bad))).toEqual({ message: FILE_DAMAGED });
    }
  });

  test("a refusal is a sentence, and only T3's asset paths are asked for", async () => {
    const refused: FileRequest = async () => ({ status: 404, json: { detail: "gone" }, errorCode: "asset_not_found" });
    const gone = await assetFromComputer(refused, "/api/assets/tok/icon.png", "");
    expect(gone.status).toBe(404);
    expect(JSON.parse(text(gone))).toEqual({ message: FILE_GONE });
    const never: FileRequest = async () => {
      throw new Error("asked");
    };
    for (const path of ["/api/auth/session", "/api/assets/tok", "/api/assets/tok/", "/api/v1/devices"]) {
      expect((await assetFromComputer(never, path, "")).status).toBe(404);
    }
  });

  test("a file in the page's subfolders is asked for as one name, and a path that could climb out never is", async () => {
    const asked: Array<string> = [];
    const computer: FileRequest = async (method, path) => {
      asked.push(`${method} ${path}`);
      return { status: 404, json: null, errorCode: "asset_not_found" };
    };
    for (const path of ["/api/assets/tok.sig/images/chart.png", "/api/assets/tok.sig/a/b%20c/d.png", "/api/assets/tok.sig/x%20y.png"]) {
      await assetFromComputer(computer, path, "?v=1");
    }
    expect(asked).toEqual([
      "GET /api/v1/t3/assets/tok.sig/images%2Fchart.png?v=1",
      "GET /api/v1/t3/assets/tok.sig/a%2Fb%20c%2Fd.png?v=1",
      "GET /api/v1/t3/assets/tok.sig/x%20y.png?v=1",
    ]);
    const never: FileRequest = async () => {
      throw new Error("asked");
    };
    for (const path of [
      "/api/assets/tok/../secret.png",
      "/api/assets/tok/images/../../secret.png",
      "/api/assets/tok/%2e%2e/secret.png",
      "/api/assets/tok/%2E%2E%2Fsecret.png",
      "/api/assets/tok/./chart.png",
      "/api/assets/tok//etc/passwd",
      "/api/assets/tok/%2Fetc%2Fpasswd",
      "/api/assets/tok/images%5C..%5Csecret.png",
      "/api/assets/tok/C:/secret.png",
      "/api/assets/tok/C%3A%5Csecret.png",
      "/api/assets/tok/chart.png%00.png",
      "/api/assets/tok/images/",
      "/api/assets/tok/%E0%A4%A",
      "/api/assets/..%2Ftok/chart.png",
    ]) {
      const refused = await assetFromComputer(never, path, "");
      expect([path, refused.status]).toEqual([path, 404]);
      expect(JSON.parse(text(refused))).toEqual({ message: FILE_GONE });
    }
  });

  test("a page from the computer never runs as an extension page", () => {
    expect(fileHeaders("text/html; charset=utf-8")["content-security-policy"]).toBe("sandbox allow-scripts allow-forms allow-popups allow-downloads");
    for (const type of ["image/svg+xml", "application/xhtml+xml", "text/xml", "text/plain", "application/javascript", "application/octet-stream"]) {
      expect(fileHeaders(type)["content-security-policy"]).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
    }
    for (const type of ["image/png", "image/jpeg", "video/mp4", "audio/mpeg", "application/pdf"]) {
      expect(fileHeaders(type)["content-security-policy"]).toBeUndefined();
    }
  });

  test("only a link address that names an asset becomes an extension address", () => {
    const origin = "chrome-extension://abcdefghijklmnop";
    expect(computerFileAddress("http://this-computer.cupola.invalid/api/assets/tok.sig/icon.png?v=1", origin)).toBe(
      `${origin}/computer-file/api/assets/tok.sig/icon.png?v=1`,
    );
    // A page's theme rides in its fragment, so the fragment stays.
    expect(computerFileAddress("http://this-computer.cupola.invalid/api/assets/tok.sig/page.html#t3-theme=%7B%7D", origin)).toBe(
      `${origin}/computer-file/api/assets/tok.sig/page.html#t3-theme=%7B%7D`,
    );
    // Another paired computer's asset names that computer, and the worker reads it back from the address.
    const elsewhere = computerFileAddress("http://computer-0123456789ab.cupola.invalid/api/assets/tok.sig/icon.png", origin);
    expect(elsewhere).toBe(`${origin}/computer-file/@computer-0123456789ab/api/assets/tok.sig/icon.png`);
    expect(computerFileOf(elsewhere!, origin)).toEqual({ pathname: "/api/assets/tok.sig/icon.png", search: "", computer: "computer-0123456789ab" });
    expect(computerFileOf(`${origin}/computer-file/api/assets/tok.sig/icon.png`, origin)).toEqual({ pathname: "/api/assets/tok.sig/icon.png", search: "" });
    expect(computerFileOf(`${origin}/computer-file/@not-a-computer/api/assets/tok.sig/icon.png`, origin)).toBeUndefined();
    for (const other of [
      "https://example.com/api/assets/tok/icon.png",
      "http://somewhere.cupola.invalid/api/assets/tok/icon.png",
      "http://this-computer.cupola.invalid/api/auth/session",
      "http://this-computer.cupola.invalid/api/assets/tok/a/b.png",
      "blob:chrome-extension://abc/1",
      "data:image/png;base64,AAAA",
      "/api/assets/tok/icon.png",
      "",
    ]) {
      expect(computerFileAddress(other, origin)).toBeUndefined();
    }
  });
});

describe("an attachment upload", () => {
  const file = new Uint8Array(UPLOAD_PULL_BYTES * 2 + 100).map((_, index) => index % 251);
  const upload = { size: file.length, sha256: "a".repeat(64), contentType: "image/png" };
  const source = (signal = new AbortController().signal) => {
    const pulls: Array<readonly [number, number, number]> = [];
    return {
      pulls,
      signal,
      read: async (offset: number, length: number, acknowledged: number) => {
        pulls.push([offset, length, acknowledged]);
        return file.subarray(offset, offset + length);
      },
    };
  };
  /** A clock that moves only when the upload waits: `waits` is every pause it took, in ms. */
  const clock = () => {
    let now = 0;
    const waits: Array<number> = [];
    const timing: UploadTiming = {
      now: () => now,
      sleep: async (ms) => {
        waits.push(ms);
        now += ms;
      },
    };
    return { timing, waits, advance: (ms: number) => (now += ms) };
  };
  /** A computer that stages chunks in order, with scripted trouble on some calls. */
  const computer = (trouble: Record<number, "lost" | "throw" | "busy"> = {}, final: HostResponse = { status: 204, json: null }) => {
    let staged = 0;
    const calls: Array<{ readonly path: string; readonly upload: NonNullable<RequestOptions["upload"]> }> = [];
    const request: FileRequest = async (method, path, body, options) => {
      expect(method).toBe("POST");
      expect(body).toBeUndefined();
      const chunk = options!.upload!;
      const call = calls.push({ path, upload: chunk });
      if (trouble[call] === "throw") throw new Error("The computer did not answer in time.");
      if (trouble[call] === "busy") throw new HostRefused(-32092, "Too many requests at once on this connection. Wait for some to finish.");
      if (chunk.offset !== staged) return { status: 409, json: { error: "upload_offset", staged }, errorCode: "upload_offset", staged };
      staged += Buffer.from(chunk.chunkBase64, "base64").length;
      // A lost answer: the computer took the chunk, the worker never heard.
      if (trouble[call] === "lost") throw new Error("The computer did not answer in time.");
      return staged < chunk.totalBytes ? { status: 202, json: null, staged } : final;
    };
    return { calls, request };
  };

  test("goes in chunks of at most 128 KiB, in order, to the computer's path", async () => {
    const host = computer();
    const from = source();
    const answer = await uploadToComputer(host.request, "/api/attachments/upload/tok.sig", "?x=1", upload, from);
    expect(answer.status).toBe(204);
    expect(host.calls.map((call) => [call.path, call.upload.offset, Buffer.from(call.upload.chunkBase64, "base64").length])).toEqual([
      ["/api/v1/t3/attachments/upload/tok.sig?x=1", 0, UPLOAD_PULL_BYTES],
      ["/api/v1/t3/attachments/upload/tok.sig?x=1", UPLOAD_PULL_BYTES, UPLOAD_PULL_BYTES],
      ["/api/v1/t3/attachments/upload/tok.sig?x=1", UPLOAD_PULL_BYTES * 2, 100],
    ]);
    expect(host.calls.every((call) => call.upload.totalBytes === file.length && call.upload.sha256 === upload.sha256 && call.upload.contentType === "image/png")).toBe(true);
    // Progress is what the computer holds, never what was merely sent.
    expect(from.pulls.map((pull) => pull[2])).toEqual([0, UPLOAD_PULL_BYTES, UPLOAD_PULL_BYTES * 2]);
  });

  test("resumes from what the computer holds after a lost answer, a failed call or a busy connection, pausing before each retry", async () => {
    const host = computer({ 2: "lost", 4: "throw", 5: "busy" });
    const time = clock();
    const answer = await uploadToComputer(host.request, "/api/attachments/upload/tok", "", upload, source(), time.timing);
    expect(answer.status).toBe(204);
    // Call 2 was taken but unheard; call 3 repeats it and learns the offset; 4 fails outright; 5 is
    // refused as busy; 6 ends it.
    expect(host.calls.map((call) => call.upload.offset)).toEqual([
      0,
      UPLOAD_PULL_BYTES,
      UPLOAD_PULL_BYTES,
      UPLOAD_PULL_BYTES * 2,
      UPLOAD_PULL_BYTES * 2,
      UPLOAD_PULL_BYTES * 2,
    ]);
    // A pause before every retry, growing while the computer holds nothing more, starting over after progress.
    expect(time.waits).toEqual([250, 250, 500]);
  });

  test("while the computer is still handing the whole file to T3, asks again with growing pauses for up to 60 s", async () => {
    const time = clock();
    // The computer holds every byte and posts to T3, which answers after `postingFor` ms.
    const posting = (postingFor: number, final: HostResponse = { status: 204, json: null }) => {
      let staged = 0;
      let postedAt: number | undefined;
      const offsets: Array<number> = [];
      const request: FileRequest = async (_method, _path, _body, options) => {
        const chunk = options!.upload!;
        offsets.push(chunk.offset);
        if (postedAt !== undefined) {
          if (time.timing.now() - postedAt < postingFor) return { status: 409, json: null, errorCode: "upload_offset", staged };
          return final;
        }
        if (chunk.offset !== staged) return { status: 409, json: null, errorCode: "upload_offset", staged };
        staged += Buffer.from(chunk.chunkBase64, "base64").length;
        if (staged < chunk.totalBytes) return { status: 202, json: null, staged };
        // The final chunk's answer is lost: the call timed out while T3 was taking the file.
        postedAt = time.timing.now();
        throw new Error("The computer did not answer in time.");
      };
      return { request, offsets };
    };
    const slow = posting(20_000);
    const answer = await uploadToComputer(slow.request, "/api/attachments/upload/tok", "", upload, source(), time.timing);
    expect(answer.status).toBe(204);
    // After the lost answer: the final chunk again (409: all staged), then empty asks at the end.
    expect(slow.offsets.slice(2, 4)).toEqual([UPLOAD_PULL_BYTES * 2, UPLOAD_PULL_BYTES * 2]);
    expect(slow.offsets.slice(4).every((offset) => offset === file.length)).toBe(true);
    // One pause before repeating the final chunk; once the computer holds it all, the asks start over.
    expect(time.waits).toEqual([250, 250, 500, 1_000, 2_000, 4_000, 5_000, 5_000, 5_000]);

    // T3 never answers within the patience: the tab is told T3 was slow, not that the connection dropped.
    const never = clock();
    const stuck = posting(Number.POSITIVE_INFINITY);
    const late = await uploadToComputer(stuck.request, "/api/attachments/upload/tok", "", upload, source(), never.timing);
    expect(late.status).toBe(504);
    expect(JSON.parse(text(late))).toEqual({ message: UPLOAD_HOST_SLOW });
    expect(never.waits.reduce((sum, wait) => sum + wait, 0)).toBeLessThanOrEqual(UPLOAD_PATIENCE_MS * 2);
  });

  test("a computer that does not take uploads in `http.request` is named, not called a dropped connection", async () => {
    let calls = 0;
    const older: FileRequest = async () => {
      calls += 1;
      throw new HostRefused(-32602, "unknown field `upload`, expected one of `responseCompression`, `method`, `path`, `body`, `compact`, `openFamilies`");
    };
    const answer = await uploadToComputer(older, "/api/attachments/upload/tok", "", upload, source(), clock().timing);
    expect(calls).toBe(1);
    expect(answer.status).toBe(502);
    expect(JSON.parse(text(answer))).toEqual({ message: UPLOAD_HOST_OLD });
  });

  test("gives up when the computer stays away, and tells the tab the computer's refusal in a sentence", async () => {
    const away: FileRequest = async () => {
      throw new Error("Cupola on this computer is not answering.");
    };
    const time = clock();
    const dropped = await uploadToComputer(away, "/api/attachments/upload/tok", "", upload, source(), time.timing);
    expect(dropped.status).toBe(503);
    expect(JSON.parse(text(dropped))).toEqual({ message: UPLOAD_INTERRUPTED });
    // It waited out a reconnect for the whole patience, with growing pauses, before giving up.
    expect(time.waits.slice(0, 6)).toEqual([250, 500, 1_000, 2_000, 4_000, 5_000]);
    expect(time.waits.reduce((sum, wait) => sum + wait, 0)).toBe(UPLOAD_PATIENCE_MS);
    for (const [final, status, message] of [
      [{ status: 415, json: { error: "upload_type_mismatch" }, errorCode: "upload_type_mismatch" }, 415, "This file isn't the kind of file its name says, so it wasn't attached."],
      [{ status: 413, json: { error: "upload_too_large" }, errorCode: "upload_too_large" }, 413, "This file is too large to attach. Files can be up to 50 MB."],
      [{ status: 404, json: "Not Found" }, 404, UPLOAD_EXPIRED],
      [{ status: 400, json: "Body was 3 bytes, expected 4." }, 400, "Body was 3 bytes, expected 4."],
    ] as const) {
      const answer = await uploadToComputer(computer({}, final).request, "/api/attachments/upload/tok", "", upload, source());
      expect(answer.status).toBe(status);
      expect(JSON.parse(text(answer))).toEqual({ message });
    }
  });

  test("stops when the tab cancels, and never asks for another path", async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    const host = computer();
    expect((await uploadToComputer(host.request, "/api/attachments/upload/tok", "", upload, source(cancelled.signal))).status).toBe(499);
    expect((await uploadToComputer(host.request, "/api/auth/pairing-token", "", upload, source())).status).toBe(404);
    expect(host.calls).toEqual([]);
  });
});

describe("the computer's name in a tab", () => {
  test("is the one Cupola's pages use, once the pairing knows it", () => {
    const descriptor = { environmentId: "e1", label: "ip-10-0-0-7" };
    expect(namedDescriptor(descriptor, "Studio Mac")).toEqual({ environmentId: "e1", label: "Studio Mac" });
    for (const unknown of [undefined, "", "  ", "this computer"]) expect(namedDescriptor(descriptor, unknown)).toEqual(descriptor);
  });
});
