import { DaemonHttpError } from "./ops.ts";
export function sanitizeAdmissionReason(raw: string | undefined): string {
  if (!raw) return "max_active_slots_reached";
  if (raw.includes("host_memory_ceiling")) return "host_memory_ceiling";
  if (raw.includes("host_cpu_ceiling")) return "host_cpu_ceiling";
  if (raw.includes("refill_cap_reached")) return "refill_cap_reached";
  if (raw.includes("warm_slot_not_found")) return "warm_slot_not_found";
  if (raw.includes("draining") || raw.includes("provider_closed")) return "host_draining";
  return "max_active_slots_reached";
}

/** A backend exception that definitely allocated nothing, so it may be journaled as a 429 refusal. */
export function definiteCapacityRefusal(error: unknown): { reason: string; retryAfterMs: number } | null {
  if (error instanceof DaemonHttpError && error.code === "capacity_refused") {
    return {
      reason: sanitizeAdmissionReason(error.reason),
      retryAfterMs: Math.max(1_000, error.retryAfterMs ?? 1_000),
    };
  }
  if (!error || typeof error !== "object") return null;
  const obj = error as {
    name?: unknown;
    code?: unknown;
    outcome?: unknown;
    reason?: unknown;
    message?: unknown;
    retryAfterMs?: unknown;
  };
  const isExplicitRefusal =
    obj.name === "HostAdmissionError" ||
    obj.name === "CapacityRefusedError" ||
    obj.code === "capacity_refused" ||
    obj.outcome === "capacity_refused";
  if (!isExplicitRefusal) return null;
  const rawReason =
    typeof obj.reason === "string" ? obj.reason : typeof obj.message === "string" ? obj.message : undefined;
  return {
    reason: sanitizeAdmissionReason(rawReason),
    retryAfterMs:
      typeof obj.retryAfterMs === "number" && Number.isFinite(obj.retryAfterMs)
        ? Math.max(1_000, obj.retryAfterMs)
        : 1_000,
  };
}
