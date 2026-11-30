import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

// The upgrade's tests copy a fixture Rust store into a throwaway directory; the migration's tests build their
// own old store (tests/build-old-store.ts) and a throwaway T3 database. A killed run is a child process.
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    hookTimeout: 120_000,
    testTimeout: 120_000,
    retry: 0,
  },
});
