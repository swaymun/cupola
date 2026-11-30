// @effect-diagnostics nodeBuiltinImport:off -- a throwaway data folder and loopback sockets for tests.
/**
 * A throwaway Cupola host for module tests: the session core over an in-memory store and a
 * scratch data folder, with the modules a test names. It is what the Rust tests get from
 * `test_support::fixture()` and `crate::router(state)`: requests go straight through the router
 * (`request`, as `oneshot`), and `listen` opens the real loopback listener for socket tests.
 */
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { Pairing } from "./pairingState.ts";
import * as StoreTesting from "@cupola/store/testing";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Scope from "effect/Scope";

import type * as Http from "./http.ts";
import * as Kernel from "./kernel.ts";
import * as Listener from "./listener.ts";
import { HostRouter } from "./router.ts";
import {
  HostConfig,
  type HostConfigShape,
  HostState,
  type HostStateShape,
  layerNoHomeRoutes,
  RelayRoute,
} from "./state.ts";

export interface TestAnswer {
  readonly status: number;
  /** Lower-case names; the last value of a repeated header. */
  readonly headers: Readonly<Record<string, string>>;
  readonly bytes: Uint8Array;
  readonly text: string;
  /** The body as JSON, or undefined when it is empty or not JSON. */
  readonly json: unknown;
  readonly response: Http.HostResponse;
}

export interface TestRequest {
  readonly method: string;
  /** Path and query. */
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** A string or bytes as they are; anything else is written as JSON with its content type. */
  readonly body?: unknown;
  readonly sealedCall?: boolean;
  readonly homeRoute?: Http.HomeRoute;
  /** The authority of an absolute-form request line (`https://host/path`). */
  readonly authority?: string;
}

/** The services a test host builds; what a module's `layer` may require. */
export type TestServices = Layer.Success<typeof Kernel.layer> | HostConfig | Layer.Success<typeof StoreTesting.layerMemory>;

export interface TestHost {
  readonly config: HostConfigShape;
  readonly state: HostStateShape;
  readonly pairing: Pairing["Service"];
  /** One request through the middleware and its route, as the Rust tests' `router.oneshot`. */
  readonly request: (request: TestRequest) => Promise<TestAnswer>;
  /** The same as the computer's owner (the loopback capability). */
  readonly owner: (method: string, path: string, body?: unknown) => Promise<TestAnswer>;
  /** Runs an effect with the host's services (the store, the pairing state, the router). */
  readonly run: <A, E>(effect: Effect.Effect<A, E, TestServices>) => Promise<A>;
  /** Opens the loopback listener on a free port; closed with the host. */
  readonly listen: () => Promise<{ readonly port: number; readonly base: string }>;
  readonly close: () => Promise<void>;
}

export interface TestHostOptions {
  /** The modules whose routes the host serves (their `layer`s). */
  readonly modules?: ReadonlyArray<Layer.Layer<never, never, TestServices>>;
  readonly config?: Partial<HostConfigShape>;
  /** The relay route's origin while the relay is on (`RelayRoute`); none by default. */
  readonly relayOrigin?: string;
  /**
   * A database file in place of the in-memory store. Open a second host on the same file after
   * closing the first to prove a value survives a restart; the file is the test's to remove.
   */
  readonly storeFile?: string;
  /** The seams of the `relay` and `lan` modules themselves, in place of the "off" defaults. */
  readonly seams?: Layer.Layer<Layer.Success<typeof Kernel.layerUnportedSeams>, never, HostConfig>;
}

export const TEST_CAPABILITY = "test-capability";
export const TEST_ORIGIN = "https://wonder.example.ts.net";

const utf8 = new TextEncoder();

export async function makeTestHost(options: TestHostOptions = {}): Promise<TestHost> {
  const dataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cupola-host-"));
  const config: HostConfigShape = {
    dataDir,
    loopbackCapability: TEST_CAPABILITY,
    publicOrigin: TEST_ORIGIN,
    publicOriginFile: undefined,
    extensionIds: [],
    systemHostName: "Test Computer",
    platform: "linux",
    codexBin: undefined,
    ...options.config,
  };
  const relayOrigin = options.relayOrigin;
  const kernel =
    options.seams !== undefined
      ? Kernel.layerWith(options.seams)
      : relayOrigin === undefined
      ? Kernel.layer
      : Kernel.layerWith(
          Layer.mergeAll(
            layerNoHomeRoutes,
            Layer.succeed(RelayRoute, RelayRoute.of({ origin: Effect.succeedSome(relayOrigin) })),
          ),
        );
  const base = kernel.pipe(
    Layer.provideMerge(Layer.succeed(HostConfig, HostConfig.of(config))),
    Layer.provideMerge(
      options.storeFile === undefined ? StoreTesting.layerMemory : StoreTesting.layerFile(options.storeFile),
    ),
  );
  const modules = Layer.mergeAll(Layer.empty, ...(options.modules ?? []));
  const runtime = ManagedRuntime.make(modules.pipe(Layer.provideMerge(base)));
  const scope = await runtime.runPromise(Scope.make());
  const { state, pairing, router } = await runtime.runPromise(
    Effect.gen(function* () {
      return { state: yield* HostState, pairing: yield* Pairing, router: yield* HostRouter };
    }),
  );

  const request = async (given: TestRequest): Promise<TestAnswer> => {
    const question = given.path.indexOf("?");
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(given.headers ?? {})) headers[name.toLowerCase()] = value;
    let body: Uint8Array = new Uint8Array();
    if (typeof given.body === "string") body = utf8.encode(given.body);
    else if (given.body instanceof Uint8Array) body = given.body;
    else if (given.body !== undefined) {
      body = utf8.encode(JSON.stringify(given.body));
      headers["content-type"] ??= "application/json";
    }
    const response = await runtime.runPromise(
      router.handle({
        method: given.method.toUpperCase(),
        path: question < 0 ? given.path : given.path.slice(0, question),
        query: question < 0 ? undefined : given.path.slice(question + 1),
        headers,
        body,
        ...(given.sealedCall === true ? { sealedCall: true } : {}),
        ...(given.homeRoute === undefined ? {} : { homeRoute: given.homeRoute }),
        ...(given.authority === undefined ? {} : { authority: given.authority }),
      }),
    );
    const text = Buffer.from(response.body).toString("utf8");
    let json: unknown;
    if (text !== "") {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers),
      bytes: response.body,
      text,
      json,
      response,
    };
  };

  return {
    config,
    state,
    pairing,
    request,
    owner: (method, path, body) =>
      request({ method, path, body, headers: { "x-wonder-loopback-capability": config.loopbackCapability } }),
    run: (effect) => runtime.runPromise(effect),
    listen: async () => {
      const bound = await runtime.runPromise(
        Listener.listen({ host: "127.0.0.1", port: 0 }).pipe(Effect.provideService(Scope.Scope, scope)),
      );
      return { port: bound.port, base: `http://127.0.0.1:${bound.port}` };
    },
    close: async () => {
      await runtime.runPromise(Scope.close(scope, Exit.void));
      await runtime.dispose();
      NodeFS.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export interface WireAnswer {
  readonly status: number;
  /** Lower-case names; a repeated header joined as Node joins it. */
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
}

/**
 * One HTTP/1.1 request over the loopback listener, with exactly the headers given (an `upgrade`
 * request that is refused answers like any other). For what only the wire shows; most tests use
 * `TestHost.request`.
 */
export function wireRequest(
  base: string,
  request: { readonly method: string; readonly path: string; readonly headers?: Readonly<Record<string, string>>; readonly body?: string },
): Promise<WireAnswer> {
  return new Promise((resolve, reject) => {
    const sent = NodeHttp.request(
      `${base}${request.path}`,
      { method: request.method, headers: { ...request.headers }, agent: false },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const headers: Record<string, string> = {};
          for (const [name, value] of Object.entries(response.headers)) {
            if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(", ") : value;
          }
          resolve({ status: response.statusCode ?? 0, headers, text: Buffer.concat(chunks).toString("utf8") });
        });
      },
    );
    sent.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve({ status: response.statusCode ?? 0, headers: {}, text: "" });
    });
    sent.on("error", reject);
    sent.end(request.body);
  });
}
