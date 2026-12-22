// SPDX-License-Identifier: Apache-2.0
// Qualified plans, run again as plain HTTP: on a server, or in this process for a local browser.
import { randomUUID } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import {
  GraduatedReads,
  HTTP_V1_ROUTES,
  MemoryReads,
  type RunGraduatedReadRequest,
  replyToError,
} from "@belljar/contracts";
import { executeGraduatedRead } from "@belljar/runtime";
import { exists, RemoteHttpError, RemoteServer } from "./remote-http.ts";

export interface ExecuteGraduatedReadCallOptions extends Contracts.ExecuteGraduatedReadRequest {
  readonly signal?: AbortSignal;
}

export class GraduatedReadsClient {
  constructor(private readonly server: RemoteServer) {}

  async register(
    plan: Contracts.GraduatedReadPlan,
    { auditEveryN }: { readonly auditEveryN?: number } = {},
  ): Promise<Contracts.GraduatedReadPlanSummary> {
    const reply = await this.server.json<Contracts.GraduatedReadRegisterReply>(
      HTTP_V1_ROUTES.graduatedReads,
      {
        method: "POST",
        json: { plan, auditEveryN },
      },
    );
    return reply.plan;
  }

  async list(): Promise<Contracts.GraduatedReadPlanSummary[]> {
    const { plans } = await this.server.json<Contracts.GraduatedReadListReply>(HTTP_V1_ROUTES.graduatedReads);
    return [...plans];
  }

  /** A site that drifted, refused or failed is a result, `{ ok: false }`, not an error. */
  async execute(
    planId: string,
    { signal, ...json }: ExecuteGraduatedReadCallOptions = {},
  ): Promise<Contracts.GraduatedReadExecutionResult> {
    const path = HTTP_V1_ROUTES.graduatedReadExecute(planId);
    try {
      return await this.server.json(path, { method: "POST", json, signal });
    } catch (error) {
      if (error instanceof RemoteHttpError && error.result)
        return error.result as Contracts.GraduatedReadExecutionResult;
      throw error;
    }
  }

  delete(planId: string): Promise<boolean> {
    return exists(this.server.send(HTTP_V1_ROUTES.graduatedRead(planId), { method: "DELETE" }));
  }
}

/** What a server does with plans, without one. */
export function localGraduatedReads(): GraduatedReadsClient {
  const reads = new GraduatedReads(new MemoryReads());
  const serve = async (url: string, init: RequestInit): Promise<Response> => {
    const req = new Request(url, init);
    const requestId = randomUUID();
    const run = ({ plan, ...given }: RunGraduatedReadRequest) =>
      executeGraduatedRead(plan, { ...given, signal: req.signal });
    const answer = reads.serve(req, "local", requestId, { run, permits: () => {} });
    return answer.catch((error) => replyToError(error, req, requestId));
  };
  return new GraduatedReadsClient(
    new RemoteServer({ endpoint: "http://127.0.0.1", fetch: serve as typeof fetch }),
  );
}
