import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

// Our own tests. They start the real server as a child process, so they run one file at a time.
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    fileParallelism: false,
    hookTimeout: 120_000,
    testTimeout: 120_000,
    retry: 0,
  },
});
