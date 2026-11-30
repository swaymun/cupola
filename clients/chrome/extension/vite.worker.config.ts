// The service worker: one ES module file, no code splitting, no DOM.
import { defineConfig } from "vite";

import { extensionDir, outDir } from "./build/paths.ts";

export default defineConfig({
  root: extensionDir,
  publicDir: false,
  build: {
    outDir,
    emptyOutDir: false,
    sourcemap: false,
    target: "esnext",
    lib: {
      entry: `${extensionDir}/src/worker/main.ts`,
      formats: ["es"],
      fileName: () => "worker.js",
    },
    rolldownOptions: {
      output: { codeSplitting: false },
    },
  },
});
