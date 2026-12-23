// SPDX-License-Identifier: Apache-2.0
import type { EvidenceCursor, SessionEvidence } from "@belljar/contracts";
import type { RuntimeSession } from "@belljar/runtime";

/** What the session did since a client's cursor, without its oldest entries if it does not fit `maxBytes`. */
export function evidenceSince(
  runtime: RuntimeSession,
  since: EvidenceCursor = { actions: 0, network: 0, exchanges: 0 },
  maxBytes = Number.POSITIVE_INFINITY,
): SessionEvidence {
  const { control } = runtime;
  const { items: actions, nextCursor } = control.actions.since(since.actions);
  const network = control.log.receipts.since(since.network);
  const seen = runtime.apiExchangesSince(since.exchanges);
  const evidence: SessionEvidence = {
    next: { actions: nextCursor, network: network.nextCursor, exchanges: seen.nextCursor },
    actions,
    network: network.items,
    exchanges: seen.exchanges,
    bytesByResourceType: control.bytesByResourceType(),
    egressMeteringStats: control.egressMeteringStats(),
    lastMainDocumentStatus: control.documentStatus,
    terminalOutcome: control.flightTrace().terminalOutcome,
  };
  const lists: unknown[][] = [evidence.actions, evidence.network, evidence.exchanges];
  while (Buffer.byteLength(JSON.stringify(evidence)) > maxBytes) {
    const longest = lists.reduce((a, b) => (b.length > a.length ? b : a));
    if (!longest.length) break;
    longest.splice(0, Math.ceil(longest.length / 2));
    evidence.truncated = true;
  }
  return evidence;
}
