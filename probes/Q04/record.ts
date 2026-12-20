// ADR 03 record format: one immutable object per revision at deployment/project/stream/{seq},
// created with If-None-Match: *. Plaintext envelope + AES-256-GCM payload, inline ≤ 4 KiB.
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { now, type S3, s3 } from "./s3";

export const SCHEMA = "belljar.record/1";
const KEY = createHash("sha256").update("q04-probe-key").digest(); // throwaway probe key
export const digest = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
export const slot = (stream: string, seq: number) => `${stream}/${String(seq).padStart(12, "0")}`;

export type Step = { key: string; arg: string };
export type Rec = {
  schema: string;
  seq: number;
  pred: string;
  epoch: number;
  inc: number;
  writer: string;
  kind: "prepare" | "confirm_prepare" | "confirm" | "aborted_before_dispatch" | "delegation" | "receipt";
  confirm?: { key: string; outcome: string };
  prepare?: { key: string; arg: string; delegation: { owner: string; inc: number } };
  ref?: { key: string };
  payload: string;
};

export function encode(r: Omit<Rec, "schema" | "payload">, secret: object) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", KEY, iv);
  c.setAAD(Buffer.from(`${r.seq}|${r.pred}|${r.epoch}`));
  const ct = Buffer.concat([c.update(JSON.stringify(secret)), c.final(), c.getAuthTag()]);
  const bytes = new TextEncoder().encode(JSON.stringify({ schema: SCHEMA, ...r, payload: Buffer.concat([iv, ct]).toString("base64") }));
  if (bytes.length > 4096) throw new Error(`record ${bytes.length} B exceeds 4 KiB inline limit`);
  return bytes;
}

export type Put = { ok: boolean; status: number | "error"; t0: number; t1: number; digest: string; lookup?: "own" | "other" | "absent"; err?: string };

// Conditional create. 412 or transport error ⇒ lookup; never treated as permission to dispatch.
export async function create(c: S3, key: string, bytes: Uint8Array, conditional = true): Promise<Put> {
  const d = digest(bytes);
  const t0 = now();
  try {
    const r = await s3(c, "PUT", key, { body: bytes, headers: conditional ? { "if-none-match": "*" } : {} });
    const t1 = now();
    if (r.status === 200) return { ok: true, status: 200, t0, t1, digest: d };
    return { ok: false, status: r.status, t0, t1, digest: d, lookup: await lookup(c, key, d) };
  } catch (e) {
    return { ok: false, status: "error", t0, t1: now(), digest: d, err: String(e).slice(0, 80), lookup: await lookup(c, key, d).catch(() => "absent" as const) };
  }
}

export async function lookup(c: S3, key: string, d: string) {
  const g = await s3(c, "GET", key);
  if (g.status === 404) return "absent" as const;
  return digest(g.data) === d ? ("own" as const) : ("other" as const);
}

// Destination connection: one write = one effect; the first mutating byte is timestamped by the destination process.
export async function destination(port: number) {
  let waiter: ((s: string) => void) | undefined;
  let acc = "";
  const sock = await Bun.connect({
    hostname: "127.0.0.1",
    port,
    socket: {
      data(_s, d) {
        acc += d.toString();
        const i = acc.indexOf("\n");
        if (i >= 0 && waiter) {
          const line = acc.slice(0, i);
          acc = acc.slice(i + 1);
          const w = waiter;
          waiter = undefined;
          w(line);
        }
      },
    },
  });
  const call = (line: string) =>
    new Promise<string>((res) => {
      waiter = res;
      sock.write(`${line}\n`);
    });
  return {
    send: async (key: string, arg: string, from: string) => {
      const tDispatch = now();
      const reply = await call(`E ${key} ${digest(arg)} ${from}`);
      return { tDispatch, tEffect: now(), outcome: digest(reply) };
    },
    flush: () => call("FLUSH"),
    close: () => sock.end(),
  };
}
