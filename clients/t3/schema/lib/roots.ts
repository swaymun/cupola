// What the phone reads and sends over T3's protocol: the roots the generator documents and ports to Swift.
// Each root is a wire shape (JSON as it crosses the socket), named by its Swift type without the `T3` prefix.
import { Contracts as C } from "./contracts.ts";

/**
 * `withRecordIdTable` schemas decode a parsed-JSON value and expand an optional `ids` table first. The
 * phone never sends `acceptCompactIds`, so it only sees the inner JSON codec (`.to`), which is what is
 * documented here.
 */
const withoutIdTable = (schema: any) => schema.to ?? schema;

export interface Root {
  readonly name: string;
  readonly schema: unknown;
  /** read: the server sends it; send: the phone sends it. */
  readonly direction: "read" | "send";
  /** Where it crosses the wire. */
  readonly via: string;
}

export const ROOTS: ReadonlyArray<Root> = [
  // Read
  { name: "ShellStreamItem", schema: C.OrchestrationV2ShellStreamItem, direction: "read", via: "orchestration.subscribeShell (stream item)" },
  { name: "ThreadStreamItem", schema: withoutIdTable(C.OrchestrationV2ThreadStreamItem), direction: "read", via: "orchestration.subscribeThread (stream item)" },
  { name: "ThreadProjection", schema: C.OrchestrationV2ThreadProjection, direction: "read", via: "orchestration.getThreadProjection" },
  { name: "ThreadBoundedSnapshot", schema: withoutIdTable(C.OrchestrationV2ThreadBoundedSnapshot), direction: "read", via: "HTTP thread snapshot fallback" },
  { name: "ThreadHistoryPage", schema: withoutIdTable(C.OrchestrationV2ThreadHistoryPage), direction: "read", via: "HTTP older history (historyCursor)" },
  { name: "ShellSnapshot", schema: C.OrchestrationV2ShellSnapshot, direction: "read", via: "HTTP shell snapshot fallback" },
  { name: "ArchivedShellSnapshot", schema: C.OrchestrationV2ArchivedShellSnapshot, direction: "read", via: "orchestration.getArchivedShellSnapshot" },
  { name: "OlderSettledThreadsPage", schema: C.OrchestrationV2OlderSettledThreadsPage, direction: "read", via: "orchestration.getOlderSettledThreads" },
  { name: "GetTurnItemResult", schema: C.OrchestrationV2GetTurnItemResult, direction: "read", via: "orchestration.getTurnItem" },
  { name: "DispatchCommandResult", schema: C.OrchestrationV2DispatchCommandResult, direction: "read", via: "orchestration.dispatchCommand" },
  { name: "ThreadLaunchResult", schema: C.OrchestrationV2ThreadLaunchResult, direction: "read", via: "orchestration.launchThread" },
  { name: "CommandOutputFrame", schema: C.OrchestrationV2CommandOutputFrame, direction: "read", via: "orchestration.subscribeCommandOutput (stream item)" },
  // The harnesses and models a new chat can pick from (ACP registry agents included), and their status.
  { name: "ServerConfig", schema: C.ServerConfig, direction: "read", via: "server.getConfig" },
  { name: "ServerConfigStreamEvent", schema: C.ServerConfigStreamEvent, direction: "read", via: "subscribeServerConfig (stream item)" },
  // Send
  { name: "Command", schema: C.OrchestrationV2Command, direction: "send", via: "orchestration.dispatchCommand" },
  { name: "ThreadLaunchInput", schema: C.OrchestrationV2ThreadLaunchInput, direction: "send", via: "orchestration.launchThread" },
  { name: "SubscribeShellInput", schema: C.OrchestrationV2SubscribeShellInput, direction: "send", via: "orchestration.subscribeShell" },
  { name: "SubscribeThreadInput", schema: C.OrchestrationV2SubscribeThreadInput, direction: "send", via: "orchestration.subscribeThread" },
  { name: "GetThreadProjectionInput", schema: C.OrchestrationV2GetThreadProjectionInput, direction: "send", via: "orchestration.getThreadProjection" },
  { name: "GetOlderSettledThreadsInput", schema: C.OrchestrationV2GetOlderSettledThreadsInput, direction: "send", via: "orchestration.getOlderSettledThreads" },
  { name: "GetTurnItemInput", schema: C.OrchestrationV2GetTurnItemInput, direction: "send", via: "orchestration.getTurnItem" },
  { name: "SubscribeCommandOutputInput", schema: C.OrchestrationV2SubscribeCommandOutputInput, direction: "send", via: "orchestration.subscribeCommandOutput" },
];

for (const root of ROOTS) {
  if (root.schema === undefined) throw new Error(`T3 contracts no longer export the schema for root ${root.name}`);
}
