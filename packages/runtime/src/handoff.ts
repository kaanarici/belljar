// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { ControlAuthError } from "@belljar/contracts";
import {
  AUTOMATION,
  READ_PORTABLE_INDEXEDDB_EXPR,
  READ_PORTABLE_STORAGE_EXPR,
  type WriterGate,
} from "@belljar/engine/internal";
import type { CdpSessionBridge } from "./cdp-bridge.ts";
import { ActionRefusalError } from "./executor/target.ts";
import { detectHandoff, type PortableStorageProbe } from "./handoff-detection.ts";

const STATE_COOKIES_TIMEOUT_MS = 5_000;
const STATE_INDEXEDDB_TIMEOUT_MS = 3_000;

async function withTimeoutFallback<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.catch(() => fallback),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function buildRestoreIndexedDbScript(
  databases: readonly Contracts.PortableIndexedDbDatabase[],
  expectedOrigin?: string,
): string {
  const payload = JSON.stringify(databases);
  const originGuard = expectedOrigin
    ? `if (location.origin !== ${JSON.stringify(expectedOrigin)}) return false;`
    : "";
  return `(async () => {
    ${originGuard}
    if (typeof indexedDB === "undefined") return false;
    const dbs = ${payload};
    for (const dbSpec of dbs) {
      if (!dbSpec || typeof dbSpec.name !== "string" || !dbSpec.name) continue;
      const version = typeof dbSpec.version === "number" && dbSpec.version >= 1 ? Math.floor(dbSpec.version) : 1;
      const stores = Array.isArray(dbSpec.stores) ? dbSpec.stores : [];
      const db = await new Promise((resolve) => {
        try {
          const req = indexedDB.open(dbSpec.name, version);
          req.onupgradeneeded = () => {
            const d = req.result;
            for (const s of stores) {
              if (!s || typeof s.name !== "string") continue;
              let os;
              if (!d.objectStoreNames.contains(s.name)) {
                const opts = {};
                if (s.keyPath !== undefined && s.keyPath !== null) opts.keyPath = s.keyPath;
                if (s.autoIncrement) opts.autoIncrement = true;
                os = d.createObjectStore(s.name, opts);
              } else {
                os = req.transaction ? req.transaction.objectStore(s.name) : null;
              }
              if (os && Array.isArray(s.indexes)) {
                for (const idx of s.indexes) {
                  if (!idx || typeof idx.name !== "string" || os.indexNames.contains(idx.name)) continue;
                  try {
                    os.createIndex(idx.name, idx.keyPath, {
                      unique: Boolean(idx.unique),
                      multiEntry: Boolean(idx.multiEntry),
                    });
                  } catch {}
                }
              }
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
          req.onblocked = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
      if (!db) continue;
      try {
        for (const s of stores) {
          if (!s || !db.objectStoreNames.contains(s.name) || !Array.isArray(s.entries) || s.entries.length === 0) continue;
          await new Promise((resolve) => {
            try {
              const tx = db.transaction(s.name, "readwrite");
              const store = tx.objectStore(s.name);
              const inlineKey = store.keyPath !== null && store.keyPath !== undefined;
              for (const entry of s.entries) {
                try {
                  if (inlineKey || entry.key === undefined) store.put(entry.value);
                  else store.put(entry.value, entry.key);
                } catch {}
              }
              tx.oncomplete = () => resolve(true);
              tx.onerror = () => resolve(false);
              tx.onabort = () => resolve(false);
            } catch {
              resolve(false);
            }
          });
        }
      } finally {
        try { db.close(); } catch {}
      }
    }
    return true;
  })()`;
}

type RawCdpCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
};

export function mapCdpCookiesToPortable(
  raw: readonly RawCdpCookie[] | undefined,
): Contracts.SessionCookieState[] {
  return (raw ?? []).map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    ...(c.expires !== undefined ? { expires: c.expires } : {}),
    ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
    ...(c.secure !== undefined ? { secure: c.secure } : {}),
    ...(c.sameSite !== undefined ? { sameSite: c.sameSite } : {}),
  }));
}

export async function setPortableCookies(
  bridge: CdpSessionBridge,
  cookies: readonly Contracts.SessionCookieState[],
): Promise<void> {
  if (cookies.length === 0) return;
  await bridge.send("Network.setCookies", {
    cookies: cookies.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || "/",
      ...(c.expires !== undefined && c.expires > 0 ? { expires: c.expires } : {}),
      ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
      ...(c.secure !== undefined ? { secure: c.secure } : {}),
      ...(c.sameSite !== undefined ? { sameSite: c.sameSite } : {}),
    })),
  });
}

export function buildRestoreWebStorageScript(
  origin: string,
  localStorage: Record<string, string>,
  sessionStorage: Record<string, string>,
  indexedDb?: readonly Contracts.PortableIndexedDbDatabase[],
): string {
  const idbSnippet =
    indexedDb && indexedDb.length > 0 ? `void (${buildRestoreIndexedDbScript(indexedDb, origin)});` : "";
  return `(() => {
    if (location.origin !== ${JSON.stringify(origin)}) return false;
    try {
      for (const [k, v] of Object.entries(${JSON.stringify(localStorage)})) window.localStorage.setItem(k, String(v));
    } catch {}
    try {
      for (const [k, v] of Object.entries(${JSON.stringify(sessionStorage)})) window.sessionStorage.setItem(k, String(v));
    } catch {}
    ${idbSnippet}
    return true;
  })()`;
}

export class HandoffController {
  private readonly control: Contracts.BrowserControl;
  private readonly bridge: CdpSessionBridge | null;
  readonly writers: WriterGate;
  private readonly _events: Contracts.HandoffEvent[] = [];

  constructor(control: Contracts.BrowserControl, bridge: CdpSessionBridge | null, writers: WriterGate) {
    this.control = control;
    this.bridge = bridge;
    this.writers = writers;
  }

  /** Metadata only: `paused_for_human` while a pause, an interval or a stop keeps automation from writing. */
  get state(): Contracts.HandoffState {
    return this.writers.paused ? "paused_for_human" : "active";
  }

  events(): Contracts.HandoffEvent[] {
    return [...this._events];
  }

  async detect(lastHttpStatus?: number): Promise<Contracts.HandoffDetection> {
    return detectHandoff(this.control, lastHttpStatus, this.bridge);
  }

  async exportState(): Promise<Contracts.PortableSessionState> {
    const pageInfo = this.bridge
      ? await this.bridge.runReadOnlyProbe<PortableStorageProbe>({ kind: "portable_storage" })
      : await this.control.evaluateIsolated<PortableStorageProbe>(READ_PORTABLE_STORAGE_EXPR);

    let cookies: Contracts.SessionCookieState[] = [];
    if (this.bridge) {
      const res = await withTimeoutFallback(
        this.bridge.send<{ cookies?: RawCdpCookie[] }>("Network.getCookies", {
          urls: pageInfo.url.startsWith("http") ? [pageInfo.url] : [],
        }),
        STATE_COOKIES_TIMEOUT_MS,
        { cookies: [] },
      );
      cookies = mapCdpCookiesToPortable(res.cookies);
    } else if (pageInfo.documentCookie) {
      const host = new URL(pageInfo.url).hostname;
      cookies = pageInfo.documentCookie
        .split(";")
        .map((part) => part.trim())
        .filter(Boolean)
        .map((pair) => {
          const eq = pair.indexOf("=");
          const name = eq === -1 ? pair : pair.slice(0, eq);
          const value = eq === -1 ? "" : pair.slice(eq + 1);
          return { name, value, domain: host, path: "/" };
        });
    }

    let indexedDb: Contracts.PortableIndexedDbDatabase[] | undefined;
    if (pageInfo.origin.startsWith("http")) {
      const rawIdb = await withTimeoutFallback(
        this.bridge
          ? this.bridge.runReadOnlyProbe<Contracts.PortableIndexedDbDatabase[]>({
              kind: "portable_indexeddb",
            })
          : this.control.evaluateIsolated<Contracts.PortableIndexedDbDatabase[]>(
              READ_PORTABLE_INDEXEDDB_EXPR,
            ),
        STATE_INDEXEDDB_TIMEOUT_MS,
        [],
      );
      if (Array.isArray(rawIdb) && rawIdb.length > 0) {
        indexedDb = rawIdb;
      }
    }

    return {
      origin: pageInfo.origin,
      url: pageInfo.url,
      exportedAtMs: Date.now(),
      cookies,
      localStorage: pageInfo.localStorage,
      sessionStorage: pageInfo.sessionStorage,
      ...(indexedDb ? { indexedDb } : {}),
    };
  }

  async importState(state: Contracts.PortableSessionState): Promise<void> {
    using _w = this.writers.enter(AUTOMATION);
    await this.applyState(state);
  }

  private async applyState(state: Contracts.PortableSessionState): Promise<void> {
    if (this.bridge) {
      this.bridge.assertMutation("importState");
    } else if (this.control.role === "observer") {
      throw new ControlAuthError(
        "observer_mutation_forbidden",
        this.control.leaseId,
        'observer role cannot execute "importState"',
      );
    } else if (this.control.capability === "read") {
      throw new ControlAuthError(
        "capability_exceeded",
        this.control.leaseId,
        'read-only capability cannot execute "importState"',
      );
    }

    if (this.bridge) {
      await setPortableCookies(this.bridge, state.cookies);
    }

    const expectedOrigin = state.origin;
    if (!expectedOrigin || expectedOrigin === "null") {
      await this.control.evaluateIsolated("false");
      return;
    }

    await this.control.evaluateIsolated(
      buildRestoreWebStorageScript(expectedOrigin, state.localStorage, state.sessionStorage),
    );
    if (state.indexedDb && state.indexedDb.length > 0) {
      await this.control.evaluateIsolated(buildRestoreIndexedDbScript(state.indexedDb, expectedOrigin));
    }
  }

  /**
   * `review: true`: someone has been shown the page, so only their return, or a reviewed resume, ends the pause.
   * `review: false`: that review ended without approval; nobody writes until the next one.
   */
  async pause(
    reason: Contracts.HandoffReason = "manual",
    options: { review?: boolean } = {},
  ): Promise<{ state: Contracts.HandoffState }> {
    const before = this.state;
    this.writers.pause();
    if (options.review) this.writers.requireReview();
    else if (options.review === false) this.writers.declineReview();
    if (before !== "paused_for_human")
      this._events.push({ state: "paused_for_human", reason, atMs: Date.now() });
    return { state: this.state };
  }

  /**
   * Takes control back for automation. An interval with writes its owner did not close needs `reviewed`;
   * `updatedState` is applied as the first automation write of the new turn.
   */
  async resume(
    updatedState?: Contracts.PortableSessionState,
    options: { reviewed?: boolean } = {},
  ): Promise<Omit<Contracts.HandoffResumeResult, "snapshot">> {
    if (!this.writers.paused) {
      throw new ActionRefusalError("controller_busy", "No paused session available to resume");
    }
    const taken = this.writers.takeBack(options);
    if (updatedState) {
      try {
        await this.importState(updatedState);
      } catch (error) {
        // A restore that did not apply leaves the session paused, as it was before the call.
        this.writers.pause();
        throw error;
      }
    }
    this._events.push({ state: "resumed", atMs: Date.now() });
    return {
      state: "resumed",
      turn: this.writers.turn,
      ...(taken.interval ? { interval: taken.interval } : {}),
    };
  }

  /** Ends a pause nobody used. After a person wrote, the session stays paused until `resume`. */
  async cancel(): Promise<{ state: Contracts.HandoffState }> {
    if (this.writers.paused) {
      this.writers.cancelPause();
      if (!this.writers.paused) this._events.push({ state: "active", atMs: Date.now() });
    }
    return { state: this.state };
  }
}
