import type { NavigateOptions, PortableSessionState, RetirementReason } from "@belljar/contracts";
import type { SessionBackend } from "./backend.ts";
import { assertArrived } from "./refusal.ts";

export interface CapturedState {
  state: PortableSessionState;
  tabUrls: string[];
}

const isWeb = (url: string): boolean => /^https?:\/\//i.test(url);

export async function capture(on: SessionBackend): Promise<CapturedState> {
  const [state, tabs] = await Promise.all([on.handoff().exportState(), on.tabs()]);
  return { state, tabUrls: tabs.flatMap(({ active, url }) => (!active && isWeb(url) ? url : [])) };
}

/** Puts cookies, storage and tabs into a fresh session. */
export async function hydrate(on: SessionBackend, { state, tabUrls }: CapturedState): Promise<void> {
  const handoff = on.handoff();
  const { url, cookies, localStorage, sessionStorage, indexedDb = [] } = state;
  const load = async (to: string, options?: NavigateOptions) =>
    assertArrived(to, await on.goto(to, options), options);
  if (cookies.length)
    await handoff.importState({ ...state, localStorage: {}, sessionStorage: {}, indexedDb: [] });
  if (isWeb(url)) {
    const page = url.replace(/#.*/s, "");
    await load(page);
    if ([localStorage, sessionStorage, indexedDb].some((store) => Object.keys(store).length)) {
      await handoff.importState({ ...state, cookies: [] });
      // Once more, so that the scripts of the page find it when they start.
      await load(page);
    }
    // The same document with a fragment never fires `load`.
    if (page !== url) await load(url, { waitUntil: "commit" });
  }
  if (!tabUrls.length) return;
  const home = (await on.tabs()).find(({ active }) => active);
  for (const tabUrl of tabUrls) await on.openTab(tabUrl);
  if (home) await on.switchTab(home.targetId);
}

/** Resolves every session or closes the ones that opened and rethrows the first failure. */
export async function allOrNothing<T extends { close(reason: RetirementReason): Promise<unknown> }>(
  pending: Promise<T>[],
): Promise<T[]> {
  const settled = await Promise.allSettled(pending);
  const opened = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  const failure = settled.find((r) => r.status === "rejected");
  if (failure) {
    await Promise.allSettled(opened.map((s) => s.close("client_ended")));
    throw failure.reason;
  }
  return opened;
}
