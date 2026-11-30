import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

// The module's tests: each builds its own throwaway state (an in-memory database, a temporary folder).
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    hookTimeout: 30_000,
    testTimeout: 30_000,
    retry: 0,
  },
});
