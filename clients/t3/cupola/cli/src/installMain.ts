#!/usr/bin/env node
/** `lib/install.mjs` in a Linux release: the installer install.sh runs (src/install.ts). */
import { main } from "./install.ts";
import { CliError } from "./paths.ts";

try {
  process.exitCode = await main(process.argv.slice(2), process.env);
} catch (error) {
  process.stderr.write(`install: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = error instanceof CliError ? error.exitCode : 1;
}
