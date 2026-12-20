// TS client runtime shared by both alternatives: HTTP or in-process transport, stable errors.
import { parseNdjson, type OpRequest } from "./server.ts";

export class BjError extends Error {
  constructor(readonly code: string, message: string, readonly retryable: boolean) {
    super(`${code}: ${message}`);
  }
}

export type Transport = ((op: string, args: Record<string, unknown>, stream: boolean) => Promise<any>) & { kind: "http" | "local" };

export function http(url: string, token: string, version: string): Transport {
  const t = async (op: string, args: Record<string, unknown>, stream: boolean) => {
    const res = await fetch(`${url}/v1/ops/${op}`, {
      method: "POST",
      body: JSON.stringify(args),
      headers: { authorization: `Bearer ${token}`, "bj-version": version, "content-type": "application/json" },
    });
    if (!res.ok) {
      const { error } = (await res.json()) as { error: { code: string; message: string; retryable: boolean } };
      throw new BjError(error.code, error.message, error.retryable);
    }
    if (!stream) return res.json();
    const out: any[] = [];
    for await (const ev of parseNdjson(res.body!)) {
      if ((ev as any).error) throw new BjError((ev as any).error.code, (ev as any).error.message, false);
      out.push(ev);
    }
    return out;
  };
  return Object.assign(t, { kind: "http" as const });
}

export function local(
  invoke: (r: OpRequest) => Promise<unknown>,
  token: string,
  version: string,
  errors: Record<string, { retryable: boolean }>,
): Transport {
  const t = async (op: string, args: Record<string, unknown>, stream: boolean) => {
    try {
      const out = await invoke({ op, args, token, version });
      if (!stream) return JSON.parse(JSON.stringify(out));
      const evs: unknown[] = [];
      for await (const ev of out as AsyncIterable<unknown>) evs.push(ev);
      return evs;
    } catch (e: any) {
      throw new BjError(e.code ?? "internal", e.message, errors[e.code]?.retryable ?? true);
    }
  };
  return Object.assign(t, { kind: "local" as const });
}
