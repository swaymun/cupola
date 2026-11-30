import type { CallLogEntry } from "../seam/protocol.ts";

const startedAt = Date.now();
const entries = new Map<string, { -readonly [K in keyof CallLogEntry]: CallLogEntry[K] }>();

/** Counts every call a tab makes, by name, with whether the link answered or refused it. */
export function recordCall(
  kind: CallLogEntry["kind"],
  name: string,
  outcome: CallLogEntry["outcome"],
): void {
  const key = `${kind}:${name}`;
  const entry = entries.get(key);
  if (entry === undefined) {
    entries.set(key, { kind, name, count: 1, outcome, firstAtMs: Date.now() - startedAt });
    if (outcome === "refused") {
      console.warn(`Cupola link: ${kind} ${name} is not available; refused.`);
    }
    return;
  }
  entry.count += 1;
}

export function callLog(): ReadonlyArray<CallLogEntry> {
  return [...entries.values()].sort((left, right) => left.firstAtMs - right.firstAtMs);
}
