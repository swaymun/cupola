/**
 * Why the host refused a device's sign-in, in words for the host log.
 *
 * Ported from crates/wonderd/src/lib.rs: pairing_refusal_reason, id_prefix, log_device_auth_refusal.
 */

/**
 * crates/wonderd/src/lib.rs pairing_refusal_reason, by the `PairingError` variant's name.
 * `undefined` for a pairing still waiting on confirmation: the phone polls through that state.
 */
export function pairingRefusalReason(error: string): string | undefined {
  switch (error) {
    case "NotFound":
      return "unknown device (never paired with this computer, or forgotten)";
    case "BindingMismatch":
      return "device was revoked";
    case "SessionExpired":
      return "pairing expired; pair the device again";
    case "ChallengeNotFound":
      return "sign-in challenge unknown (host restarted or challenge pruned)";
    case "ChallengeExpired":
      return "sign-in challenge expired";
    case "ChallengeReplayed":
      return "sign-in challenge already used";
    case "InvalidSignature":
      return "signature did not match the paired device key";
    case "ConfirmationRequired":
      return undefined;
    default:
      return "request was malformed";
  }
}

/**
 * crates/wonderd/src/lib.rs id_prefix. First characters of a device or challenge id for the host
 * log: never the whole value, and only id-safe characters (the caller may be unauthenticated).
 */
export function idPrefix(id: string): string {
  const prefix = [...id]
    .slice(0, 8)
    .filter((char) => /^[A-Za-z0-9\-_]$/.test(char))
    .join("");
  return prefix === "" ? "(none)" : `${prefix}…`;
}

const LINES_PER_MINUTE = 30;
const window = { minute: 0, count: 0 };

/**
 * crates/wonderd/src/lib.rs log_device_auth_refusal. One refused device sign-in or action on
 * stderr; callers can be unauthenticated, so lines are capped per minute.
 */
export function logDeviceAuthRefusal(
  context: string,
  subject: string,
  reason: string,
  nowMs: number,
  write: (line: string) => void = (line) => void process.stderr.write(`${line}\n`),
): void {
  const minute = Math.floor(nowMs / 60_000);
  if (window.minute !== minute) {
    window.minute = minute;
    window.count = 0;
  }
  window.count = Math.min(window.count + 1, 0xffff_ffff);
  if (window.count <= LINES_PER_MINUTE) {
    write(`Cupola refused ${context} for ${subject}: ${reason}`);
  } else if (window.count === LINES_PER_MINUTE + 1) {
    write("Cupola refused more device sign-ins this minute; further lines are skipped until the next minute");
  }
}
