import { describe, expect, test } from "bun:test";
import * as FS from "node:fs";
import * as Path from "node:path";

import { DeviceIdentity, toHex, verifySignature } from "@cupola/link";

import { APPROVAL_HEADER, respondPayload, respondTranscript, signRespond, type ApprovalSigner } from "./approval.ts";

/** The contract's vectors (docs/protocol/RPC.md "Approval signature"), shared with the host and the phone. */
const vectors = JSON.parse(
  FS.readFileSync(Path.resolve(import.meta.dirname, "../../../../../../tests/fixtures/t3-socket/approval.json"), "utf8"),
) as {
  readonly context: { readonly deviceId: string; readonly sessionBinding: string; readonly hostInstallationId: string };
  readonly vectors: ReadonlyArray<{
    readonly name: string;
    readonly frame: string;
    readonly steps?: { readonly canonicalBody: string; readonly transcriptHex: string };
    readonly expect: { readonly forward?: string };
  }>;
};
const session = {
  deviceId: vectors.context.deviceId,
  hostInstallationId: vectors.context.hostInstallationId,
  csrfToken: vectors.context.sessionBinding,
};

describe("the signature on an approval's answer", () => {
  const signedVectors = vectors.vectors.filter((vector) => vector.steps !== undefined && vector.expect.forward !== undefined);

  test("the transcript of every forwarded vector is the contract's, byte for byte", async () => {
    // A plain approval, and a question's answers whose keys and text need the canonical form.
    expect(signedVectors.length).toBe(2);
    for (const vector of signedVectors) {
      const frame = JSON.parse(vector.frame) as { headers: ReadonlyArray<readonly [string, string]> };
      const carried = JSON.parse(frame.headers[0]![1]) as { actionNonce: string; issuedAtMs: number };
      const payload = respondPayload(frame)!;
      const transcript = await respondTranscript(payload, session, carried.actionNonce, carried.issuedAtMs);
      expect(toHex(transcript), vector.name).toBe(vector.steps!.transcriptHex);
    }
  });

  test("T3's unsigned respond gains the header, signed by the device key; the rest of the frame is unchanged", async () => {
    const device = await DeviceIdentity.generate();
    const signer: ApprovalSigner = { ...session, sign: (bytes) => device.sign(bytes) };
    // What T3's web app sends: no header, and a stale one a page might carry is replaced.
    const unsigned = { ...JSON.parse(signedVectors[0]!.expect.forward!), headers: [["X-Cupola-Approval", "stale"]], traceId: "t" };
    const text = await signRespond(unsigned, signer, { now: () => 1762992000000, nonce: () => "nonce-respond-1" });
    const signed = JSON.parse(text!) as { headers: ReadonlyArray<readonly [string, string]> };
    expect({ ...signed, headers: [] }).toEqual({ ...unsigned, headers: [] });
    expect(signed.headers.map(([name]) => name)).toEqual([APPROVAL_HEADER]);
    const approval = JSON.parse(signed.headers[0]![1]) as Record<string, unknown>;
    expect(Object.keys(approval)).toEqual(["actionNonce", "issuedAtMs", "expectedState", "signature"]);
    expect(approval).toMatchObject({ actionNonce: "nonce-respond-1", issuedAtMs: 1762992000000, expectedState: "pending" });
    const transcript = Uint8Array.from(Buffer.from(signedVectors[0]!.steps!.transcriptHex, "hex"));
    expect(await verifySignature(device.publicKey, String(approval.signature), transcript)).toBe(true);
  });

  test("a fresh nonce of at least 16 bytes each time", async () => {
    const device = await DeviceIdentity.generate();
    const signer: ApprovalSigner = { ...session, sign: (bytes) => device.sign(bytes) };
    const frame = JSON.parse(signedVectors[0]!.expect.forward!);
    const nonces = new Set<string>();
    for (let index = 0; index < 3; index += 1) {
      const signed = JSON.parse((await signRespond(frame, signer))!) as { headers: ReadonlyArray<readonly [string, string]> };
      const { actionNonce } = JSON.parse(signed.headers[0]![1]) as { actionNonce: string };
      expect(actionNonce.length).toBeGreaterThanOrEqual(22);
      nonces.add(actionNonce);
    }
    expect(nonces.size).toBe(3);
  });

  test("any other frame is not signed", async () => {
    const signer: ApprovalSigner = { ...session, sign: async () => { throw new Error("must not sign"); } };
    const other = { _tag: "Request", id: "1", tag: "orchestration.dispatchCommand", payload: { type: "thread.turn.start", threadId: "t" }, headers: [] };
    expect(await signRespond(other, signer)).toBeUndefined();
    expect(await signRespond({ _tag: "Ack", requestId: "1" }, signer)).toBeUndefined();
    // A respond that names no request is the host's to refuse.
    expect(await signRespond({ ...other, payload: { type: "runtime-request.respond", threadId: "t" } }, signer)).toBeUndefined();
  });
});
