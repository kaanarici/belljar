// SPDX-License-Identifier: Apache-2.0
// What a site keeps in the browser about its visitor: cookies, storage and databases, to take along and bring back.
import type * as Contracts from "@belljar/contracts";
import { ignored, settlesWithin } from "@belljar/contracts";
import type { QuietBrowserControl } from "@belljar/engine";
import { PAGE_FACTS } from "@belljar/engine/internal";
import { normalizeAllowedOrigins, ProfileError } from "./profiles.ts";

const COOKIES_MS = 5_000;
const DATABASES_MS = 3_000;

type Stored = Pick<Contracts.PortableSessionState, "origin" | "localStorage"> &
  Partial<Pick<Contracts.PortableSessionState, "sessionStorage" | "indexedDb">>;

/**
 * Puts storage back, if the document is one of its origin. Runs in the page. Every database is opened before the page
 * can ask for it, and filled in one go, so the page never finds half of it.
 */
const restoreScript = ({
  origin,
  localStorage,
  sessionStorage = {},
  indexedDb = [],
}: Stored) => `(async () => {
  if (location.origin !== ${JSON.stringify(origin)}) return false;
  for (const [store, items] of [["localStorage", ${JSON.stringify(localStorage)}], ["sessionStorage", ${JSON.stringify(sessionStorage)}]]) {
    try {
      for (const [name, value] of Object.entries(items)) window[store].setItem(name, String(value));
    } catch {}
  }
  const list = (value) => (Array.isArray(value) ? value : []);
  const restore = ({ name, version, stores }) => new Promise((resolve) => {
    const request = indexedDB.open(name, version >= 1 ? Math.floor(version) : 1);
    request.onerror = request.onblocked = resolve;
    request.onupgradeneeded = () => {
      const { result: db, transaction } = request;
      for (const { name, keyPath, autoIncrement, indexes } of list(stores)) {
        const options = { ...(keyPath != null && { keyPath }), ...(autoIncrement && { autoIncrement }) };
        const store = db.objectStoreNames.contains(name) ? transaction.objectStore(name) : db.createObjectStore(name, options);
        for (const { name, keyPath, unique = false, multiEntry = false } of list(indexes))
          if (!store.indexNames.contains(name)) store.createIndex(name, keyPath, { unique, multiEntry });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      const filled = list(stores).filter(({ name, entries }) => db.objectStoreNames.contains(name) && list(entries).length);
      if (!filled.length) return resolve(db.close());
      const change = db.transaction(filled.map(({ name }) => name), "readwrite");
      change.oncomplete = change.onabort = () => resolve(db.close());
      for (const { name, entries } of filled) {
        const store = change.objectStore(name);
        for (const { key, value } of entries) {
          try {
            // One entry that does not fit must not undo the others.
            store.put(value, store.keyPath === null ? key : undefined).onerror = (event) => event.preventDefault();
          } catch {}
        }
      }
    };
  });
  await Promise.allSettled(list(${JSON.stringify(indexedDb)}).map(async (database) => restore(database)));
  return true;
})()`;

async function readCookies(
  control: QuietBrowserControl,
  urls: string[],
): Promise<Contracts.SessionCookieState[]> {
  const { cookies } = await control.send<{ cookies: Contracts.SessionCookieState[] }>("Network.getCookies", {
    urls,
  });
  return cookies.map(({ name, value, domain, path, expires, httpOnly, secure, sameSite }) => ({
    name,
    value,
    domain,
    path,
    expires,
    httpOnly,
    secure,
    sameSite,
  }));
}

async function writeCookies(
  control: QuietBrowserControl,
  cookies: readonly Contracts.SessionCookieState[],
): Promise<void> {
  if (!cookies.length) return;
  // Chrome gives a session cookie the expiry -1 and takes none back.
  const usable = cookies.map(({ path, expires = 0, ...cookie }) => ({
    ...cookie,
    path: path || "/",
    expires: expires > 0 ? expires : undefined,
  }));
  await control.send("Network.setCookies", { cookies: usable });
}

async function within<T>(work: Promise<T>, ms: number, otherwise: T): Promise<T> {
  return (await settlesWithin(work, ms)) ? work.catch(() => otherwise) : otherwise;
}

/** The page's own state. A page that does not answer in time gives what it has. */
export async function exportState(control: QuietBrowserControl): Promise<Contracts.PortableSessionState> {
  const page = await control.call<Omit<Contracts.PortableSessionState, "exportedAtMs" | "cookies">>(
    PAGE_FACTS,
    "storage",
  );
  const { origin, url, localStorage, sessionStorage } = page;
  const isSite = url.startsWith("http");
  const cookies = isSite ? await within(readCookies(control, [url]), COOKIES_MS, []) : [];
  const read = () => control.call<Contracts.PortableIndexedDbDatabase[]>(PAGE_FACTS, "indexedDb");
  const databases = isSite ? await within(read(), DATABASES_MS, []) : [];
  const indexedDb = databases.length ? databases : undefined;
  return { origin, url, exportedAtMs: Date.now(), cookies, localStorage, sessionStorage, indexedDb };
}

/** Cookies count from the next request. Storage only fits a page that is on its origin. */
export async function importState(
  control: QuietBrowserControl,
  state: Contracts.PortableSessionState,
): Promise<void> {
  control.assertOpen("importState");
  await writeCookies(control, state.cookies);
  if (state.origin && state.origin !== "null") await control.evaluateIsolated(restoreScript(state));
}

/** What a profile holds, and whose it is. */
export interface Captured {
  readonly data: Contracts.ProfileBundleData;
  readonly allowedOrigins: readonly string[];
}

/**
 * What a profile keeps: the cookies of its origins, and the storage of the page if it is one of theirs. Its origins
 * are those the session names in its allow list and, where that is the whole internet, the page's. What the session
 * began with stays, or a visit to one site would lose the login at another.
 */
export async function captureProfile(
  control: QuietBrowserControl,
  wanted: readonly string[] = [],
  before?: Captured,
): Promise<Captured> {
  const { url, origin, localStorage, sessionStorage, indexedDb } = await exportState(control);
  if (!url.startsWith("http"))
    throw new ProfileError(
      "no_page",
      "Nothing was saved: the session is on a blank page. Open the site and sign in first",
    );
  const { allowedOrigins: named = [], allowLoopbackOrigins = [] } = control.options.egressPolicy;
  const own = [...named, ...allowLoopbackOrigins].filter((one) => !one.includes("*"));
  const allowedOrigins = normalizeAllowedOrigins(
    wanted.length ? wanted : [...own, origin, ...(before?.allowedOrigins ?? [])],
  );
  const cookies = await readCookies(control, allowedOrigins);
  const others = (before?.data.origins ?? []).filter((one) => one.origin !== origin);
  const origins = [{ origin, localStorage, sessionStorage, indexedDb }, ...others].filter((one) =>
    allowedOrigins.includes(one.origin),
  );
  const isEmpty = (one: Contracts.ProfileOriginStorage) =>
    [one.localStorage, one.sessionStorage ?? {}, one.indexedDb ?? []].every(
      (kept) => !Object.keys(kept).length,
    );
  if (!cookies.length && origins.every(isEmpty))
    throw new ProfileError(
      "empty",
      `Nothing was saved: ${allowedOrigins.join(", ")} set no cookies and stored nothing. Sign in first`,
    );
  return { data: { cookies, origins, savedAtMs: Date.now() }, allowedOrigins };
}

/** Brings a profile back: cookies now, and storage when the first page of each origin loads. */
export async function restoreProfile(
  control: QuietBrowserControl,
  data: Contracts.ProfileBundleData,
  wanted: readonly string[] = [],
): Promise<void> {
  control.assertOpen("restoreProfile");
  const allowed = new Set(normalizeAllowedOrigins(wanted));
  const hosts = [...allowed].map((origin) => URL.parse(origin)?.hostname.toLowerCase() ?? "");
  const isAllowed = ({ domain }: Contracts.SessionCookieState) => {
    const site = domain.replace(/^\./, "").toLowerCase();
    return !allowed.size || hosts.some((host) => host === site || host.endsWith(`.${site}`));
  };
  await writeCookies(control, data.cookies.filter(isAllowed));
  for (const stored of data.origins) {
    if (allowed.size && !allowed.has(stored.origin)) continue;
    const source = `${restoreScript(stored)};`;
    const { identifier } = await control.send<{ identifier: string }>(
      "Page.addScriptToEvaluateOnNewDocument",
      {
        source,
      },
    );
    // Once is enough: what the site changes later must not be put back.
    const off = control.on("Page.frameNavigated", ({ frame }) => {
      const { url = "", parentId } = frame as { url?: string; parentId?: string };
      if (parentId || URL.parse(url)?.origin !== stored.origin) return;
      off();
      control
        .send("Page.removeScriptToEvaluateOnNewDocument", { identifier })
        .catch(ignored("page state: restored script"));
    });
  }
}
