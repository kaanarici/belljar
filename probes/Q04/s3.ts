// Minimal SigV4 S3 client over fetch. Used by every Q04 process.
import { createHash, createHmac } from "node:crypto";

import { dlopen, FFIType } from "bun:ffi";

// One system-wide clock for all processes: Darwin CLOCK_MONOTONIC_RAW (4) in ns. Bun's hrtime is process-relative.
const libc = dlopen("/usr/lib/libSystem.B.dylib", { clock_gettime_nsec_np: { args: [FFIType.i32], returns: FFIType.u64 } });
export const now = () => Number(libc.symbols.clock_gettime_nsec_np(4)) / 1e6;

const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");
const hmac = (k: Buffer | string, s: string) => createHmac("sha256", k).update(s).digest();
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export type S3 = { endpoint: string; bucket: string; ak: string; sk: string; region?: string };

export async function s3(c: S3, method: string, key: string, opts: { body?: Uint8Array; headers?: Record<string, string>; query?: Record<string, string>; path?: string } = {}) {
  const url = new URL(c.endpoint);
  const path = opts.path ?? `/${c.bucket}${key ? `/${key.split("/").map(enc).join("/")}` : ""}`;
  const q = Object.entries(opts.query ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${enc(k)}=${enc(v)}`).join("&");
  const body = opts.body ?? new Uint8Array();
  const amz = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = amz.slice(0, 8);
  const region = c.region ?? "us-east-1";
  const h: Record<string, string> = { host: url.host, "x-amz-date": amz, "x-amz-content-sha256": sha(body), ...(opts.headers ?? {}) };
  const names = Object.keys(h).map((k) => k.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v.trim()]));
  const creq = [method, path, q, names.map((n) => `${n}:${lower[n]}\n`).join(""), names.join(";"), lower["x-amz-content-sha256"]].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const sts = ["AWS4-HMAC-SHA256", amz, scope, sha(creq)].join("\n");
  const key4 = hmac(hmac(hmac(hmac(`AWS4${c.sk}`, day), region), "s3"), "aws4_request");
  const sig = createHmac("sha256", key4).update(sts).digest("hex");
  const headers = { ...h, authorization: `AWS4-HMAC-SHA256 Credential=${c.ak}/${scope}, SignedHeaders=${names.join(";")}, Signature=${sig}` };
  delete (headers as Record<string, string>).host;
  const res = await fetch(`${c.endpoint}${path}${q ? `?${q}` : ""}`, { method, headers, body: method === "GET" || method === "HEAD" ? undefined : body });
  const data = new Uint8Array(await res.arrayBuffer());
  return { status: res.status, data, text: () => new TextDecoder().decode(data), etag: res.headers.get("etag"), server: res.headers.get("server") };
}

// Paginated LIST (max-keys forces several pages).
export async function listAll(c: S3, prefix: string, pageSize = 1000) {
  const keys: string[] = [];
  let token: string | undefined;
  let pages = 0;
  for (;;) {
    const query: Record<string, string> = { "list-type": "2", prefix, "max-keys": String(pageSize) };
    if (token) query["continuation-token"] = token;
    const r = await s3(c, "GET", "", { query });
    if (r.status !== 200) throw new Error(`LIST ${r.status} ${r.text()}`);
    pages++;
    const t = r.text();
    for (const m of t.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(m[1].replace(/&amp;/g, "&"));
    const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(t);
    if (!/<IsTruncated>true<\/IsTruncated>/.test(t) || !next) break;
    token = next[1].replace(/&amp;/g, "&");
  }
  return { keys, pages };
}
