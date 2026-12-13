import type { CdpGateway, CdpGatewaySocket } from "@belljar/bridge";
import { WIRE_LIMITS, WS_CLOSE_CODES } from "@belljar/contracts";
import type { ServerWebSocket } from "bun";
import type { DaemonLeaseManager } from "./leases.ts";

export interface DaemonWsData {
  readonly gateway: CdpGateway;
}

import type { WebSocketHandler } from "bun";
export function createDaemonSockets(manager: DaemonLeaseManager, touch: () => void) {
  const wsAdapters = new WeakMap<ServerWebSocket<DaemonWsData>, CdpGatewaySocket>();
  let wsActive = 0;
  let wsTotal = 0;
  const wsClosesByCode = new Map<string, number>();
  const formatPrometheusMetrics = (): string => {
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
  };
  const websocket: WebSocketHandler<DaemonWsData> = {
    // Transport ceiling only: the gateway refuses frames over MAX_CDP_FRAME_BYTES with BACKPRESSURE.
    maxPayloadLength: 2 * WIRE_LIMITS.MAX_CDP_FRAME_BYTES,
    open(ws) {
      wsActive += 1;
      wsTotal += 1;
      const { gateway } = ws.data;
      const adapter: CdpGatewaySocket = {
        send(data: string) {
          ws.send(data);
        },
        close(code?: number, reason?: string) {
          ws.close(code, reason);
        },
        getBufferedAmount() {
          return ws.getBufferedAmount();
        },
      };
      wsAdapters.set(ws, adapter);
      const attached = gateway.attachSocket(adapter);
      if (!attached.ok) {
        ws.close(attached.code, attached.reason);
      }
    },
    message(ws, message) {
      touch();
      const adapter = wsAdapters.get(ws);
      if (!adapter) {
        ws.close(WS_CLOSE_CODES.SCOPE_OR_REVOKED, "unregistered_socket");
        return;
      }
      const text =
        typeof message === "string"
          ? message
          : Buffer.from(message instanceof Uint8Array ? message : new Uint8Array(message)).toString("utf8");
      void ws.data.gateway.handleMessage(adapter, text);
    },
    close(ws, code) {
      wsActive = Math.max(0, wsActive - 1);
      const codeKey = String(code ?? 1000);
      wsClosesByCode.set(codeKey, (wsClosesByCode.get(codeKey) ?? 0) + 1);
      const adapter = wsAdapters.get(ws);
      if (adapter) {
        ws.data.gateway.detachSocket(adapter);
        wsAdapters.delete(ws);
      }
    },
  };
  return { websocket, formatPrometheusMetrics };
}
