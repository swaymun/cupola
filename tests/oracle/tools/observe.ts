// The frames of the driver's RPC connections as plain text, handed to whoever asked to watch.
// The recordings were written by a recorder inside the Rust host, which knew what the host was
// asked and answered; a replay (clients/t3/cupola/oracle-replay) rebuilds the same records from
// this side of the wire, and a sealed connection's frames are readable only here. With no observer
// set (the default) every hook does nothing.

/** One RPC connection, named by the object the driver holds. */
export type ObservedConnection = object;

export interface Observer {
  /**
   * Awaited before every call that is not itself a barrier. The host's recorder knows what the
   * host had written before it read a call; a client knows only by asking (FORMAT.md, "Barriers").
   */
  beforeCall(): Promise<void>;
  /** An RPC connection is ready for frames: after the upgrade, and on a sealed one after the session frame. */
  opened(connection: ObservedConnection, transport: "rpc" | "rpc-sealed", authority: "owner" | "device"): void;
  /** A frame the client is about to send, as text (before sealing). */
  sent(connection: ObservedConnection, text: string): void;
  /** A frame the host sent, as text (opened, on a sealed connection). */
  received(connection: ObservedConnection, text: string): void;
  /** The socket ended; `byClient` when this side closed it. */
  closed(connection: ObservedConnection, byClient: boolean): void;
  /**
   * An upgrade the driver made on a raw TCP connection (device.ts, `oversizedFrame`), which neither
   * `fetch` nor a WebSocket shows an observer: where it starts among the other records, then the
   * exchange itself.
   */
  httpStarted?(): number;
  http?(exchange: {
    readonly started: number;
    readonly method: string;
    readonly path: string;
    readonly requestHeaders: Readonly<Record<string, string>>;
    readonly requestBody: Uint8Array;
    readonly status: number;
    readonly responseHeaders: Readonly<Record<string, string | ReadonlyArray<string>>>;
    readonly responseBody: Uint8Array | undefined;
  }): void;
}

/** The one observer of this process; a replay sets it. */
export const observing: { current: Observer | undefined } = { current: undefined };
