// SPDX-License-Identifier: Apache-2.0
import { dirname, resolve } from "node:path";
import {
  decodeLabelFilters,
  hashScopedToken,
  type LeaseSummaryV1,
  type ListLeasesReplyV1,
} from "@belljar/contracts";
import { badRequest, type DaemonHttpServerOptions, makeJsonResponse } from "./http-request.ts";
import { DaemonHttpError } from "./ops.ts";

type OwnerDirectory = (
  principalId: string,
  matches: (labels: Record<string, string>) => boolean,
) => Promise<LeaseSummaryV1[]>;

// The agent and its private HTTP server share a directory. Bind once at server construction,
// before accepting connections, so one agent cannot consult a different agent's registry.
const directories = new Map<string, OwnerDirectory>();
export function registerOwnerDirectory(dir: string, list: OwnerDirectory) {
  directories.set(resolve(dir), list);
}

export function bindDirectory(options: DaemonHttpServerOptions) {
  if (!options.refuseCreates || !options.unix) return;
  const dir = resolve(dirname(options.unix));
  const list = directories.get(dir);
  directories.delete(dir);
  return list;
}

export async function listResponse(
  options: DaemonHttpServerOptions,
  req: Request,
  url: URL,
  requestId: string,
  owners?: OwnerDirectory,
) {
  const actor = options.auth.authenticateRequestActor(req);
  if (!actor) throw new DaemonHttpError(401, "unauthorized", "invalid_api_key");
  const filters = decodeLabelFilters(url.searchParams);
  if (!filters.ok) throw badRequest(filters.reason);
  const matches = (labels: Record<string, string>) => filters.value.every(([k, v]) => labels[k] === v);
  const all = owners
    ? await owners(actor.principalId, matches)
    : options.manager.listLeases(actor.principalId);
  const leases = all
    .filter((row) => matches(row.labels) && row.expiresAtMs > Date.now())
    .sort((a, b) => a.leaseId.localeCompare(b.leaseId));
  return makeJsonResponse(200, { leases } satisfies ListLeasesReplyV1, requestId, {
    "x-belljar-boot-id": options.manager.bootId,
    "x-belljar-directory-scope": hashScopedToken(JSON.stringify([requestId, actor.principalId])),
  });
}
