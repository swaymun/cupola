/**
 * The environment Cupola's server runs T3's code in.
 *
 * T3's server reads its switches from `T3CODE_*` variables when its modules load. Cupola does not
 * use T3's hosted relay, sign-in, cloud or telemetry, so every variable that could turn one of them
 * on is removed and the two off switches are set, before any upstream module is imported
 * (main.ts imports upstream dynamically, after this runs).
 */

/** Diagnostics a developer may still set from outside. Everything else named T3CODE_* is dropped. */
export const PASSED_THROUGH: ReadonlyArray<string> = [
  "T3CODE_LOG_LEVEL",
  "T3CODE_LOG_WS_EVENTS",
  "T3CODE_TRACE_MIN_LEVEL",
  "T3CODE_TRACE_TIMING_ENABLED",
  "T3CODE_TRACE_FILE",
  "T3CODE_TRACE_MAX_BYTES",
  "T3CODE_TRACE_MAX_FILES",
  "T3CODE_TRACE_BATCH_WINDOW_MS",
];

/** Set on every start, whatever the caller's environment says. */
export const FORCED: Readonly<Record<string, string>> = {
  // No product analytics (PostHog) and no OpenTelemetry export.
  T3CODE_TELEMETRY_ENABLED: "false",
  T3CODE_OTEL_SDK_DISABLED: "true",
};

/**
 * Removes every `T3CODE_*` variable except PASSED_THROUGH, the dev-server address T3 would proxy
 * to, and the standard OpenTelemetry endpoint variables; then applies FORCED. Mutates and returns
 * `env`. With no relay address and no sign-in keys, upstream's `hasCloudPublicConfig` is false:
 * T3 Connect, the hosted relay and hosted pairing stay off.
 */
export function applyCupolaEnvironment(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  for (const name of Object.keys(env)) {
    const upstreamSwitch = name.startsWith("T3CODE_") && !PASSED_THROUGH.includes(name);
    const exporter = name.startsWith("OTEL_EXPORTER_") || name === "VITE_DEV_SERVER_URL";
    if (upstreamSwitch || exporter) delete env[name];
  }
  Object.assign(env, FORCED);
  return env;
}
