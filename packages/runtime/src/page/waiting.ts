// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Waits for an address or a text without asking again and again.
import { attempt, bodyOf, rootElementOf, shownTextOf } from "@belljar/engine/page";
import { ownTimeout } from "./pending.ts";
import { type Doing, doingOf } from "./settle.ts";
import { current } from "./watching.ts";

export interface Awaited {
  readonly urlContains?: string;
  readonly textContains?: string;
  readonly timeoutMs?: number;
}
const DEFAULT_MS = 200;

function says(view: Window, words: string): boolean {
  const doc = attempt(() => view.document);
  // A frame of another site.
  if (!doc) return false;
  const body = bodyOf(doc);
  if (body && shownTextOf(body).includes(words)) return true;
  for (let i = 0; i < view.frames.length; i++) {
    const inner = view.frames[i];
    if (inner && says(inner, words)) return true;
  }
  return false;
}

/** Resolves when the URL and the text are there, or the time is over. */
export function waitPredicate({ urlContains = "", textContains = "", timeoutMs = DEFAULT_MS }: Awaited) {
  const isThere = () =>
    (!urlContains || location.href.includes(urlContains)) && (!textContains || says(window, textContains));
  /** `doing`: the page was asked to leave before that, and nobody can ask it for this any more. */
  type Answer = { readonly matched: boolean; readonly url: string; readonly doing?: Doing };
  if (isThere()) return Promise.resolve<Answer>({ matched: true, url: location.href });
  return new Promise<Answer>((resolve) => {
    const look = () => {
      if (isThere()) finish(true);
    };
    const observer = new MutationObserver(look);
    const timer = ownTimeout(() => finish(isThere()), Math.max(1, timeoutMs));
    const finish = (matched: boolean, doing?: Doing) => {
      clearTimeout(timer);
      observer.disconnect();
      window.removeEventListener("hashchange", look);
      window.removeEventListener("popstate", look);
      watched?.onLeaving.delete(leave);
      resolve({ matched, url: location.href, doing });
    };
    const watched = current();
    const leave = () => watched && finish(false, doingOf(watched));
    watched?.onLeaving.add(leave);
    window.addEventListener("hashchange", look);
    window.addEventListener("popstate", look);
    const root = rootElementOf(document);
    if (root)
      observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
  });
}
