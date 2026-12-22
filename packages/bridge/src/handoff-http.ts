import type http from "node:http";
import {
  attachSnapshotHelpers,
  DEFAULT_SNAPSHOT_NODES,
  type PageSnapshot,
  pageCutNotice,
  type SnapshotNode,
  type SnapshotOptions,
} from "@belljar/contracts";
import { redactUrl } from "@belljar/engine";
import type { RawSnapshotResult } from "@belljar/engine/internal";
export const NO_STORE_HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
const MAX_JSON_BODY_BYTES = 64 * 1024;
const MAX_SNAPSHOT_LIMIT = 2_000;
export interface HandoffPageSnapshot extends PageSnapshot {
  handoffId: string;
  leaseId: string;
  redactedUrl: string;
}
type Failure = { ok: false; status: number; reason: string };
export function isCrossOriginBrowserMutation(req: http.IncomingMessage, serverOrigin: string): boolean {
  const header = (name: string): string | undefined => {
    const value = req.headers[name];
    return typeof value === "string" ? value.trim().toLowerCase() : undefined;
  };
  const origin = header("origin");
  const secFetchSite = header("sec-fetch-site");
  return (
    (origin !== undefined && origin !== serverOrigin) ||
    (secFetchSite !== undefined && secFetchSite !== "same-origin" && secFetchSite !== "none")
  );
}

export function writeJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    ...NO_STORE_HEADERS,
    ...extraHeaders,
  });
  res.end(payload);
}

export function errorReason(error: unknown): string {
  return redactUrl(error instanceof Error ? error.message : String(error));
}

export async function readJsonObjectBody(
  req: http.IncomingMessage,
  allowEmpty: boolean,
): Promise<{ ok: true; value: Record<string, unknown> } | Failure> {
  const rawResult = await new Promise<{ ok: true; text: string } | Failure>((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (result: { ok: true; text: string } | Failure) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.byteLength;
      if (total > MAX_JSON_BODY_BYTES) {
        finish({ ok: false, status: 413, reason: "payload_too_large" });
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => finish({ ok: true, text: Buffer.concat(chunks).toString("utf8") }));
    req.on("error", () => finish({ ok: false, status: 400, reason: "request_body_error" }));
    req.on("aborted", () => finish({ ok: false, status: 400, reason: "request_aborted" }));
  });

  if (!rawResult.ok) return rawResult;
  if (rawResult.text.trim().length === 0) {
    return allowEmpty ? { ok: true, value: {} } : { ok: false, status: 400, reason: "empty_json_body" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawResult.text);
  } catch {
    return { ok: false, status: 400, reason: "invalid_json" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, status: 400, reason: "expected_json_object" };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

export function redactSnapshotHref(rawHref: string): string {
  if (rawHref.startsWith("http://") || rawHref.startsWith("https://") || rawHref.startsWith("/")) {
    return redactUrl(rawHref);
  }
  if (rawHref.startsWith("?")) return redactUrl(`/${rawHref}`).slice(1);
  if (rawHref.startsWith("#")) return "#REDACTED";
  return rawHref;
}

export function parseSnapshotQuery(
  searchParams: URLSearchParams,
): { ok: true; options: SnapshotOptions } | { ok: false; reason: string } {
  const options: SnapshotOptions = {};
  for (const key of ["maxNodes", "maxTextLength"] as const) {
    const raw = searchParams.get(key);
    if (raw === null) continue;
    const value = /^\d+$/.test(raw) ? Number.parseInt(raw, 10) : 0;
    if (value < 1 || value > MAX_SNAPSHOT_LIMIT) return { ok: false, reason: `invalid_${key}` };
    options[key] = value;
  }
  const includeText = searchParams.get("includeText");
  if (includeText !== null) {
    if (!["true", "1", "false", "0"].includes(includeText))
      return { ok: false, reason: "invalid_includeText" };
    options.includeText = includeText === "true" || includeText === "1";
  }
  return { ok: true, options };
}

export function sanitizeHandoffSnapshot(
  raw: RawSnapshotResult,
  meta: { handoffId: string; leaseId: string; snapshotId: number; snapshotMs: number; capturedAtMs: number },
  maxNodes = DEFAULT_SNAPSHOT_NODES,
): HandoffPageSnapshot {
  const redactedUrl = redactUrl(raw.url);
  const hrefReplacements = new Map<string, string>();
  const nodes: Record<string, SnapshotNode> = {};
  for (const [ref, node] of Object.entries(raw.nodes)) {
    if (!node.href) {
      nodes[ref] = node;
      continue;
    }
    const safeHref = redactSnapshotHref(node.href);
    if (safeHref !== node.href) hrefReplacements.set(node.href, safeHref);
    nodes[ref] = { ...node, href: safeHref };
  }

  const tree = raw.lines
    .map((line, index) => {
      if (index === 0) return `page "${raw.title}" (${redactedUrl})`;
      let next = line;
      for (const [origHref, safeHref] of hrefReplacements) {
        next = next.replaceAll(`href=${origHref}`, `href=${safeHref}`);
      }
      return next;
    })
    .concat(raw.truncated ? pageCutNotice(maxNodes) : [])
    .join("\n");

  return attachSnapshotHelpers({
    handoffId: meta.handoffId,
    leaseId: meta.leaseId,
    snapshotId: meta.snapshotId,
    url: redactedUrl,
    redactedUrl,
    title: raw.title,
    tree,
    nodes,
    nodeCount: raw.nodeCount,
    interactiveCount: raw.interactiveCount,
    diffMode: "full",
    estimatedTokens: tree ? Math.ceil(tree.length / 4) : 0,
    savedTokens: 0,
    webMcpTools: [],
    snapshotMs: meta.snapshotMs,
    capturedAtMs: meta.capturedAtMs,
    ...(raw.truncated ? { truncated: true } : {}),
  });
}
