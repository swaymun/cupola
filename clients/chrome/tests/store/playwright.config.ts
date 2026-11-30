import { defineConfig } from "@playwright/test";

// The Chrome Web Store images (store-images.spec.ts): not part of `test:browser`; run by
// clients/chrome/scripts/store-images.sh.
export default defineConfig({
  testDir: ".",
  testMatch: "store-images.spec.ts",
  outputDir: "../../test-results/store",
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 300_000,
  expect: { timeout: 20_000 },
  reporter: [["list"]],
});
