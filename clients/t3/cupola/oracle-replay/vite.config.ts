import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

// Tests of the harness's own logic (diff, verdict, known differences, registry, observations).
// The replay itself runs against a real host: `./oracle-replay`, wired into clients/t3/check.sh.
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    hookTimeout: 30_000,
    testTimeout: 30_000,
    retry: 0,
  },
});
