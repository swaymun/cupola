// computer-sessions, computer-signaling, computer-screens, computer-dock: a paired device views
// and controls the computer through a scripted helper (fake-helper.py) that captures nothing.
import * as FS from "node:fs";
import * as Path from "node:path";

import type { Connection, Paired } from "../device.ts";
import { eventually } from "../host.ts";
import { scenario, type Scenario } from "../scenario.ts";

export const HELPER: Scenario["host"] = {
  files: { "bin/oracle-computer-helper": FS.readFileSync(Path.join(import.meta.dirname, "fake-helper.py"), "utf8") },
  env: { WONDER_COMPUTER_USE_ENABLED: "1", WONDER_COMPUTER_USE_BIN: "{root}/bin/oracle-computer-helper" },
};
const HOST_VIEW = "wonder-host-view";
const NOBODY = "00000000-0000-4000-8000-000000000000";
const SOURCE = "display:1";

interface Session {
  readonly id: string;
  readonly binding: { generation: number; conversationId: string; hostInstallationId: string };
}

/** Starts a view of the whole computer and returns once the helper's offer is waiting. */
async function startView(root: string, sealed: Connection, paired: Paired, clientRequestId: string): Promise<Session> {
  const binding = { generation: 1, conversationId: HOST_VIEW, hostInstallationId: paired.hostInstallationId };
  const created = await sealed.http("POST", "/api/v1/computer/sessions", {
    clientRequestId,
    conversationId: HOST_VIEW,
    hostInstallationId: paired.hostInstallationId,
  });
  const id = (created.json as { id: string }).id;
  if (created.status !== 201) throw new Error(`session: ${created.status} ${created.text}`);
  // The helper has answered nothing yet (fake-helper.py waits for this file), so the answer
  // above is always the one given before the helper's capabilities are known.
  FS.writeFileSync(Path.join(root, "bin", "oracle-helper-go"), "");
  // The helper answers on its own clock: wait for its offer without recording the polls.
  await eventually("the helper's offer", async () => {
    const poll = await sealed.http("POST", `/api/v1/computer/sessions/${id}/signaling`, { ...binding, cursor: 0 }, { barrier: true });
    const answer = poll.json as { offer?: unknown; candidates?: unknown[] } | null;
    return answer?.offer != null && (answer.candidates?.length ?? 0) > 0;
  });
  return { id, binding };
}

/** Answers the offer and returns once the view is live. */
async function goLive(sealed: Connection, session: Session): Promise<{ geometryRevision: number }> {
  const base = `/api/v1/computer/sessions/${session.id}`;
  const poll = await sealed.http("POST", `${base}/signaling`, { ...session.binding, cursor: 0 });
  const peerRevision = (poll.json as { peerRevision: string }).peerRevision;
  await sealed.http("POST", `${base}/signaling/answer`, { ...session.binding, peerRevision, type: "answer", sdp: "v=0\r\na=oracle-answer\r\n" });
  await sealed.http("POST", `${base}/signaling/candidate`, {
    ...session.binding,
    peerRevision,
    sequence: 1,
    candidate: "candidate:2 1 udp 2122260223 192.0.2.20 54322 typ host",
    sdpMid: "0",
    sdpMLineIndex: 0,
    usernameFragment: "orcl",
  });
  const live = await eventually("the view to be live", async () => {
    const read = await sealed.http("GET", base, undefined, { barrier: true });
    const state = read.json as { state?: string; geometryRevision?: number } | null;
    return state?.state === "live" ? state : null;
  });
  return { geometryRevision: live.geometryRevision ?? 1 };
}

scenario(
  "computer-sessions",
  "view-and-control",
  async ({ host, device }) => {
    const { paired, sealed } = await device();
    const sessions = "/api/v1/computer/sessions";
    await sealed.http("POST", sessions, { clientRequestId: "r0", conversationId: HOST_VIEW, hostInstallationId: NOBODY });
    await sealed.http("POST", sessions, { clientRequestId: "r0", conversationId: NOBODY, hostInstallationId: paired.hostInstallationId });
    await sealed.http("POST", sessions, { conversationId: HOST_VIEW });
    await host.owner("POST", sessions, { clientRequestId: "r0", conversationId: HOST_VIEW, hostInstallationId: paired.hostInstallationId });
    const session = await startView(host.root, sealed, paired, "r1");
    const base = `${sessions}/${session.id}`;
    await sealed.http("GET", base);
    // Control needs a live view.
    await sealed.http("POST", `${base}/control/acquire`, { clientRequestId: "c0", generation: 1, geometryRevision: 1, sourceId: SOURCE });
    const { geometryRevision } = await goLive(sealed, session);
    await sealed.http("GET", base);
    await sealed.http("GET", `${base}?generation=1`);
    await sealed.http("GET", `${base}?generation=2`);
    await sealed.http("POST", `${base}/quality`, { generation: 1, videoQuality: "high", videoMaxFramesPerSecond: 30 });
    await sealed.http("POST", `${base}/quality`, { generation: 1, videoQuality: "auto", videoMaxHeight: 1080 });
    await sealed.http("POST", `${base}/quality`, { generation: 1, videoQuality: "standard", videoMaxFramesPerSecond: 500 });
    await sealed.http("POST", `${base}/quality`, { generation: 1, videoQuality: "ultra" });
    await sealed.http("POST", `${base}/admission`, { generation: 1, role: "viewer" });
    const acquired = await sealed.http("POST", `${base}/control/acquire`, { clientRequestId: "c1", generation: 1, geometryRevision, sourceId: SOURCE });
    const leaseId = (acquired.json as { lease?: { id?: string } }).lease?.id ?? "no-lease";
    const lease = { leaseId, generation: 1, geometryRevision, sourceId: SOURCE };
    await sealed.http("POST", `${base}/control/acquire`, { clientRequestId: "c1", generation: 1, geometryRevision, sourceId: SOURCE });
    await sealed.http("POST", `${base}/control/heartbeat`, lease);
    await sealed.http("POST", `${base}/control/input`, {
      ...lease,
      sequence: 1,
      actions: [
        { type: "pointer", x: 0.5, y: 0.5, phase: "move" },
        { type: "pointer", x: 0.5, y: 0.5, phase: "down", button: "left" },
        { type: "pointer", x: 0.5, y: 0.5, phase: "up", button: "left" },
      ],
    });
    await sealed.http("POST", `${base}/control/input`, {
      ...lease,
      sequence: 2,
      actions: [
        { type: "text", text: "hello" },
        { type: "key", key: "Enter", phase: "press", modifiers: 0 },
        { type: "scroll", deltaX: 0, deltaY: -120 },
      ],
    });
    // Out of order, out of range and with another lease.
    await sealed.http("POST", `${base}/control/input`, { ...lease, sequence: 7, actions: [{ type: "text", text: "late" }] });
    await sealed.http("POST", `${base}/control/input`, { ...lease, sequence: 3, actions: [{ type: "pointer", x: 2, y: 0.5, phase: "move" }] });
    await sealed.http("POST", `${base}/control/heartbeat`, { ...lease, leaseId: NOBODY });
    await sealed.http("POST", `${base}/control/resume`, lease);
    await sealed.http("GET", "/api/v1/computer/takeover-requests");
    await sealed.http("POST", `/api/v1/computer/takeover-requests/${NOBODY}/decline`);
    await sealed.http("POST", `${base}/control/release`, lease);
    await sealed.http("POST", `${base}/control/release`, lease);
    await sealed.http("POST", `${base}/control/heartbeat`, lease);
    // A second device does not see the first one's view.
    const other = await device({ label: "Second phone", model: "iPhone17,1" });
    await other.sealed.http("GET", base);
    await other.sealed.http("DELETE", base);
    await sealed.http("DELETE", `${base}?generation=1`);
    await sealed.http("GET", base);
    await sealed.http("DELETE", base);
    await sealed.http("GET", `${sessions}/${NOBODY}`);
  },
  HELPER,
);

scenario(
  "computer-signaling",
  "offer-answer-close",
  async ({ host, device }) => {
    const { paired, sealed } = await device();
    const session = await startView(host.root, sealed, paired, "r1");
    const base = `/api/v1/computer/sessions/${session.id}/signaling`;
    const poll = await sealed.http("POST", base, { ...session.binding, cursor: 0 });
    const answer = poll.json as { peerRevision: string; nextCursor?: number };
    const peer = { ...session.binding, peerRevision: answer.peerRevision };
    await sealed.http("POST", base, { ...session.binding, cursor: answer.nextCursor ?? 1 });
    // Bindings that do not match the view.
    await sealed.http("POST", base, { ...session.binding, generation: 2, cursor: 0 });
    await sealed.http("POST", base, { ...session.binding, conversationId: NOBODY, cursor: 0 });
    await sealed.http("POST", base, { ...session.binding, hostInstallationId: NOBODY, cursor: 0 });
    await sealed.http("POST", `/api/v1/computer/sessions/${NOBODY}/signaling`, { ...session.binding, cursor: 0 });
    await host.owner("POST", base, { ...session.binding, cursor: 0 });
    // Answers and candidates the host refuses, then the ones it takes.
    await sealed.http("POST", `${base}/answer`, { ...peer, type: "answer", sdp: "not sdp" });
    await sealed.http("POST", `${base}/answer`, { ...peer, peerRevision: "p9", type: "answer", sdp: "v=0\r\na=oracle-answer\r\n" });
    await sealed.http("POST", `${base}/answer`, { ...peer, type: "offer", sdp: "v=0\r\na=oracle-answer\r\n" });
    await sealed.http("POST", `${base}/candidate`, { ...peer, sequence: 1, candidate: "not a candidate", sdpMid: "0", sdpMLineIndex: 0 });
    await sealed.http("POST", `${base}/candidate`, { ...peer, sequence: 0, candidate: "candidate:2 1 udp 1 192.0.2.20 54322 typ host", sdpMid: "0", sdpMLineIndex: 0 });
    await goLive(sealed, session);
    await sealed.http("POST", base, { ...peer, cursor: 0 });
    await sealed.http("POST", `${base}/candidate`, { ...peer, sequence: 2, candidate: "candidate:3 1 udp 1 192.0.2.30 54323 typ host", sdpMid: "0", sdpMLineIndex: 0, usernameFragment: "orcl" });
    await sealed.http("POST", `${base}/answer`, { ...peer, type: "answer", sdp: "v=0\r\na=oracle-answer\r\n" });
    await sealed.http("POST", `${base}/close`, { ...peer, reason: "viewer_left" });
    await sealed.http("POST", `${base}/close`, { ...peer, reason: "viewer_left" });
    await sealed.http("POST", base, { ...session.binding, cursor: 0 });
    await sealed.http("GET", `/api/v1/computer/sessions/${session.id}`);
    await sealed.http("DELETE", `/api/v1/computer/sessions/${session.id}`);
  },
  HELPER,
);

scenario(
  "computer-screens",
  "sources-and-streams",
  async ({ host, device }) => {
    const { sealed } = await device();
    await sealed.http("GET", "/api/v1/computer/sources/windows");
    await sealed.http("GET", "/api/v1/computer/sources/windows?apps=org.oracle.Files,org.oracle.Editor");
    await sealed.http("GET", "/api/v1/computer/sources/windows?apps=org.oracle.Files,org.oracle.Editor");
    await sealed.http("GET", "/api/v1/computer/sources/windows?apps=bad%20id");
    await sealed.http("GET", "/api/v1/computer/sources/windows?apps=a,b,c,d,e,f,g,h,i");
    await sealed.http("GET", "/api/v1/computer/sources/windows?macDialogs=true");
    await sealed.http("POST", "/api/v1/computer/sources/windows/browser-permission");
    await host.owner("GET", "/api/v1/computer/sources/windows");
    // Streams an agent shares with the phone: none on a host with no agent.
    await sealed.http("GET", "/api/v1/computer/streams");
    await sealed.http("POST", `/api/v1/computer/streams/${NOBODY}/allow`);
    await sealed.http("POST", `/api/v1/computer/streams/${NOBODY}/decline`);
    await sealed.http("POST", `/api/v1/computer/streams/${NOBODY}/stop`);
    await sealed.http("GET", `/api/v1/computer/streams/${NOBODY}/frame`);
    await sealed.http("GET", `/api/v1/computer/streams/${NOBODY}/frame?after=3`);
    await host.owner("GET", "/api/v1/computer/streams");
  },
  HELPER,
);

scenario(
  "computer-screens",
  "computer-use-off",
  async ({ host, device }) => {
    // The same reads on a host whose owner has not turned computer viewing on.
    const { paired, sealed } = await device();
    await sealed.http("GET", "/api/v1/computer/sources/windows?apps=org.oracle.Files");
    await sealed.http("GET", "/api/v1/computer/dock");
    await sealed.http("GET", "/api/v1/computer/apps");
    await sealed.http("GET", "/api/v1/computer/streams");
    await sealed.http("POST", "/api/v1/computer/sessions", { clientRequestId: "r1", conversationId: HOST_VIEW, hostInstallationId: paired.hostInstallationId });
    await host.owner("GET", "/api/v1/runtime/capabilities");
    await host.owner("GET", "/api/v1/host/status");
  },
);

scenario(
  "computer-dock",
  "dock-and-open",
  async ({ host, device }) => {
    const { paired, sealed } = await device();
    await sealed.http("GET", "/api/v1/computer/dock");
    await sealed.http("GET", "/api/v1/computer/apps");
    await sealed.http("GET", "/api/v1/computer/apps/icon?id=org.oracle.Files");
    await sealed.http("GET", "/api/v1/computer/apps/icon?id=bad%20id");
    await sealed.http("GET", "/api/v1/computer/apps/icon");
    await host.owner("GET", "/api/v1/computer/dock");
    const session = await startView(host.root, sealed, paired, "r1");
    const base = `/api/v1/computer/sessions/${session.id}`;
    // Opening an app needs control of a live view.
    await sealed.http("POST", `${base}/apps/open`, { ...session.binding, bundleId: "org.oracle.Files" });
    const { geometryRevision } = await goLive(sealed, session);
    const acquired = await sealed.http("POST", `${base}/control/acquire`, { clientRequestId: "c1", generation: 1, geometryRevision, sourceId: SOURCE });
    const leaseId = (acquired.json as { lease?: { id?: string } }).lease?.id ?? "no-lease";
    const open = { ...session.binding, leaseId, geometryRevision, sourceId: SOURCE };
    await sealed.http("POST", `${base}/apps/open`, { ...open, bundleId: "org.oracle.Files" });
    await sealed.http("POST", `${base}/apps/open`, { ...open, bundleId: "org.oracle.Editor" });
    await sealed.http("POST", `${base}/apps/open`, { ...open, bundleId: "org.oracle.Unknown" });
    await sealed.http("POST", `${base}/apps/open`, { ...open, bundleId: "bad id" });
    await sealed.http("GET", "/api/v1/computer/dock");
    await sealed.http("DELETE", base);
  },
  HELPER,
);
