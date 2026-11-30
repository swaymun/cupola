// @effect-diagnostics nodeBuiltinImport:off -- AES-256-GCM and its nonce.
/**
 * What a notification says, and how it is sealed for the one phone it is for
 * (crates/wonder-store/src/push.rs `PushPreview`; crates/wonderd/src/push.rs `encrypt_preview`).
 * The push service relays the sealed bytes and never sees the text.
 */
import * as NodeCrypto from "node:crypto";

import { Serde } from "@cupola/module-rpc-core";
import type { Push } from "@cupola/store";
import * as Option from "effect/Option";

import { decodeBase64Url } from "./config.ts";

/** crates/wonder-store/src/push.rs PushApproval */
export interface PushApproval {
  readonly supportsDenyMessage: boolean;
  readonly questionId: Option.Option<string>;
  readonly questionOptions: Option.Option<ReadonlyArray<Push.PushQuestionOption>>;
  readonly approvalId: string;
  readonly actionNonce: string;
}

/** crates/wonder-store/src/push.rs PushReadThrough */
export interface PushReadThrough {
  readonly hostEpoch: string;
  readonly sequence: number;
}

/** crates/wonder-store/src/push.rs PushPreview */
export interface PushPreview {
  readonly title: string;
  readonly body: string;
  readonly conversationId: string;
  readonly approval: Option.Option<PushApproval>;
  readonly question: Option.Option<PushApproval>;
  /** The history position a finished reply sits at. */
  readonly readThrough: Option.Option<PushReadThrough>;
  /** Set only on a notification an agent sent on purpose: what a tap opens. */
  readonly open: Option.Option<Push.PushOpen>;
}

const approvalWire = (approval: PushApproval): Serde.Writable => ({
  supportsDenyMessage: approval.supportsDenyMessage,
  ...(Option.isSome(approval.questionId) ? { questionId: approval.questionId.value } : {}),
  ...(Option.isSome(approval.questionOptions)
    ? {
        questionOptions: approval.questionOptions.value.map((option) => ({
          label: option.label,
          ...(Option.isSome(option.description) ? { description: option.description.value } : {}),
        })),
      }
    : {}),
  approvalId: approval.approvalId,
  actionNonce: approval.actionNonce,
});

/**
 * `serde_json::to_value(preview)` with `hostInstallationId` added: an absent option is left out,
 * and the text is written with every object's keys sorted (a `Value`).
 */
export const previewPlaintext = (preview: PushPreview, host: string): string =>
  Serde.toStringSorted({
    title: preview.title,
    body: preview.body,
    conversationId: preview.conversationId,
    ...(Option.isSome(preview.approval) ? { approval: approvalWire(preview.approval.value) } : {}),
    ...(Option.isSome(preview.question) ? { question: approvalWire(preview.question.value) } : {}),
    ...(Option.isSome(preview.readThrough)
      ? {
          readThrough: {
            hostEpoch: preview.readThrough.value.hostEpoch,
            sequence: preview.readThrough.value.sequence,
          },
        }
      : {}),
    ...(Option.isSome(preview.open)
      ? {
          open:
            preview.open.value.kind === "file"
              ? {
                  kind: "file",
                  fileId: preview.open.value.fileId,
                  conversationId: preview.open.value.conversationId,
                }
              : { kind: "thread" },
        }
      : {}),
    hostInstallationId: host,
  });

/** The largest preview, in bytes of JSON, a notification can carry. */
export const MAX_PREVIEW_BYTES = 2400;

/**
 * crates/wonderd/src/push.rs encrypt_preview. AES-256-GCM under the phone's preview key with a
 * fresh 12-byte nonce; the registration, route and event are bound as associated data. The
 * result is `nonce || ciphertext || tag`, URL-safe base64 without padding. None when the key is
 * not 32 bytes or the preview is too long: the notification then goes without one.
 */
export function encryptPreview(
  key: string,
  registration: string,
  route: string,
  event: string,
  preview: PushPreview,
  host: string,
): Option.Option<string> {
  const raw = decodeBase64Url(key);
  if (Option.isNone(raw) || raw.value.length !== 32) return Option.none();
  const nonce = NodeCrypto.randomBytes(12);
  const plaintext = Buffer.from(previewPlaintext(preview, host), "utf8");
  if (plaintext.length > MAX_PREVIEW_BYTES) return Option.none();
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", raw.value, nonce);
  cipher.setAAD(Buffer.from(`wonder-push-v1\n${registration}\n${route}\n${event}`, "utf8"));
  const sealed = Buffer.concat([nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return Option.some(sealed.toString("base64url"));
}
