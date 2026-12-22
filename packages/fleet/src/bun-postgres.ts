// SPDX-License-Identifier: Apache-2.0
import { SQL } from "bun";
import type {
  PostgresCheckedOutClient,
  PostgresQueryClient,
  PostgresQueryResult,
} from "./postgres-intents.ts";

/** Bun's own default is 30 s, which would hold every create that long while the database is down. */
export const POSTGRES_CONNECT_TIMEOUT_SECONDS = 3;

export interface BunPostgresQueryClientOptions {
  /** Maximum pooled connections (forwarded to `Bun.SQL`). */
  max?: number;
  /** Maximum idle connection lifetime in seconds (forwarded to `Bun.SQL`). */
  idleTimeout?: number;
  /** Connection establishment timeout in seconds (default `POSTGRES_CONNECT_TIMEOUT_SECONDS`). */
  connectionTimeout?: number;
  /** Maximum connection lifetime in seconds (forwarded to `Bun.SQL`). */
  maxLifetime?: number;
  /** TLS/SSL mode or options forwarded to `Bun.SQL`. */
  tls?: boolean | "disable" | "allow" | "prefer" | "require" | "verify-ca" | "verify-full" | SQL.TLSOptions;
}

export interface BunPostgresQueryClient extends PostgresQueryClient {
  end(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Minimal structural subset of `Bun.SQL` / `ReservedSQL` required by the adapter.
 * Allows deterministic unit testing of result/checkout/release semantics without a live DB.
 */
export interface BunSqlReservedLike {
  unsafe(sql: string, values?: unknown[]): Promise<unknown> | unknown;
  release(): Promise<void> | void;
}

export interface BunSqlClientLike {
  unsafe(sql: string, values?: unknown[]): Promise<unknown> | unknown;
  reserve(): Promise<BunSqlReservedLike>;
  close(): Promise<void> | void;
}

type BunSqlResultArrayLike = unknown[] & {
  count?: number | null;
  affectedRows?: number | null;
};

function normalizeBunSqlResult<Row extends Record<string, unknown>>(raw: unknown): PostgresQueryResult<Row> {
  if (Array.isArray(raw)) {
    const typed = raw as BunSqlResultArrayLike;
    const rows = Array.from(typed) as Row[];
    const countVal = typed.count;
    const affectedVal = typed.affectedRows;
    const rowCount =
      typeof countVal === "number" && Number.isFinite(countVal)
        ? countVal
        : typeof affectedVal === "number" && Number.isFinite(affectedVal) && rows.length === 0
          ? affectedVal
          : rows.length;
    return { rows, rowCount };
  }
  if (raw && typeof raw === "object") {
    const obj = raw as { rows?: unknown; count?: unknown; rowCount?: unknown };
    const rows = Array.isArray(obj.rows) ? (obj.rows as Row[]) : [];
    const rowCount =
      typeof obj.count === "number" && Number.isFinite(obj.count)
        ? obj.count
        : typeof obj.rowCount === "number" && Number.isFinite(obj.rowCount)
          ? obj.rowCount
          : rows.length;
    return { rows, rowCount };
  }
  return { rows: [], rowCount: 0 };
}

async function executeUnsafe<Row extends Record<string, unknown>>(
  target: Pick<BunSqlClientLike, "unsafe">,
  text: string,
  params?: readonly unknown[],
): Promise<PostgresQueryResult<Row>> {
  const raw =
    params && params.length > 0 ? await target.unsafe(text, [...params]) : await target.unsafe(text);
  return normalizeBunSqlResult<Row>(raw);
}

/**
 * Wraps a `Bun.SQL` instance (or structurally compatible handle) as a `PostgresQueryClient`
 * with exclusive connection checkout (`reserve()` / idempotent `release()`).
 */
export function wrapBunSqlClient(sql: BunSqlClientLike): BunPostgresQueryClient {
  let closed = false;
  let closePromise: Promise<void> | null = null;

  const end = async (): Promise<void> => {
    if (!closePromise) {
      closed = true;
      closePromise = Promise.resolve(sql.close());
    }
    await closePromise;
  };

  return {
    async query<Row extends Record<string, unknown> = Record<string, unknown>>(
      text: string,
      params?: readonly unknown[],
    ): Promise<PostgresQueryResult<Row>> {
      if (closed) {
        throw new Error("PostgreSQL query client is closed");
      }
      return executeUnsafe<Row>(sql, text, params);
    },

    async connect(): Promise<PostgresCheckedOutClient> {
      if (closed) {
        throw new Error("PostgreSQL query client is closed");
      }
      const reserved = await sql.reserve();
      if (closed) {
        await Promise.resolve(reserved.release()).catch(() => {});
        throw new Error("PostgreSQL query client is closed");
      }
      let released = false;
      return {
        async query<Row extends Record<string, unknown> = Record<string, unknown>>(
          text: string,
          params?: readonly unknown[],
        ): Promise<PostgresQueryResult<Row>> {
          if (released) {
            throw new Error("Cannot query a released PostgreSQL connection");
          }
          return executeUnsafe<Row>(reserved, text, params);
        },
        async release(): Promise<void> {
          if (released) return;
          released = true;
          await reserved.release();
        },
      };
    },

    end,
    close: end,
  };
}

function validatePostgresConnectionUrl(connectionUrl: string): string {
  const trimmed = connectionUrl.trim();
  if (trimmed.length === 0) {
    throw new Error("createBunPostgresQueryClient requires a non-empty PostgreSQL connection URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid PostgreSQL connection URL (expected postgres:// or postgresql:// URI)");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      `Unsupported PostgreSQL connection URL protocol "${parsed.protocol}" (expected postgres: or postgresql:)`,
    );
  }
  const socketHost = parsed.searchParams.get("host")?.trim();
  if (!parsed.hostname && !socketHost) {
    throw new Error("Invalid PostgreSQL connection URL: missing host");
  }
  return trimmed;
}

/**
 * Zero-dependency PostgreSQL adapter backed by Bun's built-in `SQL` client.
 * Never logs or echoes credentials on validation errors.
 */
export function createBunPostgresQueryClient(
  connectionUrl: string,
  options: BunPostgresQueryClientOptions = {},
): BunPostgresQueryClient {
  const validatedUrl = validatePostgresConnectionUrl(connectionUrl);
  const sqlOptions: SQL.PostgresOrMySQLOptions = {
    adapter: "postgres",
    ...(options.max !== undefined ? { max: options.max } : {}),
    ...(options.idleTimeout !== undefined ? { idleTimeout: options.idleTimeout } : {}),
    connectionTimeout: options.connectionTimeout ?? POSTGRES_CONNECT_TIMEOUT_SECONDS,
    ...(options.maxLifetime !== undefined ? { maxLifetime: options.maxLifetime } : {}),
    ...(options.tls !== undefined ? { tls: options.tls } : {}),
  };
  const sql = new SQL(validatedUrl, sqlOptions);
  return wrapBunSqlClient(sql);
}
