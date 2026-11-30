// Puts the replay's observers where the oracle driver talks to the host: `fetch` for its HTTP
// requests, the WebSocket it opens, and the driver's own hook for RPC frames
// (tests/oracle/tools/observe.ts). `restore` takes them all away again.
import { BARRIER_HEADER } from "../../../../../tests/oracle/tools/normalize.ts";
import { observing } from "../../../../../tests/oracle/tools/observe.ts";
import type { Observations } from "./observations.ts";
import { ObservedWebSocket, watchUpgrades } from "./socket.ts";

function headerRecord(headers: unknown): Record<string, string> {
  if (headers === undefined || headers === null) return {};
  if (headers instanceof Headers) return Object.fromEntries(headers.entries());
  if (Array.isArray(headers)) return Object.fromEntries(headers as Array<[string, string]>);
  return { ...(headers as Record<string, string>) };
}

function bodyBytes(body: unknown): Uint8Array {
  if (body === undefined || body === null) return new Uint8Array();
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  throw new Error("The replay observes string and byte request bodies only");
}

export function installTaps(observations: Observations): { restore(): void } {
  const realFetch = globalThis.fetch;
  const realWebSocket = globalThis.WebSocket;
  const observed = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const sent = headerRecord(init?.headers);
    if (!(BARRIER_HEADER in sent)) await observations.beforeCall();
    const started = observations.httpStarted();
    const response = await realFetch(input, init);
    const responseHeaders: Record<string, string | string[]> = {};
    response.headers.forEach((value, name) => {
      if (name !== "set-cookie") responseHeaders[name] = value;
    });
    const cookies = response.headers.getSetCookie();
    if (cookies.length > 0) responseHeaders["set-cookie"] = cookies.length === 1 ? cookies[0]! : cookies;
    const streamed =
      response.status === 101 || (response.headers.get("content-type") ?? "").startsWith("text/event-stream");
    observations.http({
      started,
      method: (init?.method ?? "GET").toUpperCase(),
      // Path and query exactly as sent: URL parsing would tidy what a scenario means to send.
      path: url.replace(/^[a-z]+:\/\/[^/]+/i, "") || "/",
      requestHeaders: { host: new URL(url).host, ...sent },
      requestBody: bodyBytes(init?.body),
      status: response.status,
      responseHeaders,
      responseBody: streamed ? undefined : new Uint8Array(await response.clone().arrayBuffer()),
    });
    return response;
  };
  globalThis.fetch = observed as typeof fetch;
  globalThis.WebSocket = ObservedWebSocket as unknown as typeof WebSocket;
  watchUpgrades(observations);
  observing.current = observations;
  return {
    restore() {
      globalThis.fetch = realFetch;
      globalThis.WebSocket = realWebSocket;
      watchUpgrades(undefined);
      observing.current = undefined;
    },
  };
}
