// SPDX-License-Identifier: Apache-2.0
// `@belljar/contracts/control-store`: durable webhooks, delivery queue and DLQ, graduated-read plans.
import { statSync } from "node:fs";
import type { AuditSqlClient } from "./audit-types.ts";
import { PostgresControlStore, SqliteControlStore } from "./control-store-impl.ts";
import type { ControlStore } from "./control-store-types.ts";
import { readSecretFile } from "./http-security.ts";

export {
  createControlStore,
  MemoryControlStore,
  PostgresControlStore,
  SqliteControlStore,
} from "./control-store-impl.ts";
export {
  type ClaimDueDeliveriesOptions,
  CONTROL_STORE_POSTGRES_ADVISORY_LOCK_KEY,
  type ControlStore,
  type ControlStoreConfig,
  type DeadLetterUpdate,
  type EnqueueDeliveryLimits,
  type ListDeadLettersOptions,
  MAX_DEAD_LETTERS_PER_TENANT,
  type RescheduleDeliveryUpdate,
  type SaveGraduatedPlanResult,
  type StoredGraduatedPlanRecord,
  type StoredWebhookDelivery,
  type StoredWebhookMeta,
  type StoredWebhookRecord,
  toWebhookDeadLetter,
  type WebhookDeadLetter,
  type WebhookDeliveryStatus,
  type WebhookQuotaLimits,
} from "./control-store-types.ts";

/** 32 bytes as 64 hex characters or 43-44 base64 characters; anything else throws. */
function decodeKey(raw: string): Uint8Array {
  const text = raw.trim();
  if (/^[0-9a-f]{64}$/i.test(text)) return Buffer.from(text, "hex");
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(text)) return Buffer.from(text, "base64");
  throw new Error("control store encryption key must be 32 bytes (64 hex or base64)");
}

export type ControlStoreOpenResult =
  | { ok: true; store: ControlStore | undefined }
  | { ok: false; error: string };

/** SQLite for `--control-db <path>`, Postgres for `ctx.postgresClient`, else `undefined` (in-memory default). */
export async function openControlStore(
  settings: Readonly<Partial<Record<"control-db" | "control-encryption-key-file", string>>>,
  env: Readonly<Record<string, string | undefined>>,
  ctx: { postgresClient?: AuditSqlClient } = {},
): Promise<ControlStoreOpenResult> {
  const file = settings["control-encryption-key-file"];
  const db = settings["control-db"];
  try {
    if (file && (statSync(file).mode & 0o077) !== 0) throw new Error(`key file "${file}" must be mode 0600`);
    const raw = file
      ? readSecretFile(file, { label: "Control store encryption key" })
      : env.BELLJAR_CONTROL_ENCRYPTION_KEY;
    const encryptionKey = raw?.trim() ? decodeKey(raw) : undefined;
    const durable = db && db !== ":memory:";
    if (encryptionKey && !durable && !ctx.postgresClient)
      return { ok: false, error: "control store encryption key needs --control-db or a Postgres client" };
    const options = encryptionKey ? { encryptionKey } : {};
    if (durable) return { ok: true, store: new SqliteControlStore(db, options) };
    if (ctx.postgresClient)
      return { ok: true, store: new PostgresControlStore({ client: ctx.postgresClient, ...options }) };
    return { ok: true, store: undefined };
  } catch (error) {
    return { ok: false, error: `control store: ${error instanceof Error ? error.message : String(error)}` };
  }
}

const OPTIONS = {
  "control-db": { type: "string" },
  "control-encryption-key-file": { type: "string" },
} as const;
/** Non-secret settings: safe to log. The key stays in its file or `BELLJAR_CONTROL_ENCRYPTION_KEY`. */
export type ControlStoreSettings = Partial<Record<keyof typeof OPTIONS, string>>;
type Env = Readonly<Record<string, string | undefined>>;
const FORBIDDEN_SECRET_FLAGS = ["--control-encryption-key"] as const;

export const ControlStoreCli = {
  OPTIONS,
  FORBIDDEN_SECRET_FLAGS,
  USAGE: [
    "  --control-db <path>                   Durable SQLite store for webhooks, DLQ and graduated reads (env: BELLJAR_CONTROL_DB)",
    "  --control-encryption-key-file <file>  32-byte AES-256-GCM key for stored webhook secrets, 0600 file",
    "                                        (or BELLJAR_CONTROL_ENCRYPTION_KEY env). Raw keys on argv are refused.",
  ],
  refuseSecretArgv(argv: readonly string[]): string | undefined {
    const hit = argv.find((arg) =>
      (FORBIDDEN_SECRET_FLAGS as readonly string[]).includes(arg.split("=", 1)[0] ?? ""),
    );
    return hit
      ? `Refusing secret on CLI argv (--control-encryption-key is visible via ps). Use --control-encryption-key-file or BELLJAR_CONTROL_ENCRYPTION_KEY instead.`
      : undefined;
  },
  readSettings(values: Readonly<Record<string, unknown>>, env: Env): ControlStoreSettings {
    const out: ControlStoreSettings = {};
    for (const flag of Object.keys(OPTIONS) as (keyof typeof OPTIONS)[]) {
      const raw = values[flag];
      const value =
        (typeof raw === "string" ? raw.trim() : "") ||
        env[`BELLJAR_${flag.toUpperCase().replaceAll("-", "_")}`]?.trim();
      if (value) out[flag] = value;
    }
    return out;
  },
  openStore: openControlStore,
} as const;
