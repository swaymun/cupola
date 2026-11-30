/**
 * A stand-in for Cupola Host on loopback, answering only what the pairing page's first-run check
 * asks (extension/src/pages/pair/FirstRun.tsx): `GET /healthz`, and `POST /api/v1/pairing/claim`
 * as a current host does for an empty claim (422: the body is refused after the origin is accepted)
 * or as a host too old to know the extension does (403 "origin rejected"). Everything else is 404, including
 * `POST /api/v1/pairing/local`: like a Cupola from before one-step connect, it takes a pasted link.
 *
 * A stand-in for the host on the default port never listens on 3777 itself (a computer that runs
 * Cupola has it): it listens on a free port (`standInPort`) that the test browser's port 3777 is
 * mapped to (extension.ts `noLiveHost`), and its `origin` is the address the page uses.
 */
import * as Http from "node:http";
import type { AddressInfo } from "node:net";

import { DEFAULT_HOST_PORT } from "./extension.ts";

/** A free loopback port for a test's stand-in of the default port; pass it to the browser and to `startFixtureHost`. */
export function standInPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = Http.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

export interface FixtureHost {
  /** The port it listens on. */
  readonly port: number;
  /** Its address as the test browser names it: port 3777 for a stand-in of the default port. */
  readonly origin: string;
  /** `METHOD /path origin` for every request, in order. */
  readonly requests: ReadonlyArray<string>;
  readonly close: () => Promise<void>;
}

export async function startFixtureHost(options: {
  readonly claim: "current" | "old";
  /** The port to listen on; 0 for any free port. Never 3777. */
  readonly port: number;
  /** It listens on a `standInPort` the test browser reaches as port 3777. */
  readonly standIn?: boolean;
}): Promise<FixtureHost> {
  if (options.port === DEFAULT_HOST_PORT) {
    throw new Error(`A test never listens on ${DEFAULT_HOST_PORT}; use standInPort() and pass it to the browser.`);
  }
  const requests: Array<string> = [];
  const server = Http.createServer((request, response) => {
    const path = (request.url ?? "").replace(/\?.*$/, "");
    requests.push(`${request.method} ${path} ${request.headers.origin ?? "(no origin)"}`);
    request.resume();
    if (request.method === "GET" && path === "/healthz") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "ok" }));
    } else if (request.method === "POST" && path === "/api/v1/pairing/claim" && options.claim === "old") {
      response.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      response.end("origin rejected");
    } else if (request.method === "POST" && path === "/api/v1/pairing/claim") {
      response.writeHead(422, { "content-type": "text/plain; charset=utf-8" });
      response.end("Failed to deserialize the JSON body into the target type: missing field `offerId`");
    } else {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, "127.0.0.1", () => resolve());
  });
  const bound = (server.address() as AddressInfo).port;
  return {
    port: bound,
    origin: `http://127.0.0.1:${options.standIn === true ? DEFAULT_HOST_PORT : bound}`,
    requests,
    // Chrome keeps connections alive; close them so the port is free for the next host.
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
