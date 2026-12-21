// SPDX-License-Identifier: Apache-2.0
// `@belljar/contracts/control-store`: durable webhooks, delivery queue and DLQ, graduated-read plans.
import { openControlStore } from "./control-store-impl.ts";

export {
  type ControlStoreOpenResult,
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
  type ListDeadLettersOptions,
  type RescheduleDeliveryUpdate,
  type StoredGraduatedPlanRecord,
  type StoredWebhookDelivery,
  type StoredWebhookRecord,
  toWebhookDeadLetter,
  type WebhookDeadLetter,
  type WebhookDeliveryStatus,
} from "./control-store-types.ts";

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
