import { debuglog } from "node:util";
import { type BoundedWsAdapter, type CdpGateway, createBoundedWsSocket } from "@belljar/bridge";
import { WIRE_LIMITS, WS_CLOSE_CODES } from "@belljar/contracts";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import type { DaemonLeaseManager } from "./leases.ts";

export interface DaemonWsData {
  readonly gateway: CdpGateway;
}

/** Commands dispatched at once per socket before the rest wait for a reply or for the starve window. */
const MAX_WS_CONCURRENT_DISPATCH = 8;
/** With every slot held by commands that have not replied (in-page waits), one more starts per window. */
const STARVED_DISPATCH_MS = 20;
// A multi-tab attach pipelines several batches before Chrome replies. Bound waiting work separately
// from dispatched commands so a burst of small frames cannot reserve hundreds of maximum-sized frames.
const MAX_QUEUED_COMMANDS = 4 * WIRE_LIMITS.MAX_CDP_IN_FLIGHT;

interface WsSocketEntry {
  readonly adapter: BoundedWsAdapter;
  readonly queue: string[];
  queuedBytes: number;
  inFlight: number;
  /** Last time a dispatch slot freed or an extra command was let past a full set of slots. */
  lastProgressAtMs: number;
  repump: ReturnType<typeof setTimeout> | undefined;
}

function formatDaemonPrometheusMetrics(
  manager: DaemonLeaseManager,
  wsActive: number,
  wsTotal: number,
  wsClosesByCode: Map<string, number>,
): string {
  const snap = manager.getMetricsSnapshot();
  const lines: string[] = [
    "# HELP belljar_daemon_node_state Current daemon lifecycle state (1 = active).",
    "# TYPE belljar_daemon_node_state gauge",
  ];
  for (const st of ["healthy", "not_ready", "draining", "shutting_down"] as const) {
    lines.push(`belljar_daemon_node_state{state="${st}"} ${snap.nodeState === st ? 1 : 0}`);
  }
  lines.push(
    "# HELP belljar_daemon_leases Current leases tracked by reap state.",
    "# TYPE belljar_daemon_leases gauge",
    `belljar_daemon_leases{state="active"} ${snap.activeLeases}`,
    `belljar_daemon_leases{state="reaping"} ${snap.reapingLeases}`,
    `belljar_daemon_leases{state="reap_failed"} ${snap.reapFailedLeases}`,
    "# HELP belljar_daemon_outstanding_work In-flight create and reap operations.",
    "# TYPE belljar_daemon_outstanding_work gauge",
    `belljar_daemon_outstanding_work ${snap.outstandingWork}`,
    "# HELP belljar_daemon_lease_creates_total Lease create requests by outcome.",
    "# TYPE belljar_daemon_lease_creates_total counter",
    `belljar_daemon_lease_creates_total{outcome="accepted"} ${snap.createsAccepted}`,
    `belljar_daemon_lease_creates_total{outcome="replayed"} ${snap.createsReplayed}`,
    `belljar_daemon_lease_creates_total{outcome="refused"} ${snap.createsRefused}`,
    `belljar_daemon_lease_creates_total{outcome="error"} ${snap.createsErrored}`,
    "# HELP belljar_daemon_admission_refusals_total Lease admission refusals by reason.",
    "# TYPE belljar_daemon_admission_refusals_total counter",
  );
  for (const [reason, count] of Object.entries(snap.admissionRefusalsByReason)) {
    const safeReason = reason.replace(/["\\\n]/g, "_");
    lines.push(`belljar_daemon_admission_refusals_total{reason="${safeReason}"} ${count}`);
  }
  lines.push(
    "# HELP belljar_daemon_egress_bytes_total Total egress bytes metered across daemon leases.",
    "# TYPE belljar_daemon_egress_bytes_total counter",
    `belljar_daemon_egress_bytes_total ${snap.egressBytesTotal}`,
    "# HELP belljar_daemon_ws_connections_active Active CDP WebSocket connections.",
    "# TYPE belljar_daemon_ws_connections_active gauge",
    `belljar_daemon_ws_connections_active ${wsActive}`,
    "# HELP belljar_daemon_ws_connections_total Total CDP WebSocket connections opened.",
    "# TYPE belljar_daemon_ws_connections_total counter",
    `belljar_daemon_ws_connections_total ${wsTotal}`,
    "# HELP belljar_daemon_ws_closes_total Total CDP WebSocket closes by code.",
    "# TYPE belljar_daemon_ws_closes_total counter",
  );
  for (const [code, count] of wsClosesByCode) {
    lines.push(`belljar_daemon_ws_closes_total{code="${code}"} ${count}`);
  }
  return `${lines.join("\n")}\n`;
}

export function createDaemonSockets(manager: DaemonLeaseManager, touch: () => void) {
  const wsEntries = new WeakMap<ServerWebSocket<DaemonWsData>, WsSocketEntry>();
  const shedCodes = new WeakMap<ServerWebSocket<DaemonWsData>, number>();
  let wsActive = 0;
  let wsTotal = 0;
  const wsClosesByCode = new Map<string, number>();
  const formatPrometheusMetrics = (): string =>
    formatDaemonPrometheusMetrics(manager, wsActive, wsTotal, wsClosesByCode);
  // Paces dispatch on the reader, not on Chrome: nothing new starts while this socket holds more than
  // MAX_CDP_PACE_BUFFERED_BYTES unsent (a stalled reader is then shed on stall age), and slots held by
  // long in-page waits never block a later command for more than one starve window.
  const pumpQueue = (ws: ServerWebSocket<DaemonWsData>, entry: WsSocketEntry): void => {
    if (entry.repump !== undefined) {
      clearTimeout(entry.repump);
      entry.repump = undefined;
    }
    while (entry.queue.length > 0 && !entry.adapter.isShed()) {
      if (entry.inFlight >= WIRE_LIMITS.MAX_CDP_IN_FLIGHT) return;
      let waitMs = 0;
      const now = Date.now();
      if (entry.adapter.getBufferedAmount() > WIRE_LIMITS.MAX_CDP_PACE_BUFFERED_BYTES) {
        waitMs = STARVED_DISPATCH_MS;
      } else if (entry.inFlight >= MAX_WS_CONCURRENT_DISPATCH) {
        waitMs = entry.lastProgressAtMs + STARVED_DISPATCH_MS - now;
        if (waitMs <= 0) entry.lastProgressAtMs = now;
      }
      if (waitMs > 0) {
        entry.repump = setTimeout(() => pumpQueue(ws, entry), waitMs);
        entry.repump.unref?.();
        return;
      }
      const next = entry.queue.shift();
      if (next === undefined) break;
      entry.queuedBytes -= Buffer.byteLength(next);
      entry.inFlight += 1;
      void ws.data.gateway.handleMessage(entry.adapter, next).finally(() => {
        entry.inFlight = Math.max(0, entry.inFlight - 1);
        entry.lastProgressAtMs = Date.now();
        if (!entry.adapter.isShed()) pumpQueue(ws, entry);
      });
    }
  };
  const dropEntry = (entry: WsSocketEntry): void => {
    entry.queue.length = 0;
    entry.queuedBytes = 0;
    if (entry.repump !== undefined) clearTimeout(entry.repump);
    entry.repump = undefined;
  };

  const websocket: WebSocketHandler<DaemonWsData> = {
    // Transport ceiling only: the gateway refuses frames over MAX_CDP_FRAME_BYTES with BACKPRESSURE.
    maxPayloadLength: 2 * WIRE_LIMITS.MAX_CDP_FRAME_BYTES,
    backpressureLimit: 2 * WIRE_LIMITS.MAX_CDP_BUFFERED_BYTES,
    closeOnBackpressureLimit: true,
    open(ws) {
      wsActive += 1;
      wsTotal += 1;
      const { gateway } = ws.data;
      const entry: WsSocketEntry = {
        adapter: createBoundedWsSocket(ws, {
          onShed(code) {
            shedCodes.set(ws, code);
            dropEntry(entry);
            gateway.detachSocket(entry.adapter);
          },
        }),
        queue: [],
        queuedBytes: 0,
        inFlight: 0,
        lastProgressAtMs: Date.now(),
        repump: undefined,
      };
      wsEntries.set(ws, entry);
      const attached = gateway.attachSocket(entry.adapter);
      if (!attached.ok) {
        wsEntries.delete(ws);
        entry.adapter.cleanup();
        ws.close(attached.code, attached.reason);
      }
    },
    message(ws, message) {
      touch();
      const entry = wsEntries.get(ws);
      if (!entry) {
        ws.close(WS_CLOSE_CODES.SCOPE_OR_REVOKED, "unregistered_socket");
        return;
      }
      if (entry.adapter.isShed()) return;
      const text =
        typeof message === "string"
          ? message
          : Buffer.from(message instanceof Uint8Array ? message : new Uint8Array(message)).toString("utf8");
      const bytes = Buffer.byteLength(text);
      if (
        entry.queue.length >= MAX_QUEUED_COMMANDS ||
        entry.queuedBytes + bytes > WIRE_LIMITS.MAX_CDP_BUFFERED_BYTES
      ) {
        try {
          const parsed = JSON.parse(text) as { id?: number; sessionId?: string };
          if (typeof parsed.id === "number") {
            const errPayload: Record<string, unknown> = {
              id: parsed.id,
              error: { code: -32000, message: "Too many in-flight CDP commands" },
            };
            if (typeof parsed.sessionId === "string") errPayload.sessionId = parsed.sessionId;
            entry.adapter.send(JSON.stringify(errPayload));
          }
        } catch (error) {
          debuglog("belljar")(`daemon-sockets: overflow reply dropped (${String(error)})`);
        }
        return;
      }
      entry.queuedBytes += bytes;
      entry.queue.push(text);
      pumpQueue(ws, entry);
    },
    drain(ws) {
      const entry = wsEntries.get(ws);
      if (!entry) return;
      entry.adapter.onDrain();
      if (entry.queue.length > 0) pumpQueue(ws, entry);
    },
    close(ws, code) {
      wsActive = Math.max(0, wsActive - 1);
      const recordedCode = shedCodes.get(ws) ?? code ?? 1000;
      shedCodes.delete(ws);
      const codeKey = String(recordedCode);
      wsClosesByCode.set(codeKey, (wsClosesByCode.get(codeKey) ?? 0) + 1);
      const entry = wsEntries.get(ws);
      if (entry) {
        dropEntry(entry);
        entry.adapter.cleanup();
        ws.data.gateway.detachSocket(entry.adapter);
        wsEntries.delete(ws);
      }
    },
  };
  return { websocket, formatPrometheusMetrics };
}
