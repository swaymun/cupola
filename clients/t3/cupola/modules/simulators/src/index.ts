/**
 * Cupola's `simulators` module: iOS simulators on this Mac, for the phone's Simulator view: list,
 * boot, shutdown, settings, appearance, content size, language, apps, permissions, URLs,
 * screenshots, hinge, orientation.
 *
 * Ported from crates/wonderd/src/simulators.rs (`Simulators` and the phone routes). Every action is
 * an exact `xcrun simctl` argument vector (`./simulators.ts`); the private CoreSimulator capture of
 * the computer view stays in the Swift helper (`computer-screens`, `computer-sessions`).
 */
import { Decode, Http, Router, Serde, State } from "@cupola/module-rpc-core";
import { HostName } from "@cupola/store";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  deviceJson,
  errorCode,
  errorMessage,
  errorStatus,
  screenshotJson,
  type SimError,
  Simulators,
} from "./simulators.ts";

export * from "./simulators.ts";

/** `state.simulators`: this Mac's simctl, or none (Linux, Windows). */
export class SimulatorsService extends Context.Service<SimulatorsService, Simulators>()(
  "@cupola/module-simulators/SimulatorsService",
) {}

/** `SimError::into_response`: the message as text, its code in `x-wonder-error`. */
export const errorResponse = (error: SimError): Http.HostResponse =>
  Http.text(errorStatus(error), errorMessage(error), [["x-wonder-error", errorCode(error)]]);

/** crates/wonderd/src/simulators.rs reply */
const reply = (action: Effect.Effect<Serde.Writable, SimError>): Effect.Effect<Http.HostResponse> =>
  Effect.match(action, { onSuccess: (value) => Http.jsonValue(200, value), onFailure: errorResponse });

/** crates/wonderd/src/simulators.rs paired: a paired device, not the computer's owner. */
const paired = (authority: Http.Authority): Http.HostResponse | undefined =>
  authority.device === undefined ? Http.text(401, "paired device required") : undefined;

const AppearanceRequest = Decode.strict({ appearance: Schema.String });
const ContentSizeRequest = Decode.strict({ contentSize: Schema.String });
const LanguageRequest = Decode.strict({ language: Schema.String });
const ResetPermissionsRequest = Decode.strict({ bundleId: Schema.String });
const OpenUrlRequest = Decode.strict({ url: Schema.String });
const HingeRequest = Schema.Struct({ degrees: Decode.U16 });
const OrientationRequest = Schema.Struct({ orientation: Schema.String });

/**
 * crates/wonderd/src/simulators.rs list_json, over the services it reads: also what outside agents
 * read (`mcp_http`). `host` is the host the phone is talking to, so it can label simulators across
 * paired computers.
 */
export const makeListJson = Effect.gen(function* () {
  const simulators = yield* SimulatorsService;
  const state = yield* State.HostState;
  const config = yield* State.HostConfig;
  const names = yield* HostName.HostNameStore;
  return Effect.gen(function* () {
    const name = yield* names.hostName.pipe(
      Effect.match({
        onSuccess: (chosen) => Option.getOrElse(chosen, () => config.systemHostName),
        onFailure: () => config.systemHostName,
      }),
    );
    const host = { id: state.hostInstallationId, name };
    const listed = yield* Effect.result(simulators.list());
    const answer: Serde.Writable = Result.isSuccess(listed)
      ? { available: true, host, simulators: listed.success.map(deviceJson) }
      : { available: false, reason: errorMessage(listed.failure), host, simulators: [] };
    return answer;
  });
});

/**
 * The phone routes. As axum extracts them: the path's `{udid}`, then the JSON body, then the
 * handler's own check for a paired device.
 */
export const makeRoutes = Effect.gen(function* () {
  const routes: Router.Route[] = [];
  const router = { add: (route: Router.Route) => Effect.sync(() => void routes.push(route)) };
  const simulators = yield* SimulatorsService;
  const listNow = yield* makeListJson;

  type Action = (udid: string, context: Router.RouteContext) => Effect.Effect<Http.HostResponse>;
  const withUdid =
    (handle: Action): Router.Handler =>
    (route) => {
      const udid = Router.pathParam(route, "udid");
      return Result.isFailure(udid) ? Effect.succeed(udid.failure) : handle(udid.success, route);
    };
  const get = (path: string, act: (udid: string) => Effect.Effect<Serde.Writable, SimError>) =>
    router.add({
      method: "GET",
      path: `/api/v1/simulators/{udid}/${path}`,
      handler: withUdid((udid, { authority }) => {
        const refused = paired(authority);
        return refused === undefined ? reply(act(udid)) : Effect.succeed(refused);
      }),
    });
  const post = <T>(path: string, de: Decode.De<T>, act: (udid: string, body: T) => Effect.Effect<Serde.Writable, SimError>) =>
    router.add({
      method: "POST",
      path: `/api/v1/simulators/{udid}/${path}`,
      handler: withUdid((udid, { request, authority }) => {
        const body = Http.jsonBody(request, de);
        if (Result.isFailure(body)) return Effect.succeed(body.failure);
        const refused = paired(authority);
        return refused === undefined ? reply(act(udid, body.success)) : Effect.succeed(refused);
      }),
    });
  const bare = (path: string, act: (udid: string) => Effect.Effect<Serde.Writable, SimError>) =>
    router.add({
      method: "POST",
      path: `/api/v1/simulators/{udid}/${path}`,
      handler: withUdid((udid, { authority }) => {
        const refused = paired(authority);
        return refused === undefined ? reply(act(udid)) : Effect.succeed(refused);
      }),
    });

  yield* router.add({
    method: "GET",
    path: "/api/v1/simulators",
    handler: ({ authority }) => {
      const refused = paired(authority);
      return refused === undefined ? Effect.map(listNow, (value) => Http.jsonValue(200, value)) : Effect.succeed(refused);
    },
  });
  yield* get("settings", (udid) => simulators.settings(udid));
  yield* post("appearance", AppearanceRequest, (udid, body) => simulators.setAppearance(udid, body.appearance));
  yield* post("content-size", ContentSizeRequest, (udid, body) => simulators.setContentSize(udid, body.contentSize));
  yield* post("language", LanguageRequest, (udid, body) => simulators.setLanguage(udid, body.language));
  yield* get("apps", (udid) => simulators.apps(udid));
  yield* post("permissions/reset", ResetPermissionsRequest, (udid, body) => simulators.resetPermissions(udid, body.bundleId));
  yield* post("open-url", OpenUrlRequest, (udid, body) => simulators.openUrl(udid, body.url));
  // Base64 in JSON like app icons, so the phone's signed JSON client reads it.
  yield* get("screenshot", (udid) => Effect.map(simulators.screenshot(udid), (shot) => screenshotJson(shot, udid.toUpperCase())));
  yield* bare("boot", (udid) => simulators.boot(udid));
  yield* bare("shutdown", (udid) => simulators.shutdown(udid));
  yield* post("hinge", HingeRequest, (udid, body) => simulators.setHinge(udid, body.degrees));
  yield* post("orientation", OrientationRequest, (udid, body) => simulators.setOrientation(udid, body.orientation));
  return routes as ReadonlyArray<Router.Route>;
});

export const addRoutes = Effect.gen(function* () {
  const router = yield* Router.HostRouter;
  for (const route of yield* makeRoutes) yield* router.add(route);
});

/** The module over the simulators given (tests: a recording runner). */
export const layerWith = (simulators: Simulators) =>
  Layer.effectDiscard(addRoutes).pipe(Layer.provide(Layer.succeed(SimulatorsService, simulators)));

/** The live service: this Mac's simctl under the host's own `HOME`; unavailable on other systems. */
export const layerService = Layer.sync(SimulatorsService, () => Simulators.onThisMac(process.platform, process.env["HOME"]));

export const layer: Layer.Layer<never, never, Router.HostRouter | State.HostState | State.HostConfig | HostName.HostNameStore> =
  Layer.effectDiscard(addRoutes).pipe(Layer.provide(layerService));
