// SPDX-License-Identifier: Apache-2.0
// Runs in the page. What a site keeps in this browser.
import type {
  PortableIndexedDbDatabase,
  PortableIndexedDbEntry,
  PortableIndexedDbStore,
} from "@belljar/contracts";
import { attempt } from "./attempt.ts";

const MAX_DBS = 10;
const MAX_STORES = 20;
const MAX_ENTRIES = 500;
const MAX_BYTES = 1024 * 1024;

/** A page that is no website, as about:blank, throws when it is asked for one. */
function readStore(name: "localStorage" | "sessionStorage"): Record<string, string> {
  const out: Record<string, string> = {};
  // What could be read before Chrome refused counts.
  attempt(() => {
    const store = window[name];
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (key !== null) out[key] = store.getItem(key) ?? "";
    }
  });
  return out;
}
export const storage = () => ({
  url: location.href,
  origin: location.origin,
  localStorage: readStore("localStorage"),
  sessionStorage: readStore("sessionStorage"),
});

function isPlainKey(value: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  return Array.isArray(value) && value.every((item) => isPlainKey(item, depth + 1));
}
/** Nothing in it gets lost on the way through JSON. */
function isPlainJson(value: unknown, depth = 0): boolean {
  if (depth > 16) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (Array.isArray(value)) return value.every((item) => isPlainJson(item, depth + 1));
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.values(value).every((item) => isPlainJson(item, depth + 1));
}
function toJson(value: unknown): string | undefined {
  try {
    return isPlainJson(value) ? JSON.stringify(value) : undefined;
  } catch {
    return undefined;
  }
}

const openDatabase = (name: string): Promise<IDBDatabase | null> =>
  new Promise((resolve) => {
    try {
      const asked = indexedDB.open(name);
      asked.onsuccess = () => resolve(asked.result);
      asked.onerror = () => resolve(null);
      asked.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });

/** As much of a store as `budget` has room for. */
const readObjectStore = (
  db: IDBDatabase,
  name: string,
  budget: { usedBytes: number },
): Promise<PortableIndexedDbStore | null> =>
  new Promise((resolve) => {
    try {
      const store = db.transaction(name, "readonly").objectStore(name);
      const { keyPath, autoIncrement } = store;
      const entries: PortableIndexedDbEntry[] = [];
      const indexes = [...store.indexNames].map((indexName) => {
        const { name, keyPath, unique, multiEntry } = store.index(indexName);
        return { name, keyPath, unique, multiEntry };
      });
      const finish = () =>
        resolve({ name, keyPath, autoIncrement, ...(indexes.length > 0 ? { indexes } : {}), entries });
      const asked = store.openCursor();
      asked.onsuccess = () => {
        const cursor = asked.result;
        if (!cursor || entries.length >= MAX_ENTRIES || budget.usedBytes >= MAX_BYTES) return finish();
        const key = isPlainKey(cursor.primaryKey) ? toJson(cursor.primaryKey) : undefined;
        const value = key === undefined ? undefined : toJson(cursor.value);
        const bytes = (key?.length ?? 0) + (value?.length ?? 0);
        if (key !== undefined && value !== undefined && budget.usedBytes + bytes <= MAX_BYTES) {
          budget.usedBytes += bytes;
          entries.push({ key: JSON.parse(key), value: JSON.parse(value) });
        }
        cursor.continue();
      };
      asked.onerror = finish;
    } catch {
      resolve(null);
    }
  });

export async function indexedDb(): Promise<PortableIndexedDbDatabase[]> {
  if (typeof indexedDB === "undefined") return [];
  const infos = await indexedDB.databases().catch(() => []);
  const budget = { usedBytes: 0 };
  const out: PortableIndexedDbDatabase[] = [];
  for (const { name } of infos.slice(0, MAX_DBS)) {
    if (!name) continue;
    if (budget.usedBytes >= MAX_BYTES) break;
    const db = await openDatabase(name);
    if (!db) continue;
    try {
      const stores: PortableIndexedDbStore[] = [];
      for (const storeName of [...db.objectStoreNames].slice(0, MAX_STORES)) {
        if (budget.usedBytes >= MAX_BYTES) break;
        const store = await readObjectStore(db, storeName, budget);
        if (store) stores.push(store);
      }
      out.push({ name: db.name, version: db.version, stores });
    } finally {
      db.close();
    }
  }
  return out;
}
