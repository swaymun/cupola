import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

// The store's tests: each builds its own database (in memory, or a file in a throwaway directory).
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    hookTimeout: 30_000,
    testTimeout: 30_000,
    retry: 0,
  },
});
