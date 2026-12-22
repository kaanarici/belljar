// SPDX-License-Identifier: Apache-2.0
// Tells "the intent database is down, retry" apart from a bug.

const CATALOG_SQLITE_CODES = [
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
  "SQLITE_IOERR",
  "SQLITE_CANTOPEN",
  "SQLITE_PROTOCOL",
  "SQLITE_ABORT",
  "SQLITE_INTERRUPT",
] as const;

const CATALOG_EXACT_CODES = new Set([
  "57P01",
  "57P02",
  "57P03",
  "ERR_POSTGRES_CONNECTION_CLOSED",
  "ERR_POSTGRES_CONNECTION_FAILED",
  "ERR_POSTGRES_CONNECTION_REFUSED",
  "ERR_POSTGRES_CONNECTION_TIMEOUT",
]);

const CATALOG_MESSAGE_RE =
  /database is locked|database is closed|database has closed|cannot open database|disk i\/o error|postgresql query client is closed|connection terminated|terminating connection|cannot connect now/i;

function matchesCatalogError(error: unknown, depth: number): boolean {
  if (!error || depth > 3) return false;
  if (typeof error === "object") {
    const record = error as { code?: unknown; errno?: unknown; cause?: unknown };
    // Bun reports server errors as `code: "ERR_POSTGRES_SERVER_ERROR"` with the SQLSTATE in `errno`.
    for (const code of [record.code, record.errno]) {
      if (typeof code !== "string") continue;
      if (CATALOG_EXACT_CODES.has(code)) return true;
      if (/^(08|53)[0-9A-Z]{3}$/.test(code)) return true;
      if (CATALOG_SQLITE_CODES.some((p) => code === p || code.startsWith(`${p}_`))) return true;
    }
    if (record.cause !== undefined && matchesCatalogError(record.cause, depth + 1)) return true;
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message.length > 0 && CATALOG_MESSAGE_RE.test(message);
}

/** Classifies storage/connection failures from the router's intent catalog store. */
export function isCatalogUnavailableError(error: unknown): boolean {
  return matchesCatalogError(error, 0);
}
