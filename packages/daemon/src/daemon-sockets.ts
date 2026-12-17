import { debuglog } from "node:util";
import { type BoundedWsAdapter, type CdpGateway, createBoundedWsSocket } from "@belljar/bridge";
import { WIRE_LIMITS, WS_CLOSE_CODES } from "@belljar/contracts";
import type { ServerWebSocket, WebSocketHandler } from "bun";
import type { DaemonLeaseManager } from "./leases.ts";

export interface DaemonWsData {
  readonly gateway: CdpGateway;
}

const MAX_WS_CONCURRENT_DISPATCH = 8;

interface WsSocketEntry {
  readonly adapter: BoundedWsAdapter;
  readonly queue: string[];
  inFlight: number;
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
  const pumpQueue = (ws: ServerWebSocket<DaemonWsData>, entry: WsSocketEntry): void => {
    while (entry.inFlight < MAX_WS_CONCURRENT_DISPATCH && entry.queue.length > 0 && !entry.adapter.isShed()) {
      const next = entry.queue.shift();
      if (next === undefined) break;
      entry.inFlight += 1;
      void ws.data.gateway.handleMessage(entry.adapter, next).finally(() => {
        entry.inFlight = Math.max(0, entry.inFlight - 1);
        if (!entry.adapter.isShed()) pumpQueue(ws, entry);
      });
    }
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
            entry.queue.length = 0;
            gateway.detachSocket(entry.adapter);
          },
        }),
        queue: [],
        inFlight: 0,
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
      if (entry.inFlight < MAX_WS_CONCURRENT_DISPATCH && entry.queue.length === 0) {
        entry.queue.push(text);
        pumpQueue(ws, entry);
        return;
      }
      if (entry.queue.length >= WIRE_LIMITS.MAX_CDP_IN_FLIGHT) {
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
      entry.queue.push(text);
      pumpQueue(ws, entry);
    },
    drain(ws) {
      wsEntries.get(ws)?.adapter.onDrain();
    },
    close(ws, code) {
      wsActive = Math.max(0, wsActive - 1);
      const recordedCode = shedCodes.get(ws) ?? code ?? 1000;
      shedCodes.delete(ws);
      const codeKey = String(recordedCode);
      wsClosesByCode.set(codeKey, (wsClosesByCode.get(codeKey) ?? 0) + 1);
      const entry = wsEntries.get(ws);
      if (entry) {
        entry.queue.length = 0;
        entry.adapter.cleanup();
        ws.data.gateway.detachSocket(entry.adapter);
        wsEntries.delete(ws);
      }
    },
  };
  return { websocket, formatPrometheusMetrics };
}
