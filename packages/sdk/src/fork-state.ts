import { ignored, type PortableSessionState } from "@belljar/contracts";
import type { BrowserSession } from "./session.ts";

interface CapturedState {
  state: PortableSessionState;
  tabUrls: string[];
}

const isWeb = (url: string): boolean => /^https?:\/\//i.test(url);

export async function capture(session: BrowserSession): Promise<CapturedState> {
  const [state, tabs] = await Promise.all([session.handoff().exportState(), session.tabs()]);
  return { state, tabUrls: tabs.flatMap(({ active, url }) => (!active && isWeb(url) ? url : [])) };
}

/** Puts cookies, storage and tabs into a fresh session. Closes it if that fails. */
export async function hydrate(
  session: BrowserSession,
  { state, tabUrls }: CapturedState,
): Promise<BrowserSession> {
  try {
    const handoff = session.handoff();
    const { url, cookies, localStorage, sessionStorage, indexedDb = [] } = state;
    if (cookies.length)
      await handoff.importState({ ...state, localStorage: {}, sessionStorage: {}, indexedDb: [] });
    if (isWeb(url)) {
      const page = url.replace(/#.*/s, "");
      await session.goto(page);
      if ([localStorage, sessionStorage, indexedDb].some((store) => Object.keys(store).length)) {
        await handoff.importState({ ...state, cookies: [] });
        // Once more, so that the scripts of the page find it when they start.
        await session.goto(page);
      }
      // The same document with a fragment never fires `load`.
      if (page !== url) await session.goto(url, { waitUntil: "commit" });
    }
    if (tabUrls.length) {
      const home = (await session.tabs()).find(({ active }) => active);
      for (const tabUrl of tabUrls) await session.newTab(tabUrl);
      if (home) await session.switchTab(home.targetId);
    }
    return session;
  } catch (error) {
    await session.close("engine_crash").catch(ignored("fork: close"));
    throw error;
  }
}

/** Resolves every session or closes the ones that opened and rethrows the first failure. */
export async function allOrNothing(pending: Promise<BrowserSession>[]): Promise<BrowserSession[]> {
  const settled = await Promise.allSettled(pending);
  const opened = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  const failure = settled.find((r) => r.status === "rejected");
  if (failure) {
    await Promise.allSettled(opened.map((s) => s.close("client_ended")));
    throw failure.reason;
  }
  return opened;
}
