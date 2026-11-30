import { defineConfig } from "@playwright/test";

// Each test starts its own Chromium with the unpacked extension (see extension.ts), in new
// headless mode, so no display or xvfb is needed.
export default defineConfig({
  // Never beside someone's own Cupola: the pairing page would connect the test browser to it.
  globalSetup: "./defaultPortGuard.ts",
  testDir: ".",
  testMatch: "*.spec.ts",
  outputDir: "../../test-results",
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: [["list"]],
});
