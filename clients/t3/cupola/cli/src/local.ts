// @effect-diagnostics globalFetch:off -- one liveness request from the CLI, outside any Effect runtime.
// @effect-diagnostics globalDate:off -- the CLI is plain Node outside any Effect runtime; deadlines are wall-clock.
// @effect-diagnostics globalTimers:off -- each call has its own deadline, as the Rust client's `timeout`.
/**
 * The CLI's connection to the daemon: Wonder RPC over `/api/v1/rpc` with the loopback capability,
 * the same protocol any other client uses (crates/wonderd/src/headless/main.rs `Local`,
 * crates/wonderd/src/rpc/client.rs). One WebSocket, `initialize` first, then numbered calls.
 */
import { State } from "@cupola/module-rpc-core";

import { CliError, type Config, listenAddr, type Paths, readCapability } from "./paths.ts";

/** rpc-core protocol.ts PROTOCOL_VERSION */
const PROTOCOL_VERSION = 1;
/** How long the CLI waits for an ordinary answer (API_TIMEOUT). */
export const API_TIMEOUT_MS = 10_000;

/** crates/wonderd/src/headless/main.rs not_running */
export const NOT_RUNNING = "Cupola host is not running; `cupola start` first";
const notRunning = (): CliError => new CliError(NOT_RUNNING, 1, { code: "not_running", fix: "cupola start" });
/** crates/wonderd/src/headless/main.rs TimedOut */
export const TIMED_OUT = "Cupola host did not answer in time. Retry, or check `cupola status`.";
const timedOut = (): CliError => new CliError(TIMED_OUT, 1, { code: "timeout", retryable: true });

/** An error answer from the daemon (Rust: `ApiError`), with its RPC code and HTTP status if it gave one. */
export class RpcError extends CliError {
  readonly code: number;
  /** The route's HTTP status, when a route refused (`ErrorData.httpStatus`). */
  readonly status: number | undefined;
  /** The route's machine-readable `error`, when its body has one. */
  readonly reason: string | undefined;
  constructor(code: number, message: string, data: unknown) {
    super(message, 1, { code: "host_refused" });
    this.name = "RpcError";
    this.code = code;
    const record = data !== null && typeof data === "object" ? (data as Record<string, unknown>) : {};
    this.status = typeof record["httpStatus"] === "number" ? record["httpStatus"] : undefined;
    const body = record["body"];
    const reason = body !== null && typeof body === "object" ? (body as Record<string, unknown>)["error"] : undefined;
    this.reason = typeof reason === "string" ? reason : undefined;
  }
}

/** crates/wonderd/src/headless/main.rs api_status */
export const apiStatus = (error: unknown): number | undefined => (error instanceof RpcError ? error.status : undefined);
/** crates/wonderd/src/headless/main.rs not_found */
export const notFound = (error: unknown): boolean => apiStatus(error) === 404;
/** crates/wonderd/src/headless/main.rs code_mismatch: only the typed verification text differs. */
export const codeMismatch = (error: unknown): boolean =>
  error instanceof RpcError && error.status === 403 && error.reason === "verification_mismatch";
/** The typed code was the last wrong one: the host withdrew the device's request (its offer). */
export const codeWithdrawn = (error: unknown): boolean =>
  error instanceof RpcError && error.status === 403 && error.reason === "verification_withdrawn";
/** The method is unknown to this host (JSON-RPC -32601). */
export const methodMissing = (error: unknown): boolean => error instanceof RpcError && error.code === -32601;

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

export class Local {
  readonly base: string;
  readonly #capability: string;
  readonly #timeoutMs: number;
  #socket: WebSocket | undefined;
  #opening: Promise<WebSocket> | undefined;
  #nextId = 1;
  readonly #pending = new Map<number, Pending>();

  constructor(base: string, capability: string, timeoutMs = API_TIMEOUT_MS) {
    this.base = base;
    this.#capability = capability;
    this.#timeoutMs = timeoutMs;
  }

  /** `Local::connect`: the configured loopback address and capability. */
  static connect(paths: Paths, config: Config): Local {
    return new Local(`http://${listenAddr(config)}`, readCapability(paths));
  }

  get capability(): string {
    return this.#capability;
  }

  #open(): Promise<WebSocket> {
    if (this.#socket !== undefined && this.#socket.readyState === WebSocket.OPEN) return Promise.resolve(this.#socket);
    this.#opening ??= new Promise<WebSocket>((resolve, reject) => {
      const url = `${this.base.replace(/^http:/, "ws:")}/api/v1/rpc`;
      // Node's WebSocket (undici) takes request headers as an extension of the standard options.
      const init = { headers: { "x-wonder-loopback-capability": this.#capability } };
      const socket = new WebSocket(url, init as ConstructorParameters<typeof WebSocket>[1]);
      socket.onopen = () => {
        this.#socket = socket;
        resolve(socket);
      };
      socket.onerror = () => reject(notRunning());
      socket.onclose = () => {
        this.#socket = undefined;
        for (const pending of this.#pending.values()) pending.reject(notRunning());
        this.#pending.clear();
      };
      socket.onmessage = (message: MessageEvent) => this.#receive(String(message.data));
    }).finally(() => {
      this.#opening = undefined;
    });
    return this.#opening.then(async (socket) => {
      if (!this.#initialized.has(socket)) {
        this.#initialized.add(socket);
        const hello = (await this.#send(socket, "initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: "wonder-cli", version: State.RELEASE_VERSION },
        })) as { serverInfo?: { version?: unknown } } | null;
        const version = hello?.serverInfo?.version;
        this.#hostVersion = typeof version === "string" && version !== "" ? version : undefined;
      }
      return socket;
    });
  }

  #hostVersion: string | undefined;

  /** The running host's own version, as it said when this connection opened (`initialize`); undefined before a call. */
  get hostVersion(): string | undefined {
    return this.#hostVersion;
  }

  readonly #initialized = new WeakSet<WebSocket>();

  #receive(text: string): void {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return;
    }
    if (value === null || typeof value !== "object" || "method" in value) return;
    const response = value as { id?: unknown; result?: unknown; error?: { code?: number; message?: string; data?: unknown } };
    if (typeof response.id !== "number") return;
    const pending = this.#pending.get(response.id);
    if (pending === undefined) return;
    this.#pending.delete(response.id);
    if (response.error !== undefined && response.error !== null) {
      pending.reject(new RpcError(response.error.code ?? 0, response.error.message ?? "the host refused", response.error.data));
    } else pending.resolve(response.result ?? null);
  }

  #send(socket: WebSocket, method: string, params: unknown): Promise<unknown> {
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined || params === null ? {} : { params }) }));
    });
  }

  /** `Local::call`: one call with the ordinary deadline. */
  async call(method: string, params?: unknown): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timedOut()), this.#timeoutMs);
    });
    try {
      return await Promise.race([this.#open().then((socket) => this.#send(socket, method, params)), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * One owner request over plain HTTP with the loopback capability, for an owner route no RPC
   * method names (`cupola allow`). Any status is an answer; only no answer at all is an error.
   */
  post(path: string, body: unknown): Promise<{ readonly status: number; readonly json: unknown }> {
    return this.request("POST", path, body);
  }

  /** `post`, for any method; a GET carries no body. `text` is the body as sent (a refusal's words). */
  async request(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
  ): Promise<{ readonly status: number; readonly json: unknown; readonly text: string }> {
    let response: Response;
    try {
      response = await fetch(`${this.base}${path}`, {
        method,
        headers:
          method === "GET"
            ? { "x-wonder-loopback-capability": this.#capability }
            : { "content-type": "application/json", "x-wonder-loopback-capability": this.#capability },
        ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      throw error instanceof Error && error.name === "TimeoutError" ? timedOut() : notRunning();
    }
    const text = await response.text();
    let json: unknown;
    try {
      json = text === "" ? undefined : JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: response.status, json, text };
  }

  /** Whether the daemon answers its liveness route (`/healthz`) within `ms`. */
  async healthy(ms = 2_000): Promise<boolean> {
    try {
      const response = await fetch(`${this.base}/healthz`, { signal: AbortSignal.timeout(ms) });
      return response.ok;
    } catch {
      return false;
    }
  }

  close(): void {
    this.#socket?.close();
    this.#socket = undefined;
  }
}
