// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { HTTP_V1_ROUTES } from "@belljar/contracts";
import { GraduatedReadRegistry } from "@belljar/runtime";
import { RemoteHttpError } from "./remote-control.ts";

export type RegisterGraduatedReadOptions = Readonly<{ auditEveryN?: number }>;
export type ExecuteGraduatedReadCallOptions = Readonly<{
  params?: Readonly<Record<string, string>>;
  concurrency?: number;
  signal?: AbortSignal;
}>;

/** Pre-lease graduated reads: plain HTTP replays of qualified plans, no browser lease. */
export interface GraduatedReadClient {
  registerGraduatedRead(
    plan: Contracts.GraduatedReadPlan,
    options?: RegisterGraduatedReadOptions,
  ): Promise<Contracts.GraduatedReadPlanSummary>;
  listGraduatedReads(): Promise<Contracts.GraduatedReadPlanSummary[]>;
  executeGraduatedRead(
    planId: string,
    options?: ExecuteGraduatedReadCallOptions,
  ): Promise<Contracts.GraduatedReadExecutionResult>;
  deleteGraduatedRead(planId: string): Promise<boolean>;
}

/** A refused graduated-read request; `wireCode` keeps the server's exact error code. */
export class GraduatedReadRequestError extends RemoteHttpError {
  readonly wireCode: string;
  readonly detail?: string;

  constructor(status: number, body: Partial<Contracts.GraduatedReadErrorBody> | null) {
    const wireCode = body?.error?.code ?? "internal_error";
    const reason = body?.error?.reason;
    const requestId = body?.error?.requestId;
    super({
      status,
      code: WIRE_CODE[wireCode] ?? (wireCode as Contracts.WireErrorCode),
      ...(reason ? { reason } : {}),
      ...(requestId ? { requestId } : {}),
      message: `${wireCode}${reason ? `: ${reason}` : ""} (HTTP ${status})`,
    });
    this.name = "GraduatedReadRequestError";
    this.wireCode = wireCode;
    if (body?.error?.detail !== undefined) this.detail = body.error.detail;
  }
}

const WIRE_CODE: Partial<Record<string, Contracts.WireErrorCode>> = {
  graduated_read_not_found: "not_found",
  graduated_read_conflict: "idempotency_conflict",
  graduated_read_quarantined: "operation_busy",
  graduated_read_upstream_failed: "service_unavailable",
  quota_exceeded: "capacity_refused",
};

/** Execute statuses whose body carries a structured failure `result` rather than a thrown error. */
const RESULT_STATUSES = new Set([400, 403, 409, 502]);

/** Talks to a daemon or fleet router over `/v1/graduated-reads*`. */
export class RemoteGraduatedReads implements GraduatedReadClient {
  constructor(
    private readonly baseOrigin: string,
    private readonly apiKey: string,
    private readonly fetchFn: typeof globalThis.fetch,
  ) {}

  async #request(
    path: string,
    method: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<{ status: number; data: unknown }> {
    const res = await this.fetchFn(`${this.baseOrigin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      redirect: "error",
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    });
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: res.status, data };
  }

  async registerGraduatedRead(
    plan: Contracts.GraduatedReadPlan,
    options: RegisterGraduatedReadOptions = {},
  ): Promise<Contracts.GraduatedReadPlanSummary> {
    const body = { plan, ...(options.auditEveryN !== undefined ? { auditEveryN: options.auditEveryN } : {}) };
    const { status, data } = await this.#request(HTTP_V1_ROUTES.graduatedReads, "POST", body);
    if (status !== 200 && status !== 201) throw new GraduatedReadRequestError(status, errorBody(data));
    return (data as Contracts.GraduatedReadRegisterReply).plan;
  }

  async listGraduatedReads(): Promise<Contracts.GraduatedReadPlanSummary[]> {
    const { status, data } = await this.#request(HTTP_V1_ROUTES.graduatedReads, "GET");
    if (status !== 200) throw new GraduatedReadRequestError(status, errorBody(data));
    return [...(data as Contracts.GraduatedReadListReply).plans];
  }

  async executeGraduatedRead(
    planId: string,
    options: ExecuteGraduatedReadCallOptions = {},
  ): Promise<Contracts.GraduatedReadExecutionResult> {
    const { params, concurrency, signal } = options;
    const body = { ...(params ? { params } : {}), ...(concurrency !== undefined ? { concurrency } : {}) };
    const route = HTTP_V1_ROUTES.graduatedReadExecute(planId);
    const { status, data } = await this.#request(route, "POST", body, signal);
    if (status === 200) return data as Contracts.GraduatedReadExecutionResult;
    const error = errorBody(data);
    if (RESULT_STATUSES.has(status) && error?.result) return error.result;
    throw new GraduatedReadRequestError(status, error);
  }

  async deleteGraduatedRead(planId: string): Promise<boolean> {
    const { status, data } = await this.#request(HTTP_V1_ROUTES.graduatedRead(planId), "DELETE");
    if (status === 200) return true;
    if (status === 404) return false;
    throw new GraduatedReadRequestError(status, errorBody(data));
  }
}

const errorBody = (data: unknown): Partial<Contracts.GraduatedReadErrorBody> | null =>
  data !== null && typeof data === "object" ? (data as Partial<Contracts.GraduatedReadErrorBody>) : null;

/** In-process graduated reads for a local browser: same semantics, no server. */
export class LocalGraduatedReads implements GraduatedReadClient {
  readonly registry = new GraduatedReadRegistry();

  async registerGraduatedRead(
    plan: Contracts.GraduatedReadPlan,
    options: RegisterGraduatedReadOptions = {},
  ): Promise<Contracts.GraduatedReadPlanSummary> {
    this.registry.register(plan, options);
    const summary = this.registry.summaries().find((s) => s.planId === plan.planId);
    if (!summary) throw new Error(`plan ${plan.planId} did not register`);
    return summary;
  }

  async listGraduatedReads(): Promise<Contracts.GraduatedReadPlanSummary[]> {
    return this.registry.summaries();
  }

  executeGraduatedRead(
    planId: string,
    options: ExecuteGraduatedReadCallOptions = {},
  ): Promise<Contracts.GraduatedReadExecutionResult> {
    return this.registry.execute(planId, options);
  }

  async deleteGraduatedRead(planId: string): Promise<boolean> {
    return this.registry.delete(planId);
  }
}
