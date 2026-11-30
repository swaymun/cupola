// Fixture setup through T3's own protocol, for a host whose chats are T3's (Cupola's TypeScript
// host, clients/t3/cupola/server). That host never serves the Rust host's Project and thread routes,
// so a scenario that needs a Project or a chat before it tests its own group gets them here, as the
// computer's owner on T3's own socket: sign in as T3's desktop app does, `projects.mutate`
// (`project.create`), then `orchestration.dispatchCommand` (`thread.create`) with T3's replay agent
// as the provider. Nothing here is compared: every request carries the barrier header
// (FORMAT.md, "Barriers"), and the socket's frames are not RPC frames of Cupola's.
import * as Crypto from "node:crypto";
import * as FS from "node:fs";
import * as Path from "node:path";

import { eventually } from "./host.ts";
import { BARRIER_HEADER } from "./normalize.ts";
import { REPO } from "./routes.ts";

/** T3's free replay agent for dev servers: a local ACP agent that plays recorded turns; no model. */
export const REPLAY_AGENT = Path.join(REPO, "clients/t3/upstream/apps/server/scripts/dev-replay-agent.ts");
/** The provider instance a setup chat names. */
export const REPLAY_INSTANCE = "oracleReplay";
/** T3's orchestration protocol the socket is opened with (the version `t3-socket` dials). */
const ORCHESTRATION_PROTOCOL = "2";
const CALL_MS = 30_000;

/** What Cupola's entry writes once T3 listens (cupola/server/src/server.ts, `CupolaServerReady`). */
interface Ready {
  readonly origin: string;
  readonly bootstrapSecret?: string;
}

/**
 * T3's rotating desktop bootstrap token (clients/t3/upstream/packages/shared/src/desktopBootstrapToken.ts):
 * HMAC-SHA256 of `t3-desktop-bootstrap:<12-hour window>` under the secret, as hex.
 */
export const desktopBootstrapToken = (secret: string, nowMs: number): string =>
  Crypto.createHmac("sha256", secret)
    .update(`t3-desktop-bootstrap:${Math.floor(nowMs / (12 * 60 * 60 * 1000))}`)
    .digest("hex");

/** One T3 RPC exit: the value on success, or a thrown error naming what T3 answered. */
type Exit = { readonly _tag: string; readonly value?: unknown; readonly cause?: unknown };

/** The computer's owner on T3's own WebSocket: unary requests only, one at a time. */
class OwnerSocket {
  readonly #socket: WebSocket;
  readonly #waiting = new Map<string, (exit: Exit) => void>();
  #next = 1;
  #closed = false;

  private constructor(socket: WebSocket) {
    this.#socket = socket;
    socket.onmessage = (event: { data: unknown }) => {
      if (typeof event.data !== "string") return;
      const frame = JSON.parse(event.data) as { _tag?: string; requestId?: string; exit?: Exit };
      if (frame._tag === "Ping") {
        socket.send(JSON.stringify({ _tag: "Pong" }));
        return;
      }
      if (frame._tag !== "Exit" || frame.requestId === undefined) return;
      this.#waiting.get(frame.requestId)?.(frame.exit ?? { _tag: "Failure" });
      this.#waiting.delete(frame.requestId);
    };
    socket.onclose = () => {
      this.#closed = true;
      for (const resolve of this.#waiting.values()) resolve({ _tag: "Failure", cause: "the socket closed" });
      this.#waiting.clear();
    };
  }

  static open(url: string): Promise<OwnerSocket> {
    return new Promise((resolve, reject) => {
      // The upgrade carries the barrier header, so a replay's observer drops it with the rest.
      const socket = new (WebSocket as unknown as new (url: string, options: unknown) => WebSocket)(url, {
        headers: { [BARRIER_HEADER]: "1" },
      });
      const timer = setTimeout(() => reject(new Error(`T3's socket did not open in ${CALL_MS} ms`)), CALL_MS);
      socket.onopen = () => {
        clearTimeout(timer);
        resolve(new OwnerSocket(socket));
      };
      socket.onerror = () => {
        clearTimeout(timer);
        reject(new Error("T3's socket refused the owner's ticket"));
      };
    });
  }

  async request(tag: string, payload: unknown): Promise<unknown> {
    if (this.#closed) throw new Error(`T3's socket closed before ${tag}`);
    const id = String(this.#next++);
    const exit = await new Promise<Exit>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`T3 did not answer ${tag} in ${CALL_MS} ms`)), CALL_MS);
      this.#waiting.set(id, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      this.#socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
    if (exit._tag !== "Success") throw new Error(`T3 refused ${tag}: ${JSON.stringify(exit).slice(0, 1500)}`);
    return exit.value;
  }

  close(): void {
    this.#socket.close();
  }
}

/** A request to T3's own HTTP routes, as setup (barrier header). */
async function t3Fetch(origin: string, path: string, init: { body?: string; headers: Record<string, string> }): Promise<unknown> {
  const response = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: { ...init.headers, [BARRIER_HEADER]: "1" },
    ...(init.body === undefined ? {} : { body: init.body }),
    signal: AbortSignal.timeout(CALL_MS),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`T3 answered ${path} with ${response.status}: ${text.slice(0, 500)}`);
  return JSON.parse(text) as unknown;
}

/** Signs in as T3's desktop app (`/oauth/token`, then a WebSocket ticket) and opens T3's socket. */
async function ownerSocket(dataDir: string): Promise<OwnerSocket> {
  // bin/ts-host starts Cupola's entry with `--base-dir $WONDER_DATA_DIR/t3`; T3 writes the ready file into its state folder.
  const file = Path.join(dataDir, "t3", "userdata", "cupola-server.json");
  const ready = await eventually(`T3's ready file (${file})`, () => {
    if (!FS.existsSync(file)) return undefined;
    const parsed = JSON.parse(FS.readFileSync(file, "utf8")) as Ready;
    return parsed.origin === undefined ? undefined : parsed;
  }, 60);
  if (ready.bootstrapSecret === undefined) throw new Error("T3's ready file has no bootstrap secret: a parent holds it");
  const session = (await t3Fetch(ready.origin, "/oauth/token", {
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: desktopBootstrapToken(ready.bootstrapSecret, Date.now()),
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }).toString(),
  })) as { access_token: string };
  const { ticket } = (await t3Fetch(ready.origin, "/api/auth/websocket-ticket/rpc", {
    headers: { authorization: `Bearer ${session.access_token}` },
  })) as { ticket: string };
  const url = new URL("/ws", ready.origin.replace(/^http/, "ws"));
  url.searchParams.set("orchestrationProtocol", ORCHESTRATION_PROTOCOL);
  url.searchParams.set("wsTicket", ticket);
  return OwnerSocket.open(url.href);
}

/** Setup on a host whose Projects and chats are T3's: what `Host.project` and `Host.chat` call. */
export interface T3Setup {
  /** A T3 project on `folder` (T3 has one workspace root per project), named by a fresh UUID. */
  project(name: string, folder: string): Promise<{ projectId: string }>;
  /** A project on `folder` and one chat in it, its provider T3's replay agent. */
  chat(folder: string): Promise<{ projectId: string; conversationId: string }>;
}

export function t3Setup(env: Readonly<Record<string, string>>): T3Setup {
  const dataDir = env.WONDER_DATA_DIR;
  if (dataDir === undefined) throw new Error("The host has no WONDER_DATA_DIR");
  const withOwner = async <T>(run: (socket: OwnerSocket) => Promise<T>): Promise<T> => {
    const socket = await ownerSocket(dataDir);
    try {
      return await run(socket);
    } finally {
      socket.close();
    }
  };
  const createProject = async (socket: OwnerSocket, name: string, folder: string) => {
    // UUIDs, as the Rust host's ids are: the normalizer names both `<uuid:N>`.
    const projectId = Crypto.randomUUID();
    await socket.request("projects.mutate", {
      type: "project.create",
      commandId: Crypto.randomUUID(),
      projectId,
      title: name,
      workspaceRoot: folder,
    });
    return { projectId };
  };
  return {
    project: (name, folder) => withOwner((socket) => createProject(socket, name, folder)),
    chat: (folder) =>
      withOwner(async (socket) => {
        const node = env.CUPOLA_ORACLE_NODE;
        if (node === undefined) throw new Error("The host has no CUPOLA_ORACLE_NODE to run T3's replay agent with");
        await socket.request("server.updateSettings", {
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: REPLAY_INSTANCE,
            instance: {
              driver: "acpRegistry",
              displayName: "Replay (oracle)",
              config: { source: "local", commandPath: node, commandArgs: [REPLAY_AGENT] },
            },
          },
        });
        const { projectId } = await createProject(socket, "Oracle fixture", folder);
        const conversationId = Crypto.randomUUID();
        await socket.request("orchestration.dispatchCommand", {
          type: "thread.create",
          createdBy: "user",
          creationSource: "server",
          commandId: Crypto.randomUUID(),
          threadId: conversationId,
          projectId,
          title: "Oracle fixture chat",
          modelSelection: { instanceId: REPLAY_INSTANCE, model: "multi-turn" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        return { projectId, conversationId };
      }),
  };
}
