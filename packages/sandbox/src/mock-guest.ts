// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import type net from "node:net";
import type * as VsockProtocol from "./vsock-protocol.ts";
import { GUEST_INIT_PROTOCOL, VSOCK_CONTROL_PORT } from "./vsock-transport.ts";
export interface MockFirecrackerBehavior {
  firecrackerVersion?: string;
  chromeDigest: string;
  engineVersion?: string;
  vmgenidForkCountOnSnapshot?: number;
  crngReseededOnSnapshot?: boolean;
  nicCount?: number;
  chromePageCacheWarm?: boolean;
  corruptBoundNonce?: boolean;
  corruptEngineDigest?: string;
  echoImageDigestAsEngineDigest?: boolean;
  chromeReady?: boolean;
  preattachBlankTarget?: boolean;
  failPreattachedSession?: boolean;
  dropControlOnNavigate?: boolean;
  /** Emulates a guest that predates `PREWARM` and clock sync (no `prewarmCapable` / `clockSynced`). */
  legacyGuest?: boolean;
  /** Chrome fails to launch on `PREWARM`. */
  failPrewarm?: boolean;
  /** Number of initial killAndReap() calls that report `{ exited: false }` before confirming exit. */
  refuseExitCount?: number;
  /** Optional delay (ms) on PUT /actions (InstanceStart) to test concurrent ready()/end() interleavings. */
  startInstanceDelayMs?: number;
  /** Callback fired every time killAndReap() is invoked on a mock VMM. */
  onKillAndReap?: (instance: MockFirecrackerInstance, callNumber: number) => void;
  onApiCall?: (method: string, path: string, body: unknown) => void;
  onVmmCreated?: (instance: MockFirecrackerInstance) => void;
}

export interface MockFirecrackerInstance {
  readonly id: string;
  readonly pid: number;
  readonly apiSocketPath: string;
  readonly vsockUdsPath: string;
  readonly workDir: string;
  readonly apiCalls: Array<{ method: string; path: string; body: unknown }>;
  readonly cdpMethods: string[];
  readonly cdpCalls: Array<{ id: number; method: string; sessionId?: string }>;
  state: "Not started" | "Running" | "Paused";
  lastBind?: VsockProtocol.GuestBindRequest;
  readonly prewarms: VsockProtocol.GuestPrewarmRequest[];
  /** Absolute host path of the vsock UDS the guest is reachable on. */
  readonly activeVsockPath: string;
  closeControlSockets(): void;
  sendHttpOverEgressUds(targetUrl: string): Promise<{ statusCode: number; body: string }>;
}
/** Chrome page targets and flat CDP sessions. */
interface MockTabs {
  /** targetId -> url */
  targets: Record<string, string>;
  /** sessionId -> targetId */
  sessions: Record<string, string>;
  /** Sessions of closed targets: CDP rejects them like real Chrome does. */
  gone: string[];
  targetCount: number;
  sessionCount: number;
}
export interface MockGuest {
  behavior: MockFirecrackerBehavior;
  pid: number;
  engineVersion: string;
  cdpMethods: string[];
  cdpCalls: MockFirecrackerInstance["cdpCalls"];
  prewarms: VsockProtocol.GuestPrewarmRequest[];
  controlSockets: Set<net.Socket>;
  tabs: MockTabs;
  vmState: MockFirecrackerInstance["state"];
  activeVsockPath: string;
  configuredUdsPath: string;
  lastBind?: VsockProtocol.GuestBindRequest;
  snapshotRestored: boolean;
  warmChromeBootArg: boolean;
  configuredNicCount: number;
  currentUrl: string;
}
function emitNavigation(
  targetUrl: string,
  sessionId: string | undefined,
  reply: (result: Record<string, unknown>) => void,
  emit: (method: string, params: Record<string, unknown>, sessionId?: string) => void,
) {
  reply({ frameId: "frame-main" });
  emit(
    "Network.requestWillBeSent",
    {
      requestId: "req-doc-1",
      type: "Document",
      request: { url: targetUrl, method: "GET", headers: {} },
    },
    sessionId,
  );
  emit(
    "Network.responseReceived",
    {
      requestId: "req-doc-1",
      response: { status: 200, headers: { "content-type": "text/html" }, mimeType: "text/html" },
    },
    sessionId,
  );
  emit("Network.loadingFinished", { requestId: "req-doc-1", encodedDataLength: 128 }, sessionId);
  emit("Page.loadEventFired", { timestamp: Date.now() / 1000 }, sessionId);
}
function dispatchMockCdp(
  line: string,
  guest: MockGuest,
  socket: net.Socket,
  sendLine: (line: string) => void,
) {
  const { behavior, cdpMethods, cdpCalls, tabs, engineVersion } = guest;
  // Bounded Quiet CDP framing over vsock port 5001
  const msg = JSON.parse(line) as {
    id?: number;
    method?: string;
    params?: Record<string, unknown>;
    sessionId?: string;
  };
  if (typeof msg.id !== "number" || !msg.method) return;
  cdpMethods.push(msg.method);
  cdpCalls.push({
    id: msg.id,
    method: msg.method,
    ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
  });
  if (
    (behavior.failPreattachedSession && msg.sessionId === "preattached-session-1") ||
    (msg.sessionId !== undefined && tabs.gone.includes(msg.sessionId))
  ) {
    sendLine(
      JSON.stringify({
        id: msg.id,
        error: { code: -32001, message: "Session with given id not found." },
      }),
    );
    return;
  }

  const reply = (result: Record<string, unknown>) => {
    sendLine(JSON.stringify({ id: msg.id, result }));
  };
  const emit = (method: string, params: Record<string, unknown>, sessionId?: string) => {
    sendLine(JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) }));
  };

  const fail = (message: string) =>
    sendLine(JSON.stringify({ id: msg.id, error: { code: -32602, message } }));
  const targetInfo = (targetId: string) => ({
    targetId,
    type: "page",
    title: "",
    url: tabs.targets[targetId] ?? "about:blank",
    attached: true,
    browserContextId: "mock-context-1",
  });
  switch (msg.method) {
    case "Target.createTarget": {
      tabs.targetCount += 1;
      const targetId = `target-${tabs.targetCount}`;
      tabs.targets[targetId] = String(msg.params?.url ?? "about:blank");
      reply({ targetId });
      break;
    }
    case "Target.attachToTarget": {
      const targetId = String(msg.params?.targetId ?? "");
      if (!(targetId in tabs.targets)) return fail("No target with given id found");
      tabs.sessionCount += 1;
      const sessionId = `session-${tabs.sessionCount}`;
      tabs.sessions[sessionId] = targetId;
      reply({ sessionId });
      break;
    }
    case "Target.getTargetInfo": {
      const targetId =
        typeof msg.params?.targetId === "string"
          ? msg.params.targetId
          : msg.sessionId
            ? tabs.sessions[msg.sessionId]
            : undefined;
      if (!targetId || !(targetId in tabs.targets)) return fail("No target with given id found");
      reply({ targetInfo: targetInfo(targetId) });
      break;
    }
    case "Target.getTargets":
      reply({ targetInfos: Object.keys(tabs.targets).map(targetInfo) });
      break;
    case "Target.closeTarget": {
      const targetId = String(msg.params?.targetId ?? "");
      delete tabs.targets[targetId];
      for (const [sid, tid] of Object.entries(tabs.sessions)) {
        if (tid !== targetId) continue;
        delete tabs.sessions[sid];
        tabs.gone.push(sid);
      }
      reply({ success: true });
      break;
    }
    case "Page.enable":
    case "Network.enable":
    case "Fetch.enable":
      reply({});
      break;
    case "Page.getFrameTree":
      reply({ frameTree: { frame: { id: "frame-main" } } });
      break;
    case "Page.createIsolatedWorld":
      reply({ executionContextId: 7 });
      break;
    case "Page.navigate": {
      if (behavior.dropControlOnNavigate) {
        socket.destroy();
        return;
      }
      const targetUrl = String(msg.params?.url ?? "about:blank");
      guest.currentUrl = targetUrl;
      emitNavigation(targetUrl, msg.sessionId, reply, emit);
      break;
    }
    case "Runtime.evaluate": {
      const expr = String(msg.params?.expression ?? "");
      let val: unknown = "ok";
      if (expr.includes("navigator.userAgent")) {
        val = {
          userAgent: `Mozilla/5.0 (X11; Linux x86_64) Chrome/${engineVersion}`,
          locale: "en-US",
          timeZone: "UTC",
        };
      } else if (expr.includes("location.href")) {
        val = guest.currentUrl;
      } else if (expr.includes("querySelector")) {
        val = "mock-microvm-dom-ok";
      }
      reply({ result: { type: typeof val, value: val } });
      break;
    }
    case "Page.captureScreenshot":
      reply({ data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64") });
      break;
    default:
      reply({});
      break;
  }
}
export function attachMockControl(socket: net.Socket, guest: MockGuest) {
  const { behavior, pid, controlSockets, prewarms, tabs, engineVersion } = guest;
  controlSockets.add(socket);
  socket.once("close", () => controlSockets.delete(socket));
  socket.on("error", () => {});

  let buf: Buffer = Buffer.alloc(0);
  let stage: "await_connect" | "await_bind" | "cdp" = "await_connect";

  const sendLine = (line: string) => {
    if (!socket.destroyed) socket.write(`${line}\n`);
  };

  const handleLine = (line: string) => {
    if (stage === "await_connect") {
      if (line === `CONNECT ${VSOCK_CONTROL_PORT}`) {
        sendLine(`OK ${10_000 + (pid % 1000)}`);
        const forkCount = guest.snapshotRestored ? (behavior.vmgenidForkCountOnSnapshot ?? 1) : 0;
        const crngReseeded = guest.snapshotRestored ? (behavior.crngReseededOnSnapshot ?? true) : true;
        const readyMsg: VsockProtocol.GuestReadyMessage = {
          type: "GUEST_READY",
          protocol: GUEST_INIT_PROTOCOL,
          state: "UNBOUND",
          vmgenidForkCount: forkCount,
          crngReseeded,
          nicCount: behavior.nicCount ?? guest.configuredNicCount,
          chromePageCacheWarm: behavior.chromePageCacheWarm ?? guest.snapshotRestored,
          chromePrewarmed: guest.warmChromeBootArg,
          preattachedReady: guest.warmChromeBootArg && behavior.preattachBlankTarget !== false,
          ...(behavior.legacyGuest ? {} : { prewarmCapable: true }),
        };
        sendLine(JSON.stringify(readyMsg));
        stage = "await_bind";
      } else {
        socket.destroy();
      }
      return;
    }

    if (stage === "await_bind") {
      const forkCount = guest.snapshotRestored ? (behavior.vmgenidForkCountOnSnapshot ?? 1) : 0;
      const crngReseeded = guest.snapshotRestored ? (behavior.crngReseededOnSnapshot ?? true) : true;
      const frame = JSON.parse(line) as VsockProtocol.GuestBindRequest | VsockProtocol.GuestPrewarmRequest;
      const clock = (hostTimeMs: number) =>
        behavior.legacyGuest ? {} : { clockSynced: hostTimeMs > 0, clockSkewMs: Date.now() - hostTimeMs };
      if (frame.type === "PREWARM") {
        prewarms.push(frame);
        const chromeReady = crngReseeded && !behavior.failPrewarm;
        guest.warmChromeBootArg = chromeReady;
        const reply: VsockProtocol.GuestPrewarmedReceipt = {
          type: "PREWARMED",
          protocol: GUEST_INIT_PROTOCOL,
          vmgenidForkCount: forkCount,
          crngReseeded,
          chromeReady,
          preattachedReady: chromeReady && behavior.preattachBlankTarget !== false,
          ...clock(frame.hostTimeMs),
        };
        sendLine(JSON.stringify(reply));
        return;
      }
      const bindReq = frame;
      guest.lastBind = bindReq;
      const bound: VsockProtocol.GuestBoundReceipt = {
        type: "BOUND",
        protocol: GUEST_INIT_PROTOCOL,
        leaseId: bindReq.leaseId,
        generation: bindReq.generation,
        nonce: behavior.corruptBoundNonce ? "tampered-nonce" : bindReq.nonce,
        imageDigest: bindReq.imageDigest,
        engineDigest: behavior.echoImageDigestAsEngineDigest
          ? bindReq.imageDigest
          : (behavior.corruptEngineDigest ?? behavior.chromeDigest),
        engineVersion,
        runtimeInstanceId: `rt-${randomUUID().slice(0, 12)}`,
        vmgenidForkCount: forkCount,
        crngReseeded,
        nicCount: behavior.nicCount ?? guest.configuredNicCount,
        chromeReady: behavior.chromeReady ?? true,
        chromePrewarmed: guest.warmChromeBootArg,
        chromePid: pid + 100,
        ...clock(bindReq.hostTimeMs),
        ...(guest.warmChromeBootArg && behavior.preattachBlankTarget !== false
          ? {
              preattachedTargetId: "preattached-target-1",
              preattachedSessionId: "preattached-session-1",
            }
          : {}),
      };
      sendLine(JSON.stringify(bound));
      if (bound.preattachedTargetId && bound.preattachedSessionId) {
        tabs.targets[bound.preattachedTargetId] = "about:blank";
        tabs.sessions[bound.preattachedSessionId] = bound.preattachedTargetId;
      }
      stage = "cdp";
      return;
    }

    dispatchMockCdp(line, guest, socket, sendLine);
  };

  socket.on("data", (chunk: Buffer) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    let nl = buf.indexOf(0x0a);
    while (nl !== -1) {
      const line = buf.subarray(0, nl).toString("utf8").replace(/\r$/, "");
      buf = buf.subarray(nl + 1);
      if (line.length > 0) handleLine(line);
      nl = buf.indexOf(0x0a);
    }
  });
}
