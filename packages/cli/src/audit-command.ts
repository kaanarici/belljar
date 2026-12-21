// SPDX-License-Identifier: Apache-2.0
// `belljar audit ls|export|verify`: query, export, or offline-verify tamper-evident audit logs.
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { readSecretFile } from "@belljar/contracts";
import {
  AUDIT_EXPORT_MAX_EVENTS,
  AUDIT_QUERY_MAX_LIMIT,
  type AuditEvent,
  type AuditExportManifest,
  isAuditEventType,
} from "@belljar/contracts/audit";
import {
  decodeAuditExportManifest,
  RemoteAuditClient,
  RemoteHttpError,
  verifyAuditExportArchive,
} from "@belljar/sdk";
import {
  type CliCommandSpec,
  emitError,
  emitOutput,
  flag,
  formatCommandUsage,
  getTrimmedString,
  option,
  type ParsedCliArgs,
  parseCommandArgs,
  parsePositiveIntOption,
} from "./args.ts";
import { EXIT_ERROR, EXIT_OK, EXIT_UNAUTHORIZED_OR_REFUSED } from "./browse-state.ts";

const MAX_ARCHIVE_FILE_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_FILE_BYTES = 64 * 1024;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;

const SPEC: CliCommandSpec = {
  name: "audit",
  usageLine: "audit <ls|export|verify> [args] [options]",
  summary: "Query, export, or offline-verify tamper-evident hash-chained audit logs.",
  allowPositionals: true,
  options: {
    daemon: option("<url>", "Remote daemon or router URL (or BELLJAR_DAEMON_URL)"),
    "api-key": option("<key>", "Tenant API key for ls (or BELLJAR_API_KEY)"),
    "api-key-file": option("<file>", "0600 file containing tenant API key"),
    "admin-token": option("<token>", "Admin bearer token for ls/export (or BELLJAR_ADMIN_TOKEN)"),
    "admin-token-file": option("<file>", "0600 file containing admin bearer token"),
    event: option("<type>", "ls: filter by audit event type"),
    lease: option("<id>", "ls: filter by lease ID"),
    principal: option("<id>", "ls: filter by principal ID"),
    since: option("<ms|iso>", "ls/export: inclusive lower bound (epoch ms or ISO-8601)"),
    until: option("<ms|iso>", "ls/export: exclusive upper bound (epoch ms or ISO-8601)"),
    limit: option("<n>", `ls: page size (1..${AUDIT_QUERY_MAX_LIMIT})`),
    cursor: option("<c>", "ls: pagination cursor from previous nextCursor"),
    "from-seq": option("<n>", "export: first seq to include (>= 1)"),
    "max-events": option("<n>", `export: maximum events to export (1..${AUDIT_EXPORT_MAX_EVENTS})`),
    manifest: option("<file>", "verify: path to .manifest.json sidecar"),
    json: flag("Emit JSON output"),
  },
};

type ParsedValue<T> =
  | { readonly ok: true; readonly value?: T }
  | { readonly ok: false; readonly error: string };
type Env = Readonly<Record<string, string | undefined>>;
type Values = ParsedCliArgs["values"];

function parseTimeFlag(name: string, raw: string | undefined): ParsedValue<number> {
  if (raw === undefined) return { ok: true };
  const s = raw.trim();
  const ms = /^\d+$/.test(s) ? Number(s) : ISO_DATE_RE.test(s) ? Date.parse(s) : Number.NaN;
  if (Number.isSafeInteger(ms) && ms >= 0) return { ok: true, value: ms };
  return { ok: false, error: `Invalid --${name}: "${raw}" (expected epoch ms or ISO-8601)` };
}

function parseBoundedInt(name: string, raw: string | undefined, max: number): ParsedValue<number> {
  const parsed = parsePositiveIntOption(`--${name}`, raw, 1);
  if (!parsed.ok) return parsed;
  if (parsed.value !== undefined && parsed.value > max) {
    return { ok: false, error: `Invalid --${name}: "${raw}" (expected integer <= ${max})` };
  }
  return parsed;
}

function parseRange(
  values: Values,
): { ok: true; sinceMs?: number; untilMs?: number } | { ok: false; error: string } {
  const since = parseTimeFlag("since", getTrimmedString(values.since));
  if (!since.ok) return since;
  const until = parseTimeFlag("until", getTrimmedString(values.until));
  if (!until.ok) return until;
  return {
    ok: true,
    ...(since.value !== undefined ? { sinceMs: since.value } : {}),
    ...(until.value !== undefined ? { untilMs: until.value } : {}),
  };
}

function formatEventsTable(events: readonly AuditEvent[]): string {
  if (events.length === 0) return "No audit events matched.";
  const header = ["seq", "isoTime", "event", "outcome", "principal", "lease", "reason"];
  const rows = events.map((e) => [
    String(e.seq),
    new Date(e.tsMs).toISOString(),
    e.event,
    e.outcome,
    e.principalId ?? "-",
    e.leaseId ?? "-",
    e.reason ?? "-",
  ]);
  const widths = header.map((col, i) => rows.reduce((w, r) => Math.max(w, (r[i] ?? "").length), col.length));
  const fmt = (row: readonly string[]) =>
    row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0))).join("  ");
  return [fmt(header), ...rows.map(fmt)].join("\n");
}

function resolveSecret(
  fileFlag: string | undefined,
  rawFlag: string | undefined,
  envVal: string | undefined,
  label: string,
): { ok: true; value?: string } | { ok: false; error: string } {
  if (fileFlag) {
    try {
      return { ok: true, value: readSecretFile(fileFlag, { label }) };
    } catch (error) {
      return { ok: false, error: `${label}: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  return { ok: true, value: rawFlag ?? envVal };
}

function resolveRemote(values: Values, env: Env, requireAdmin: boolean): RemoteAuditClient | string {
  const daemon = getTrimmedString(values.daemon) ?? getTrimmedString(env.BELLJAR_DAEMON_URL);
  if (!daemon) return "Missing --daemon (or BELLJAR_DAEMON_URL)";
  const adminRes = resolveSecret(
    getTrimmedString(values["admin-token-file"]),
    getTrimmedString(values["admin-token"]),
    getTrimmedString(env.BELLJAR_ADMIN_TOKEN),
    "Admin token",
  );
  if (!adminRes.ok) return adminRes.error;
  const keyRes = resolveSecret(
    getTrimmedString(values["api-key-file"]),
    getTrimmedString(values["api-key"]),
    getTrimmedString(env.BELLJAR_API_KEY),
    "API key",
  );
  if (!keyRes.ok) return keyRes.error;
  const adminToken = adminRes.value;
  const apiKey = keyRes.value;
  if (requireAdmin && !adminToken)
    return "Missing --admin-token (or --admin-token-file / BELLJAR_ADMIN_TOKEN)";
  if (!adminToken && !apiKey)
    return "Missing --admin-token or --api-key (or --*-file / BELLJAR_ADMIN_TOKEN / BELLJAR_API_KEY)";
  return new RemoteAuditClient({
    endpoint: daemon,
    ...(requireAdmin
      ? { adminToken }
      : { ...(apiKey ? { apiKey } : {}), ...(adminToken ? { adminToken } : {}) }),
  });
}

async function runList(values: Values, env: Env, jsonOnly: boolean): Promise<number> {
  const client = resolveRemote(values, env, false);
  if (typeof client === "string") return emitError(jsonOnly, "bad_request", client, EXIT_ERROR);
  const range = parseRange(values);
  if (!range.ok) return emitError(jsonOnly, "bad_request", range.error, EXIT_ERROR);
  const limit = parseBoundedInt("limit", getTrimmedString(values.limit), AUDIT_QUERY_MAX_LIMIT);
  if (!limit.ok) return emitError(jsonOnly, "bad_request", limit.error, EXIT_ERROR);
  const rawEvent = getTrimmedString(values.event);
  if (rawEvent !== undefined && !isAuditEventType(rawEvent)) {
    return emitError(jsonOnly, "bad_request", `Invalid --event: "${rawEvent}"`, EXIT_ERROR);
  }
  const page = await client.listAuditEvents({
    ...range,
    ...(rawEvent && isAuditEventType(rawEvent) ? { event: rawEvent } : {}),
    ...(getTrimmedString(values.lease) ? { leaseId: getTrimmedString(values.lease) } : {}),
    ...(getTrimmedString(values.principal) ? { principalId: getTrimmedString(values.principal) } : {}),
    ...(getTrimmedString(values.cursor) ? { cursor: getTrimmedString(values.cursor) } : {}),
    ...(limit.value !== undefined ? { limit: limit.value } : {}),
  });
  const hint = page.nextCursor ? `\nNext cursor: ${page.nextCursor}` : "";
  emitOutput(
    jsonOnly,
    { ok: true, events: page.events, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) },
    `${formatEventsTable(page.events)}${hint}`,
  );
  return EXIT_OK;
}

async function runExport(values: Values, env: Env, jsonOnly: boolean): Promise<number> {
  const client = resolveRemote(values, env, true);
  if (typeof client === "string") return emitError(jsonOnly, "bad_request", client, EXIT_ERROR);
  const range = parseRange(values);
  if (!range.ok) return emitError(jsonOnly, "bad_request", range.error, EXIT_ERROR);
  const fromSeq = parsePositiveIntOption("--from-seq", getTrimmedString(values["from-seq"]), 1);
  if (!fromSeq.ok) return emitError(jsonOnly, "bad_request", fromSeq.error, EXIT_ERROR);
  const raw = getTrimmedString(values["max-events"]);
  const maxEvents = parseBoundedInt("max-events", raw, AUDIT_EXPORT_MAX_EVENTS);
  if (!maxEvents.ok) return emitError(jsonOnly, "bad_request", maxEvents.error, EXIT_ERROR);
  const reply = await client.exportAuditLogs({
    ...range,
    ...(fromSeq.value !== undefined ? { fromSeq: fromSeq.value } : {}),
    ...(maxEvents.value !== undefined ? { maxEvents: maxEvents.value } : {}),
  });
  const text = reply.exported
    ? `Exported ${reply.count} audit events (${reply.manifest.fromSeq}..${reply.manifest.toSeq})\n` +
      `archiveKey: ${reply.manifest.archiveKey}\nsha256: ${reply.manifest.archiveSha256}`
    : "No audit events matched.";
  emitOutput(jsonOnly, { ok: true, ...reply }, text);
  return EXIT_OK;
}

function loadManifest(path: string): AuditExportManifest | string {
  let raw: unknown;
  try {
    if (statSync(path).size > MAX_MANIFEST_FILE_BYTES)
      return `Manifest exceeds ${MAX_MANIFEST_FILE_BYTES} bytes: ${path}`;
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return `Cannot read manifest ${path}: ${String(error)}`;
  }
  return decodeAuditExportManifest(raw) ?? `Invalid audit export manifest: ${path}`;
}

function runVerify(archivePath: string, values: Values, jsonOnly: boolean): number {
  let bytes: Uint8Array;
  try {
    if (statSync(archivePath).size > MAX_ARCHIVE_FILE_BYTES) {
      return emitError(
        jsonOnly,
        "payload_too_large",
        `Archive exceeds ${MAX_ARCHIVE_FILE_BYTES} bytes`,
        EXIT_ERROR,
      );
    }
    bytes = readFileSync(archivePath);
  } catch (error) {
    return emitError(jsonOnly, "io_error", `Cannot read ${archivePath}: ${String(error)}`, EXIT_ERROR);
  }
  const manifestPath = getTrimmedString(values.manifest);
  const loaded = manifestPath !== undefined ? loadManifest(manifestPath) : undefined;
  if (typeof loaded === "string") return emitError(jsonOnly, "invalid_manifest", loaded, EXIT_ERROR);
  const archiveSha256 = createHash("sha256").update(bytes).digest("hex");
  const result = verifyAuditExportArchive(bytes, loaded);
  const [fHash, lHash] = result.ok ? [result.events[0]?.hash ?? "", result.events.at(-1)?.hash ?? ""] : [];
  if (result.ok) {
    const { count, fromSeq, toSeq } = result;
    const msg = `PASS: count=${count} seq=${fromSeq}..${toSeq} firstHash=${fHash} lastHash=${lHash} archiveSha256=${archiveSha256}`;
    const out = { ok: true, count, fromSeq, toSeq, firstHash: fHash, lastHash: lHash, archiveSha256 };
    emitOutput(jsonOnly, out, msg);
    return EXIT_OK;
  }
  const meta = {
    ...(result.index !== undefined ? { index: result.index } : {}),
    ...(result.seq !== undefined ? { seq: result.seq } : {}),
  };
  const detail = Object.entries({ ...meta, reason: result.reason }).map(([k, v]) => `${k}=${v}`);
  emitOutput(jsonOnly, { ok: false, reason: result.reason, ...meta }, undefined);
  if (!jsonOnly) console.error(`FAIL: ${detail.join(" ")}`);
  return EXIT_ERROR;
}

export async function runAuditCommand(argv: readonly string[], env: Env = process.env): Promise<number> {
  const usage = formatCommandUsage(SPEC);
  const parsed = parseCommandArgs(argv, SPEC.options, true, usage);
  if (parsed.kind === "help") {
    console.log(usage);
    return EXIT_OK;
  }
  const jsonOnly = argv.includes("--json");
  if (parsed.kind === "error") return emitError(jsonOnly, "bad_request", parsed.message, EXIT_ERROR);
  const [sub = "", ...args] = parsed.positionals;
  try {
    if (sub === "ls" && args.length === 0) return await runList(parsed.values, env, jsonOnly);
    if (sub === "export" && args.length === 0) return await runExport(parsed.values, env, jsonOnly);
    if (sub === "verify" && args.length === 1 && args[0]) return runVerify(args[0], parsed.values, jsonOnly);
    return emitError(jsonOnly, "bad_request", `Usage: belljar ${SPEC.usageLine}\n\n${usage}`, EXIT_ERROR);
  } catch (error) {
    if (error instanceof RemoteHttpError) {
      const exit = error.status === 401 || error.status === 403 ? EXIT_UNAUTHORIZED_OR_REFUSED : EXIT_ERROR;
      return emitError(jsonOnly, error.reason ?? error.code, error.message, exit);
    }
    const errMsg = error instanceof Error ? error.message : String(error);
    return emitError(jsonOnly, "audit_failed", errMsg, EXIT_ERROR);
  }
}
