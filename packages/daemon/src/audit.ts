// SPDX-License-Identifier: Apache-2.0
// What sessions did, in the audit log: secrets by name, refused requests by origin.
import {
  type AuditLog,
  type AuditRecord,
  isPlainObject,
  type OpReply,
  type OpRequest,
  type SecretHandle,
} from "@belljar/contracts";
import type { Lease } from "./lease.ts";

/** Records requests refused since the last look. A failed connection is not a refusal. */
export function auditEgress(audit: AuditLog, lease: Lease): void {
  const seen = lease.running?.control.log.receipts.since(lease.auditedReceipts);
  if (!seen) return;
  lease.auditedReceipts = seen.nextCursor;
  const { principalId, leaseId } = lease;
  for (const { allowed, blockedReason: reason = "", origin, method, resourceType } of seen.items) {
    if (allowed || !reason || reason === "network_error" || reason.startsWith("net::")) continue;
    const event = reason.startsWith("exfiltration") ? "secret.exfil_blocked" : "egress.blocked";
    const meta = { method, resourceType };
    audit.record({ event, principalId, leaseId, outcome: "denied", resourceId: origin, reason, meta });
  }
}

export const registered = (
  { principalId, leaseId, keyId: credentialId }: Lease,
  { name: resourceId, type, allowedOrigins }: SecretHandle,
  more: AuditRecord["meta"] = {},
): AuditRecord => ({
  event: "secret.registered",
  principalId,
  credentialId,
  leaseId,
  resourceId,
  outcome: "ok",
  meta: { type: type ?? "literal", origins: allowedOrigins.length, ...more },
});

/** Records which secrets an action was asked to fill, and whether it did. */
export function auditSecrets(audit: AuditLog, lease: Lease, { op, args }: OpRequest, reply: OpReply): void {
  if (op !== "act" && op !== "run") return;
  const steps = "steps" in args ? args.steps : [args.step];
  const { value } = reply;
  const results = isPlainObject(value) && Array.isArray(value.steps) ? value.steps : [value];
  for (const [i, step] of steps.entries()) {
    const result = results[i];
    if (!("secret" in step) || typeof step.secret !== "string" || !isPlainObject(result)) continue;
    const evidence = isPlainObject(result.evidence) ? result.evidence : {};
    const reason = String(evidence.reason ?? result.outcome ?? "");
    audit.record({
      event: "secret.filled",
      principalId: lease.principalId,
      leaseId: lease.leaseId,
      resourceId: step.secret,
      outcome: reason === "secret_origin_refused" ? "denied" : result.ok === true ? "ok" : "error",
      reason,
      meta: { op },
    });
  }
}
