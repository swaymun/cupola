import { describe, expect, it } from "vite-plus/test";

import { applyCupolaEnvironment, FORCED, PASSED_THROUGH } from "../src/environment.ts";

describe("applyCupolaEnvironment", () => {
  it("removes every upstream switch that could turn on cloud, relay, sign-in or telemetry", () => {
    const env = applyCupolaEnvironment({
      PATH: "/usr/bin",
      HOME: "/home/someone",
      T3CODE_RELAY_URL: "https://relay.example.test",
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_x",
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "client",
      T3CODE_HOSTED_APP_URL: "https://app.example.test",
      T3CODE_POSTHOG_KEY: "phc_x",
      T3CODE_POSTHOG_HOST: "https://ingest.example.test",
      T3CODE_OTLP_TRACES_URL: "https://otlp.example.test/v1/traces",
      T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://otlp.example.test",
      T3CODE_TAILSCALE_SERVE: "true",
      T3CODE_LAN: "true",
      T3CODE_HOST: "0.0.0.0",
      T3CODE_MODE: "web",
      T3CODE_HOME: "/somewhere/else",
      T3CODE_BOOTSTRAP_FD: "9",
      T3CODE_DEV_AUTH_TOKEN: "x".repeat(40),
      T3CODE_SOMETHING_ADDED_LATER: "1",
      OTEL_EXPORTER_OTLP_ENDPOINT: "https://otlp.example.test",
      VITE_DEV_SERVER_URL: "http://localhost:5173",
    });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/someone", ...FORCED });
  });

  it("forces telemetry off even when the caller turned it on", () => {
    const env = applyCupolaEnvironment({
      T3CODE_TELEMETRY_ENABLED: "true",
      T3CODE_OTEL_SDK_DISABLED: "false",
    });
    expect(env.T3CODE_TELEMETRY_ENABLED).toBe("false");
    expect(env.T3CODE_OTEL_SDK_DISABLED).toBe("true");
  });

  it("keeps the diagnostic switches", () => {
    const given = Object.fromEntries(PASSED_THROUGH.map((name) => [name, "kept"]));
    expect(applyCupolaEnvironment({ ...given })).toEqual({ ...given, ...FORCED });
  });
});
