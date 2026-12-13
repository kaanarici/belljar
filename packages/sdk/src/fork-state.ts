import { debuglog } from "node:util";
import type { PortableSessionState } from "@belljar/contracts";
import type { BrowserSession } from "./session.ts";

interface CapturedState {
  state: PortableSessionState;
  tabUrls: string[];
}

const isNavigable = (url: string): boolean => /^https?:\/\//i.test(url);
export async function capture(session: BrowserSession): Promise<CapturedState> {
  const [state, tabs] = await Promise.all([session.handoff().exportState(), session.tabs()]);
  return { state, tabUrls: tabs.filter((t) => !t.active && isNavigable(t.url)).map((t) => t.url) };
}

/** Replays captured cookies, storage, and tabs into a fresh session; closes it on failure. */
export async function hydrate(
  session: BrowserSession,
  { state, tabUrls }: CapturedState,
): Promise<BrowserSession> {
  try {
    const handoff = session.handoff();
    const hasStorage =
      Object.keys(state.localStorage).length +
        Object.keys(state.sessionStorage).length +
        (state.indexedDb?.length ?? 0) >
      0;
    if (state.cookies.length > 0) {
      await handoff.importState({ ...state, localStorage: {}, sessionStorage: {}, indexedDb: [] });
    }
    if (isNavigable(state.url)) {
      const documentUrl = state.url.split("#", 1)[0] ?? state.url;
      await session.goto(documentUrl);
      if (hasStorage) {
        await handoff.importState({ ...state, cookies: [] });
        // Reload so page scripts observe the restored storage on first run.
        await session.goto(documentUrl);
      }
      // A fragment-only hop is same-document and never fires `load`.
      if (documentUrl !== state.url) await session.goto(state.url, { waitUntil: "commit" });
    }
    if (tabUrls.length > 0) {
      const home = (await session.tabs()).find((t) => t.active);
      for (const url of tabUrls) await session.newTab(url);
      if (home) await session.switchTab(home.targetId);
    }
    return session;
  } catch (error) {
    await session
      .close("engine_crash")
      .catch(() => debuglog("belljar")("fork-state: Failed to close partially restored fork"));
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
