/**
 * The worker's one connection to a paired Cupola host: pairing over the host's public pairing
 * routes, then the sealed socket (docs/protocol/RPC.md, "Sealed transport" and "Browser extension
 * clients"), signed in as this browser's paired device.
 *
 * Every step here was run against a real host on loopback before it was written. The cryptography
 * is `@cupola/link`; this file is the networking around it.
 */
import {
  ChallengeError,
  PairingLinkError,
  SealedError,
  SealedInitiator,
  pairingClaimBody,
  parsePairingLink,
  signChallenge,
  keyFingerprint,
  validateChallenge,
  verificationCode,
  type Challenge,
  type DeviceIdentity,
  type PairingLink,
  type SealedChannel,
} from "@cupola/link";

import type { ApprovalSigner } from "./approval.ts";

// ---------------------------------------------------------------------------------------------
// What is saved, and what a person is told

/** Everything needed to connect again after the worker or the browser restarts. */
export interface SavedPairing {
  /** Where the computer answers: `http://127.0.0.1:<port>`. Also the route string it signs. */
  readonly address: string;
  /** The host key pin from the pairing link. */
  readonly pin: string;
  readonly deviceId: string;
  readonly hostInstallationId: string;
  /** What the computer calls itself; "this computer" until the first connection reads it. */
  readonly computer: string;
  readonly sessionToken: string;
  readonly csrfToken: string;
}

/**
 * Why the connection stopped retrying. `hostProof`: the computer answering at the saved address holds
 * another key than the one this browser paired with (the sealed handshake's pin check), so a
 * different Cupola runs there; pairing again is the way on.
 */
export type StopReason = "hostProof" | "notAllowed" | "signedOut";

export type LinkState =
  | { readonly phase: "connecting" }
  | { readonly phase: "connected" }
  | { readonly phase: "reconnecting"; readonly sentence: string }
  /**
   * The saved address is quiet and a Cupola with another host key answers where this browser also
   * looks (the default port). Nothing is sent to it; this keeps looking for the paired computer.
   */
  | { readonly phase: "differentComputer"; readonly sentence: string }
  | { readonly phase: "stopped"; readonly stop: StopReason; readonly sentence: string };

/**
 * Nothing answers at the saved address (or anywhere this browser looks). Pages pair it with one
 * action, Start Cupola (src/app/reconnect.tsx); the connection keeps retrying and clears it by itself.
 */
export const NOT_RUNNING = "Cupola isn't running on this computer.";

/**
 * A Cupola with another host key answers: at the saved address (the `hostProof` stop) or where this
 * browser also looks (the `differentComputer` phase). Pages pair it with one action, Pair again.
 */
export const DIFFERENT_COMPUTER = "A different Cupola is running here.";

/** What a page tells a person about a computer that is not connected. */
export function linkReason(state: LinkState): string {
  return state.phase === "connected" || state.phase === "connecting" ? NOT_RUNNING : state.sentence;
}

/** One sentence per stop; pages pair each with one action, Pair again (src/app/reconnect.tsx). */
export const STOP_SENTENCES: Readonly<Record<StopReason, string>> = {
  hostProof: DIFFERENT_COMPUTER,
  notAllowed:
    "The computer did not accept this copy of Cupola for Chrome. Add this extension's ID to extensionIds in Cupola's config.json on the computer, restart Cupola, then pair again.",
  signedOut: "This computer no longer accepts this browser: it was disconnected there, or its pairing ended.",
};

/** A pairing that cannot go on. `message` is a sentence a person can act on. */
export class PairingFailed extends Error {
  override name = "PairingFailed";
}

/** The computer has no way to connect without a link (it predates `POST /api/v1/pairing/local`). */
export const LINK_ONLY_CAUSE = "linkOnly";
const LINK_ONLY =
  "Cupola on this computer needs a pairing link: run cupola pair there and paste the link it shows. Updating Cupola there makes this one step.";

export const DEFAULT_PORT = 3777;

/** `http://127.0.0.1:<port>`: this computer. The only route this build dials. */
export function loopbackAddress(port: number = DEFAULT_PORT): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new PairingFailed("A port is a number from 1 to 65535.");
  }
  return `http://127.0.0.1:${port}`;
}

const HANDSHAKE_MS = 10_000;
const JSON_HEADERS = { "content-type": "application/json" } as const;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------
// Pairing

export interface PendingPairing {
  readonly address: string;
  /** The pasted link; none when the computer's owner allows this browser with a click (`local`). */
  readonly link?: PairingLink;
  /** Connected without a link: the owner answers Cupola's "Allow" alert on the computer. */
  readonly local?: boolean;
  readonly pin: string;
  readonly deviceId: string;
  readonly challenge: Challenge;
  /** The 12 characters the person reads to the computer. */
  readonly verification: string;
}

const notAnswering = (address: string) =>
  new PairingFailed(
    `Cupola isn't running at ${address.replace("http://", "")} on this computer. Start Cupola, then try again.`,
  );

/**
 * Whether the computer at `address` refuses this extension's origin. A worker's GET carries no
 * `Origin` (measured: the host answered the proof route 403 from here), so this asks with a POST,
 * which does; the route refuses an unknown device without changing anything.
 */
async function originRefused(address: string): Promise<boolean> {
  try {
    const response = await fetch(`${address}/api/v1/pairing/session/refresh-challenge`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ deviceId: "00000000-0000-0000-0000-000000000000" }),
    });
    return response.status === 403 && (await response.text()).includes("origin rejected");
  } catch {
    return false;
  }
}

export type HostProofAnswer = "proved" | "other" | "silent" | "refused";

/**
 * Checks that the computer at `address` holds the key pinned as `pin`, with the sealed socket's
 * own handshake (a WebSocket always carries the extension's origin). Nothing secret is sent.
 */
async function proveHost(address: string, pin: string): Promise<HostProofAnswer> {
  const socket = new WebSocket(`${address.replace(/^http/, "ws")}/api/v1/rpc/sealed`);
  const guard = setTimeout(() => socket.close(), HANDSHAKE_MS);
  let created: SealedInitiator | undefined;
  try {
    const welcome = await new Promise<string | null>((resolve) => {
      socket.onmessage = (event) => resolve(typeof event.data === "string" ? event.data : null);
      socket.onclose = () => resolve(null);
      socket.onerror = () => resolve(null);
      socket.onopen = () => {
        void SealedInitiator.create().then((initiator) => {
          created = initiator;
          socket.send(initiator.hello());
        });
      };
    });
    if (welcome === null || created === undefined) return (await originRefused(address)) ? "refused" : "silent";
    try {
      await created.finish(welcome, { pin, origin: address });
      return "proved";
    } catch (error) {
      if (error instanceof SealedError) return "other";
      throw error;
    }
  } finally {
    clearTimeout(guard);
    socket.onclose = null;
    socket.close();
  }
}

/**
 * Where else the paired computer may answer when its saved address is quiet: where Cupola on this
 * computer says it listens (`told`, native.ts: a `--listen` that moved), then the default port
 * (Cupola started without its old `--port`, or a Cupola too old to say).
 */
export function otherAddresses(saved: SavedPairing, told: ReadonlyArray<string> = []): ReadonlyArray<string> {
  const others: Array<string> = [];
  for (const address of [...told, loopbackAddress(DEFAULT_PORT)]) {
    if (address !== saved.address && !others.includes(address)) others.push(address);
  }
  return others;
}

export type Elsewhere =
  | { readonly found: "moved"; readonly saved: SavedPairing }
  | { readonly found: "differentComputer"; readonly address: string }
  | { readonly found: "nothing" };

/**
 * Looks for the paired computer at `otherAddresses`. Only a host that proves the key this browser
 * pinned at pairing, for the address it is dialed at, is the same computer: then the pairing moves
 * there. A host with another key is reported and never used. Nothing secret is sent to either.
 */
export async function lookElsewhere(
  saved: SavedPairing,
  prove: (address: string, pin: string) => Promise<HostProofAnswer> = proveHost,
  told: ReadonlyArray<string> = [],
): Promise<Elsewhere> {
  let different: string | undefined;
  for (const address of otherAddresses(saved, told)) {
    const answer = await prove(address, saved.pin);
    if (answer === "proved") return { found: "moved", saved: { ...saved, address } };
    if (answer === "other") different ??= address;
  }
  return different === undefined ? { found: "nothing" } : { found: "differentComputer", address: different };
}
/**
 * Claims a pairing offer for this browser's device key: checks that the computer answering on
 * loopback holds the key the link names, claims the offer, and returns the verification text.
 */
export async function beginPairing(
  text: string,
  address: string,
  device: DeviceIdentity,
  about: { readonly label: string; readonly model: string },
): Promise<PendingPairing> {
  let link: PairingLink;
  try {
    link = parsePairingLink(text);
  } catch (error) {
    if (!(error instanceof PairingLinkError)) throw error;
    throw new PairingFailed(
      text.trim() === ""
        ? "Paste the link that cupola pair shows on your computer."
        : "This is not a complete pairing link. Copy the whole link from cupola pair, including everything after #.",
    );
  }
  if (link.hostKey === null) {
    throw new PairingFailed(
      "This link does not name the computer's key. Update Cupola on your computer, then run cupola pair again.",
    );
  }
  // Before the link's secret goes anywhere: the computer answering here must hold the key the
  // link names.
  const proved = await proveHost(address, link.hostKey);
  if (proved === "refused") throw new PairingFailed(STOP_SENTENCES.notAllowed);
  if (proved === "silent") throw notAnswering(address);
  if (proved === "other") {
    throw new PairingFailed(
      "This link is from a different computer than the one running Cupola here. Run cupola pair on this computer and paste its link.",
    );
  }
  let claim: Response;
  try {
    claim = await fetch(`${address}/api/v1/pairing/claim`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify(pairingClaimBody(link, device, about)),
    });
  } catch {
    throw notAnswering(address);
  }
  if (!claim.ok) {
    throw new PairingFailed(
      claim.status === 429
        ? "Too many pairing attempts. Wait a minute, then run cupola pair again."
        : "This link was already used or has expired. Run cupola pair again and paste the new link.",
    );
  }
  const answer = (await claim.json()) as { readonly deviceId: string; readonly challenge: Challenge };
  try {
    validateChallenge(answer.challenge, {
      origin: link.origin,
      hostInstallationId: link.hostInstallationId,
      deviceId: answer.deviceId,
      offerId: link.offerId,
    });
  } catch (error) {
    if (!(error instanceof ChallengeError)) throw error;
    throw new PairingFailed(error.message);
  }
  return {
    address,
    link,
    pin: link.hostKey,
    deviceId: answer.deviceId,
    challenge: answer.challenge,
    verification: await verificationCode(answer.challenge),
  };
}

/**
 * Waiting for the owner to run `cupola allow <code>` on this computer (`POST /api/v1/pairing/local`
 * without Cupola.app's alert). Nothing is claimed yet: the computer claims this browser's key when
 * the command runs, and `awaitAllow` then gets the claim.
 */
export interface CommandPairing {
  readonly address: string;
  readonly pin: string;
  /** What the page shows to copy: `cupola allow 123 456`. */
  readonly command: string;
  /** This browser's key fingerprint, computed here; the computer printed the same when it allowed it. */
  readonly fingerprint: string;
  readonly expiresAtMs: number;
}

export type Waiting = PendingPairing | CommandPairing;

export const isCommandPairing = (waiting: Waiting): waiting is CommandPairing => "command" in waiting;

/** Why a `cupola allow` request ended, as the computer says (localCode.ts `EndReason`). */
const ENDED: Readonly<Record<string, string>> = {
  expired: "The code expired before the command ran. Try again for a new code.",
  tooManyTries: "The command ran with a wrong code too many times, so this request was closed. Try again for a new code.",
  replaced: "Another Cupola page asked for a newer code, so this one stopped working. Try again for a new code, or use the other page.",
};
const ENDED_OTHERWISE = "This request ended on your computer. Try again for a new code.";

/** Base 10 or bigint-as-number JSON: the host writes its u64 times as plain numbers. */
const millis = (value: unknown): number => (typeof value === "number" ? value : Number(value));

/** A claim the computer made for this browser, checked against what this browser dialed. */
async function localClaim(
  address: string,
  pin: string,
  claim: { readonly deviceId: string; readonly challenge: Challenge },
): Promise<PendingPairing> {
  try {
    validateChallenge(claim.challenge, { origin: address, deviceId: claim.deviceId });
  } catch (error) {
    if (!(error instanceof ChallengeError)) throw error;
    throw new PairingFailed(error.message);
  }
  return {
    address,
    local: true,
    pin,
    deviceId: claim.deviceId,
    challenge: claim.challenge,
    verification: await verificationCode(claim.challenge),
  };
}

/**
 * Connects without a link (`POST /api/v1/pairing/local`). The computer chooses how its owner
 * allows this browser:
 * - Cupola.app's "Allow" alert: the answer is a claim, and `finishPairing` waits for the owner's
 *   answer as after a pasted link.
 * - Everywhere else, one command: the answer is a short code and `cupola allow <code>`, which the
 *   page shows; `awaitAllow` waits for the owner to run it.
 * Either answer names the computer's key; the sealed handshake checks the computer holds it before
 * anything else is sent.
 */
export async function beginLocalPairing(
  address: string,
  device: DeviceIdentity,
  about: { readonly label: string; readonly model: string },
): Promise<Waiting> {
  let answer: Response;
  try {
    answer = await fetch(`${address}/api/v1/pairing/local`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ publicKey: device.publicJwk, label: about.label, model: about.model }),
    });
  } catch {
    throw notAnswering(address);
  }
  if (answer.status === 404) throw new PairingFailed(LINK_ONLY, { cause: LINK_ONLY_CAUSE });
  if (answer.status === 409) {
    throw new PairingFailed("Another browser is waiting for an answer on this computer. Answer it there, then try again.");
  }
  if (answer.status === 403) throw new PairingFailed(STOP_SENTENCES.notAllowed);
  if (!answer.ok) throw new PairingFailed("Cupola on this computer did not start pairing. Try again in a moment.");
  const body = (await answer.json()) as {
    readonly approval?: "alert" | "command";
    readonly state?: "waiting" | "allowed";
    readonly claim?: { readonly deviceId: string; readonly challenge: Challenge };
    readonly hostKey: string;
    readonly command?: string;
    readonly fingerprint?: string;
    readonly expiresAtMs?: number;
  };
  const proved = await proveHost(address, body.hostKey);
  if (proved === "refused") throw new PairingFailed(STOP_SENTENCES.notAllowed);
  if (proved !== "proved") throw notAnswering(address);
  if (body.approval === "command") {
    const fingerprint = await keyFingerprint(device.publicJwk);
    if (body.fingerprint !== fingerprint) {
      throw new PairingFailed("Cupola on this computer answered for a different browser key. Try again.");
    }
    // This page was reloaded after the owner allowed it: the claim is already here.
    if (body.state === "allowed" && body.claim !== undefined) return localClaim(address, body.hostKey, body.claim);
    if (typeof body.command !== "string" || !/^cupola allow [0-9]{3} [0-9]{3}$/.test(body.command)) {
      throw new PairingFailed("Cupola on this computer did not start pairing. Try again in a moment.");
    }
    return { address, pin: body.hostKey, command: body.command, fingerprint, expiresAtMs: millis(body.expiresAtMs) };
  }
  if (body.claim === undefined) throw new PairingFailed("Cupola on this computer did not start pairing. Try again in a moment.");
  return localClaim(address, body.hostKey, body.claim);
}

/**
 * Asks whether the owner has run `cupola allow` for this browser. `null` means not yet; once it
 * has, the claim the computer made, to sign in with as after any pairing.
 */
export async function awaitAllow(waiting: CommandPairing, device: DeviceIdentity): Promise<PendingPairing | null> {
  let answer: Response;
  try {
    answer = await fetch(`${waiting.address}/api/v1/pairing/local`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ check: true, publicKey: device.publicJwk }),
    });
  } catch {
    // The computer stopped answering for a moment; the next poll asks again.
    return null;
  }
  if (answer.status === 202) {
    if (Date.now() >= waiting.expiresAtMs) throw new PairingFailed(ENDED["expired"]!);
    return null;
  }
  if (answer.status === 410) {
    const ended = (await answer.json().catch(() => ({}))) as { readonly reason?: string };
    throw new PairingFailed(ENDED[ended.reason ?? ""] ?? ENDED_OTHERWISE);
  }
  if (!answer.ok) throw new PairingFailed(ENDED_OTHERWISE);
  const body = (await answer.json()) as { readonly claim: { readonly deviceId: string; readonly challenge: Challenge } };
  return localClaim(waiting.address, waiting.pin, body.claim);
}

/** Asks whether the computer's owner has confirmed. `null` means not yet. */
export async function finishPairing(
  pending: PendingPairing,
  device: DeviceIdentity,
): Promise<SavedPairing | null> {
  if (Date.now() >= Number(pending.challenge.expiresAtMs)) {
    throw new PairingFailed(
      pending.local === true
        ? "Cupola on your computer did not get an answer in time. Try again."
        : "This pairing request expired. Run cupola pair again and paste the new link.",
    );
  }
  let response: Response;
  try {
    response = await fetch(`${pending.address}/api/v1/pairing/session`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify(await signChallenge(pending.challenge, device)),
    });
  } catch {
    // The computer stopped answering for a moment; the next poll asks again.
    return null;
  }
  if (response.status === 409) return null;
  if (!response.ok) {
    throw new PairingFailed(
      pending.local === true
        ? "Cupola on your computer did not allow this browser, or the request expired. Try again to ask once more."
        : "The computer did not connect this browser: the request was refused there or it expired. Run cupola pair again and paste the new link.",
    );
  }
  const session = (await response.json()) as {
    readonly sessionToken: string;
    readonly csrfToken: string;
    readonly deviceId: string;
    readonly hostInstallationId: string;
  };
  return {
    address: pending.address,
    pin: pending.pin,
    deviceId: session.deviceId,
    hostInstallationId: session.hostInstallationId,
    computer: "this computer",
    sessionToken: session.sessionToken,
    csrfToken: session.csrfToken,
  };
}

// ---------------------------------------------------------------------------------------------
// The sealed connection

export interface HostResponse {
  readonly status: number;
  readonly errorCode?: string;
  readonly json: unknown;
  /** The body as bytes, only when the request asked for them (`{ bytes: true }`): a file. */
  readonly bytes?: Uint8Array;
  /** The route's content type, when the host names it. */
  readonly contentType?: string;
  /** The hex SHA-256 of the body's bytes, when the host names it (a T3 asset). */
  readonly sha256?: string;
  /** Bytes of a staged upload the host holds, on upload calls. */
  readonly staged?: number;
}

export interface RequestOptions {
  /** Keep the body as bytes (a download) instead of decoding it as text. */
  readonly bytes?: boolean;
  /** How long to wait for the answer, for a call the computer takes longer over (a voice model's download). */
  readonly waitMs?: number;
  /**
   * One chunk of a staged upload (docs/protocol/RPC.md, "HTTP through `http.request`", Uploads):
   * the chunk in base64 is the call's body, in place of a JSON one.
   */
  readonly upload?: {
    readonly offset: number;
    readonly totalBytes: number;
    readonly sha256: string;
    readonly contentType: string;
    readonly chunkBase64: string;
  };
}

/**
 * The computer answered the call with an error (JSON-RPC `error`): it is there and refused, which
 * is not a dropped connection. `code` is the host's (rpc-core `codes`: `-32602` the call's params,
 * `-32092` too many calls at once).
 */
export class HostRefused extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

class Stop extends Error {
  readonly stop: StopReason;
  constructor(stop: StopReason) {
    super(STOP_SENTENCES[stop]);
    this.stop = stop;
  }
}
/** The host did not accept the saved session; the device signs a new one on the next socket. */
class SessionEnded extends Error {}

interface RpcMessage {
  readonly id?: number | string | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
  // Handshake answers of a renewal.
  readonly challenge?: Challenge;
  readonly renewed?: { readonly sessionToken: string; readonly csrfToken: string };
}

/** Frames of one socket, in arrival order, for one reader. `null` is the socket's end. */
class Inbox {
  readonly #frames: Array<string | ArrayBuffer | null> = [];
  #wake: (() => void) | undefined;
  push(frame: string | ArrayBuffer | null) {
    this.#frames.push(frame);
    this.#wake?.();
  }
  async next(): Promise<string | ArrayBuffer | null> {
    while (this.#frames.length === 0) {
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
      });
      this.#wake = undefined;
    }
    const frame = this.#frames.shift()!;
    if (frame === null) this.#frames.push(null);
    return frame;
  }
}

function decodeBase64(text: string): Uint8Array {
  const native = (Uint8Array as unknown as { fromBase64?: (text: string) => Uint8Array }).fromBase64;
  if (native !== undefined) return native(text);
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

const CALL_MS = 30_000;
const WAIT_CONNECTED_MS = 12_000;
const BACKOFF_MS = [500, 1_000, 2_000, 3_000] as const;
/**
 * While the saved address is quiet, how long until the next look at `otherAddresses`: one loopback
 * dial each, doubling to at most 5 s, so a computer that moved is found within seconds.
 */
const ELSEWHERE_MS = [1_000, 2_000, 4_000, 5_000] as const;
/**
 * How often a look also asks Cupola on this computer where it listens (native.ts): at the first look
 * after the saved address went quiet, then at most this often, since each ask starts a program.
 */
const ASK_COMPUTER_MS = 30_000;
/** How long a name the computer told stays good, and how long a page waits for a new answer. */
const NAME_FRESH_MS = 10_000;
const NAME_WAIT_MS = 3_000;
/**
 * Liveness. After a sleep, a network change or a host that froze, a socket can look open while
 * nothing reaches the other end, and Chrome would only notice minutes later. So while connected the
 * worker checks every LIVENESS_MS: when nothing arrived for that long, or the check itself ran late
 * (the computer slept), it asks the host `host.status`; no answer within PING_WAIT_MS closes the
 * socket, and the connection reconnects as after any close. Any answer, a refusal included, is life.
 * Since T3 Code v0.1.12 its server sends a `Pong` on every open T3 socket every 20 s, so while the
 * worker's own T3 socket is open a healthy computer is heard from in time and is rarely asked.
 */
const LIVENESS_MS = 20_000;
const PING_WAIT_MS = 10_000;
/** A check that runs this much later than planned means the computer slept in between. */
const LATE_MS = 10_000;
/** The host allows 32 calls in flight on a connection; the rest wait here. */
const MAX_IN_FLIGHT = 16;

export interface ConnectionHooks {
  readonly onState: (state: LinkState) => void;
  /** The session was renewed, or the computer's name was learned: save it. */
  readonly onSaved: (saved: SavedPairing) => void;
  /**
   * Whether a quiet saved address sends the connection looking at `otherAddresses` (this computer's
   * default port). Only this computer: another computer is never on this one's default port, and
   * the Cupola there would read as "a different Cupola" instead of the computer being away.
   */
  readonly looksElsewhere?: boolean;
  /**
   * Where Cupola on this computer says it listens (native.ts `askComputer`); none in tests without
   * it, and none for another computer (native messaging only reaches this one).
   */
  readonly askComputer?: () => Promise<{ readonly addresses: ReadonlyArray<string> }>;
}

/**
 * One paired computer, as the shell and thread handlers use it (`HostClient`): `request` is the
 * sealed channel's `http.request`, `events` the host's event batches from now on.
 *
 * Reconnects by itself. After every reconnect each `events()` reader gets one `resync` event (a
 * new host epoch after a restart, or events missed while away), which the handlers answer by
 * reading their state again.
 */
export class HostConnection {
  state: LinkState = { phase: "connecting" };
  /** Sealed sockets that reached "connected", for diagnostics and tests. */
  connects = 0;
  /** Liveness checks the computer answered, for diagnostics and tests. */
  pingsAnswered = 0;
  /** Frames that arrived on the sealed sockets: each one is life, so none is followed by a liveness check. */
  framesHeard = 0;
  #saved: SavedPairing;
  readonly #device: DeviceIdentity;
  readonly #hooks: ConnectionHooks;
  #closed = false;
  #socket: WebSocket | undefined;
  #send: ((message: object) => void) | undefined;
  #nextId = 10;
  readonly #pending = new Map<number, { resolve: (m: RpcMessage) => void; reject: (e: Error) => void }>();
  readonly #readers = new Set<(frame: unknown | null) => void>();
  /** `t3.*` notifications (`t3.frame`, `t3.closed`), for host/t3Socket.ts. */
  readonly #relayListeners = new Set<(method: string, params: Record<string, unknown>) => void>();
  readonly #waiters = new Set<() => void>();
  #inFlight = 0;
  readonly #queue: Array<() => void> = [];
  #epoch = "";
  /** When the computer last told its name, and the question in flight (`currentName`). */
  #nameReadAtMs = 0;
  #nameRead: Promise<void> | undefined;

  constructor(saved: SavedPairing, device: DeviceIdentity, hooks: ConnectionHooks) {
    this.#saved = saved;
    this.#device = device;
    this.#hooks = hooks;
  }

  get computer(): { readonly id: string; readonly name: string } {
    return { id: this.#saved.hostInstallationId, name: this.#saved.computer };
  }
  get deviceId(): string {
    return this.#saved.deviceId;
  }
  /** Where the computer is dialed now: `http://127.0.0.1:<port>` (it follows a move to `otherAddresses`). */
  get address(): string {
    return this.#saved.address;
  }

  start(): void {
    void this.#run();
  }

  /** Ends the connection for good (forget this computer). */
  close(): void {
    this.#closed = true;
    this.#socket?.close();
    for (const reader of [...this.#readers]) reader(null);
    this.#notify();
  }

  // ----- HostClient

  async request(method: string, path: string, body?: unknown, options?: RequestOptions): Promise<HostResponse> {
    await this.#connected();
    await this.#slot();
    try {
      const answer = await this.#call("http.request", {
        method,
        path,
        ...(options?.upload === undefined
          ? body === undefined
            ? {}
            : { body: JSON.stringify(body) }
          : {
              body: options.upload.chunkBase64,
              upload: {
                offset: options.upload.offset,
                totalBytes: options.upload.totalBytes,
                sha256: options.upload.sha256,
                contentType: options.upload.contentType,
              },
            }),
      }, options?.waitMs);
      const result = answer.result ?? {};
      const contentType = {
        ...(typeof result.contentType === "string" ? { contentType: result.contentType } : {}),
        ...(typeof result.staged === "number" ? { staged: result.staged } : {}),
      };
      const status = Number(result.status);
      if (options?.bytes === true && status >= 200 && status < 300) {
        const bytes = typeof result.body === "string" ? decodeBase64(result.body) : new Uint8Array();
        return { status, json: null, bytes, ...contentType, ...(typeof result.sha256 === "string" ? { sha256: result.sha256 } : {}) };
      }
      const raw =
        typeof result.body === "string" && result.body !== ""
          ? new TextDecoder().decode(decodeBase64(result.body))
          : "";
      let json: unknown = raw === "" ? null : raw;
      try {
        if (raw !== "") json = JSON.parse(raw);
      } catch {
        // A refusal's body is the host's sentence as plain text.
      }
      const code = result.errorCode ?? (json as { readonly error?: unknown } | null)?.error;
      return {
        status,
        json,
        ...(typeof code === "string" ? { errorCode: code } : {}),
        ...contentType,
      };
    } finally {
      this.#inFlight -= 1;
      this.#queue.shift()?.();
    }
  }

  /** One sealed call's result (`t3.open`, `t3.send`, `t3.close`). Throws its error. */
  async call(method: string, params: object): Promise<Record<string, unknown>> {
    await this.#connected();
    return (await this.#call(method, params)).result ?? {};
  }

  /** What signs an approval's answer for the T3 socket (host/approval.ts): the device key and this session. */
  approvalSigner(): ApprovalSigner {
    const { deviceId, hostInstallationId, csrfToken } = this.#saved;
    return { deviceId, hostInstallationId, csrfToken, sign: (transcript) => this.#device.sign(transcript) };
  }

  /** Listens to `t3.*` notifications (`t3.frame`, `t3.closed`); returns the unsubscribe. */
  onNotification(listener: (method: string, params: Record<string, unknown>) => void): () => void {
    this.#relayListeners.add(listener);
    return () => this.#relayListeners.delete(listener);
  }

  events(): AsyncIterable<unknown> {
    const readers = this.#readers;
    const closed = () => this.#closed || this.state.phase === "stopped";
    return {
      [Symbol.asyncIterator]() {
        const queue: Array<unknown> = [];
        let wake: (() => void) | undefined;
        let done = closed();
        const reader = (frame: unknown | null) => {
          if (frame === null) done = true;
          else queue.push(frame);
          wake?.();
        };
        readers.add(reader);
        return {
          async next(): Promise<IteratorResult<unknown>> {
            for (;;) {
              if (queue.length > 0) return { done: false, value: queue.shift() };
              if (done) {
                readers.delete(reader);
                return { done: true, value: undefined };
              }
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
              wake = undefined;
            }
          },
          async return(): Promise<IteratorResult<unknown>> {
            readers.delete(reader);
            done = true;
            wake?.();
            return { done: true, value: undefined };
          },
        };
      },
    };
  }

  // ----- internals

  #setState(state: LinkState) {
    if (JSON.stringify(state) === JSON.stringify(this.state)) return;
    this.state = state;
    this.#notify();
    this.#hooks.onState(state);
  }

  #notify() {
    for (const wake of [...this.#waiters]) wake();
  }

  /**
   * Resolves once connected; rejects when stopped, closed, or not connected in time.
   *
   * - "connecting" (the worker just woke, or a dial failed and the computer is still being looked
   *   for, `lookElsewhere`): the call waits for the connection, up to `WAIT_CONNECTED_MS`. A
   *   computer that answers late, or at another address, gets the call, and no page keeps an
   *   outage it was never shown (W18-CHROME-STALE-OUTAGE).
   * - "reconnecting": pages already show the outage (src/app/reconnect.tsx), so a call is told at
   *   once instead of after the wait; pages ask again once connected.
   */
  async #connected(): Promise<void> {
    const deadline = Date.now() + WAIT_CONNECTED_MS;
    for (;;) {
      if (this.#closed) throw new Error("This computer was forgotten.");
      // Between a socket's end and the next phase, "connected" has no socket to send on: wait too.
      if (this.state.phase === "connected" && this.#send !== undefined) return;
      if (this.state.phase === "stopped" || this.state.phase === "differentComputer") throw new Error(this.state.sentence);
      if (this.state.phase === "reconnecting") throw new Error(NOT_RUNNING);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(NOT_RUNNING);
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.#waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, left);
        this.#waiters.add(wake);
      });
    }
  }

  async #slot(): Promise<void> {
    if (this.#inFlight >= MAX_IN_FLIGHT) {
      await new Promise<void>((resolve) => this.#queue.push(resolve));
    }
    this.#inFlight += 1;
  }

  #call(method: string, params?: object, waitMs: number = CALL_MS): Promise<RpcMessage> {
    const send = this.#send;
    if (send === undefined) return Promise.reject(new Error(NOT_RUNNING));
    const id = this.#nextId++;
    return new Promise<RpcMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error("The computer did not answer in time."));
      }, waitMs);
      this.#pending.set(id, {
        resolve: (message) => {
          clearTimeout(timer);
          if (message.error !== undefined) reject(new HostRefused(message.error.code, message.error.message));
          else resolve(message);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      send({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  async #run(): Promise<void> {
    let attempt = 0;
    let renew = false;
    /** Looks at `otherAddresses` since the saved address went quiet, and when the next is due. */
    let looks = 0;
    let lookAtMs = 0;
    let different = false;
    /** Where Cupola on this computer said it listens, and when to ask it again. */
    let told: ReadonlyArray<string> = [];
    let askAtMs = 0;
    while (!this.#closed) {
      let reached = false;
      try {
        const wasConnected = await this.#socketLife(renew);
        if (wasConnected) {
          reached = true;
          attempt = 0;
          renew = false;
          looks = 0;
          lookAtMs = 0;
          different = false;
          askAtMs = 0;
        }
      } catch (error) {
        if (this.#closed) return;
        if (error instanceof SessionEnded && !renew) {
          renew = true;
          continue;
        }
        const stop =
          error instanceof Stop
            ? error.stop
            : error instanceof SessionEnded
              ? "signedOut"
              : error instanceof SealedError && error.reason === "hostProof"
                ? "hostProof"
                : await this.#refusedOrigin();
        if (stop !== undefined) {
          this.#setState({ phase: "stopped", stop, sentence: STOP_SENTENCES[stop] });
          for (const reader of [...this.#readers]) reader(null);
          return;
        }
      }
      if (this.#closed) return;
      if (!reached && this.#hooks.looksElsewhere !== false && Date.now() >= lookAtMs) {
        if (this.#hooks.askComputer !== undefined && Date.now() >= askAtMs) {
          told = (await this.#hooks.askComputer()).addresses;
          askAtMs = Date.now() + ASK_COMPUTER_MS;
          if (this.#closed) return;
        }
        const elsewhere = await lookElsewhere(this.#saved, proveHost, told);
        if (this.#closed) return;
        lookAtMs = Date.now() + ELSEWHERE_MS[Math.min(looks, ELSEWHERE_MS.length - 1)]!;
        looks += 1;
        different = elsewhere.found === "differentComputer";
        if (elsewhere.found === "moved") {
          console.info(`Cupola: the paired computer now answers at ${elsewhere.saved.address}; connecting there.`);
          this.#save(elsewhere.saved);
          continue;
        }
      }
      this.#setState(
        different
          ? { phase: "differentComputer", sentence: DIFFERENT_COMPUTER }
          : { phase: "reconnecting", sentence: NOT_RUNNING },
      );
      await sleep(BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]!);
      attempt += 1;
    }
  }

  /** A socket that will not open tells a worker nothing; a POST says whether the host refuses this extension. */
  async #refusedOrigin(): Promise<StopReason | undefined> {
    return (await originRefused(this.#saved.address)) ? "notAllowed" : undefined;
  }

  /**
   * One socket from open to close. Resolves `true` when it had been connected, `false` when it
   * closed before that; throws `Stop`, `SessionEnded` or a `SealedError` for what ends retrying.
   */
  async #socketLife(renew: boolean): Promise<boolean> {
    const saved = this.#saved;
    const socket = new WebSocket(`${saved.address.replace(/^http/, "ws")}/api/v1/rpc/sealed`);
    socket.binaryType = "arraybuffer";
    this.#socket = socket;
    const inbox = new Inbox();
    socket.onmessage = (event) => inbox.push(event.data as string | ArrayBuffer);
    socket.onclose = () => inbox.push(null);
    const guard = setTimeout(() => socket.close(), HANDSHAKE_MS);
    let connected = false;
    let heardAtMs = Date.now();
    let liveness: ReturnType<typeof setTimeout> | undefined;
    let pinging = false;
    let onOnline: (() => void) | undefined;
    try {
      await new Promise<void>((resolve) => {
        socket.onopen = () => resolve();
        socket.onerror = () => resolve();
      });
      if (socket.readyState !== WebSocket.OPEN) return false;
      const initiator = await SealedInitiator.create();
      socket.send(initiator.hello());
      const welcome = await inbox.next();
      if (typeof welcome !== "string") return false;
      const channel: SealedChannel = await initiator.finish(welcome, {
        pin: saved.pin,
        origin: saved.address,
      });
      const send = (message: object) => socket.send(channel.seal(JSON.stringify(message)));
      const receive = async (): Promise<RpcMessage | null> => {
        const frame = await inbox.next();
        heardAtMs = Date.now();
        if (frame !== null) this.framesHeard += 1;
        if (frame === null || typeof frame === "string") return null;
        return JSON.parse(channel.openText(new Uint8Array(frame))) as RpcMessage;
      };
      const expect = { origin: saved.address, hostInstallationId: saved.hostInstallationId, deviceId: saved.deviceId };

      let csrfToken = saved.csrfToken;
      if (renew) {
        send({ renew: { deviceId: saved.deviceId } });
        const offered = await receive();
        if (offered === null) return false;
        if (offered.challenge === undefined) throw new Stop("signedOut");
        validateChallenge(offered.challenge, expect);
        send(await signChallenge(offered.challenge, this.#device));
        const renewed = await receive();
        if (renewed === null) return false;
        if (renewed.renewed === undefined) throw new Stop("signedOut");
        csrfToken = renewed.renewed.csrfToken;
        this.#save({ ...saved, sessionToken: renewed.renewed.sessionToken, csrfToken });
      } else {
        send({ session: saved.sessionToken });
      }
      send({ jsonrpc: "2.0", id: 1, method: "auth.challenge" });
      const challenged = await receive();
      if (challenged === null) return false;
      if (challenged.error !== undefined || challenged.result === undefined) throw new SessionEnded();
      const challenge = challenged.result as unknown as Challenge;
      validateChallenge(challenge, expect);
      send({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientInfo: { name: "cupola-chrome", version: chrome.runtime.getManifest().version },
          auth: { deviceId: saved.deviceId, csrfToken, ...(await signChallenge(challenge, this.#device)) },
        },
      });
      const initialized = await receive();
      if (initialized === null) return false;
      if (initialized.error !== undefined) throw new SessionEnded();
      const epoch = String(initialized.result?.hostEpoch ?? "");
      send({ jsonrpc: "2.0", id: 3, method: "events.subscribe", params: { batch: true } });

      clearTimeout(guard);
      this.#send = send;
      connected = true;
      this.connects += 1;
      // Readers that were here before this socket missed whatever happened in between.
      if (this.#epoch !== "") this.#resync(epoch);
      this.#epoch = epoch;
      this.#setState({ phase: "connected" });
      // The owner may have renamed the computer while this browser was away.
      void this.currentName();

      const ping = async () => {
        if (pinging || this.#socket !== socket) return;
        pinging = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const answered = await Promise.race([
          this.#call("host.status").then(
            () => true,
            (error: unknown) => error instanceof HostRefused,
          ),
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), PING_WAIT_MS);
          }),
        ]);
        clearTimeout(timer);
        pinging = false;
        if (answered) this.pingsAnswered += 1;
        if (!answered && this.#socket === socket) {
          console.warn("Cupola: the computer stopped answering; reconnecting.");
          inbox.push(null);
        }
      };
      const check = (plannedAtMs: number) => {
        liveness = setTimeout(() => {
          const now = Date.now();
          const slept = now - plannedAtMs > LATE_MS;
          if (slept || now - heardAtMs >= LIVENESS_MS) void ping();
          check(now + LIVENESS_MS);
        }, LIVENESS_MS);
      };
      check(Date.now() + LIVENESS_MS);
      // A network that came back may have taken the socket's route with it.
      onOnline = () => void ping();
      globalThis.addEventListener?.("online", onOnline);

      for (;;) {
        const message = await receive();
        if (message === null) return true;
        if (typeof message.id === "number" && message.method === undefined) {
          const waiting = this.#pending.get(message.id);
          this.#pending.delete(message.id);
          waiting?.resolve(message);
        } else if (message.method === "events.batch") {
          this.#deliver(message.params?.events);
        } else if (message.method === "event") {
          this.#deliver([message.params?.event]);
        } else if (message.method?.startsWith("t3.") === true) {
          for (const listener of [...this.#relayListeners]) listener(message.method, message.params ?? {});
        } else if (message.method === "events.ended") {
          this.#resync(epoch);
          send({ jsonrpc: "2.0", id: 3, method: "events.subscribe", params: { batch: true } });
        }
      }
    } catch (error) {
      if (error instanceof ChallengeError) throw new Stop("hostProof");
      if (error instanceof SealedError && error.reason !== "hostProof") return connected;
      throw error;
    } finally {
      clearTimeout(guard);
      clearTimeout(liveness);
      if (onOnline !== undefined) globalThis.removeEventListener?.("online", onOnline);
      this.#send = undefined;
      this.#socket = undefined;
      socket.onmessage = null;
      socket.onclose = null;
      socket.close();
      const gone = new Error(NOT_RUNNING);
      for (const waiting of this.#pending.values()) waiting.reject(gone);
      this.#pending.clear();
    }
  }

  #deliver(frame: unknown) {
    if (!Array.isArray(frame) || frame.length === 0) return;
    for (const reader of [...this.#readers]) reader(frame);
  }

  #resync(hostEpoch: string) {
    this.#deliver([
      { hostEpoch, sequence: 0, occurredAt: new Date().toISOString(), event: { type: "resync" } },
    ]);
  }

  #save(saved: SavedPairing) {
    this.#saved = saved;
    this.#hooks.onSaved(saved);
  }

  /**
   * The computer's name as it is now. The owner can rename the computer there at any time and
   * nothing announces it, so whoever shows the name asks here: while connected the computer is
   * asked (one question at a time, waiting at most `NAME_WAIT_MS`) and a changed name is saved with
   * the pairing. A page that asks again and again (the pairing page's status) gets an answer at
   * most `NAME_FRESH_MS` old; a tab that is loading asks `fresh`. Away, or unanswered, it is the
   * name last saved.
   */
  async currentName(options: { readonly fresh?: boolean } = {}): Promise<string> {
    const recent = options.fresh !== true && Date.now() - this.#nameReadAtMs < NAME_FRESH_MS;
    if (this.state.phase !== "connected" || recent) return this.#saved.computer;
    this.#nameRead ??= this.#readName().finally(() => {
      this.#nameRead = undefined;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.#nameRead,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, NAME_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    return this.#saved.computer;
  }

  async #readName(): Promise<void> {
    try {
      const status = await this.request("GET", "/api/v1/host/status");
      const name = (status.json as { readonly hostName?: unknown } | null)?.hostName;
      if (status.status !== 200 || typeof name !== "string" || name === "") return;
      this.#nameReadAtMs = Date.now();
      if (name !== this.#saved.computer) this.#save({ ...this.#saved, computer: name });
    } catch {
      // The name stays as saved until a later question is answered.
    }
  }
}
