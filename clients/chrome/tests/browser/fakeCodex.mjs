// Test code: a stand-in `codex` for a throwaway host, so T3's own Codex probe
// (upstream/apps/server/src/provider/CodexProvider.ts) reads usage limits the way it reads a real
// Codex's: `codex --version`, then `codex app-server` over JSON lines with `initialize`,
// `account/read`, `config/read`, `model/list`, `skills/list` and `account/rateLimits/read`.
// It signs in to nothing, runs no model and starts no turn (`thread/*` and `turn/*` are refused).
import * as NodeReadline from "node:readline";

if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.200.0\n");
  process.exit(0);
}

const nowSeconds = Math.floor(Date.now() / 1000);
const answers = {
  initialize: {
    userAgent: "codex_cli_rs/0.200.0",
    codexHome: process.env.CODEX_HOME || `${process.env.HOME}/.codex`,
    platformFamily: "unix",
    platformOs: process.platform === "darwin" ? "macos" : "linux",
  },
  "account/read": {
    account: { type: "chatgpt", email: "owner@example.com", planType: "pro" },
    requiresOpenaiAuth: true,
  },
  "config/read": { config: {}, origins: {} },
  "model/list": { data: [] },
  "skills/list": { data: [] },
  "account/rateLimits/read": {
    rateLimits: {
      limitId: "codex",
      planType: "pro",
      primary: { usedPercent: 27, windowDurationMins: 300, resetsAt: nowSeconds + 2 * 3600 },
      secondary: { usedPercent: 41, windowDurationMins: 10080, resetsAt: nowSeconds + 3 * 86400 },
    },
    rateLimitsByLimitId: null,
  },
};

const write = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined || message.method === undefined) return;
  const result = answers[message.method];
  if (result === undefined) write({ id: message.id, error: { code: -32601, message: `${message.method} is not offered by this stand-in` } });
  else write({ id: message.id, result });
});
