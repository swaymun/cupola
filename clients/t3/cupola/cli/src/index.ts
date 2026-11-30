/**
 * Cupola's host command, `cupola` (src/main.ts): the supervisor and the commands around it. The
 * parts other packages and tests use are exported here.
 */
export * as Commands from "./commands.ts";
export * as HostLog from "./hostLog.ts";
export * as Logs from "./logs.ts";
export * as Pair from "./pair.ts";
export * as Paths from "./paths.ts";
export * as Process from "./process.ts";
export * as Service from "./service.ts";
export * as Supervisor from "./supervisor.ts";
export * as Tailscale from "./tailscale.ts";
