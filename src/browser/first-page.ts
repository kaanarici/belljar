// SPDX-License-Identifier: Apache-2.0
// The first page of a room, or why it cannot be had.
import { NOT_ALLOWED } from "../policy/allowlist.ts";
import type { RequestLog } from "../storage/request-log.ts";
import type { DevTools } from "./devtools.ts";

const FIRST_PAGE_MS = 10_000;
const WHERE = `document.readyState !== "loading" && location.href !== "about:blank" ? JSON.stringify({
  url: location.href, title: document.title, status: performance.getEntriesByType("navigation")[0]?.responseStatus,
}) : ""`;

export interface FirstPage {
  readonly url: string;
  readonly title: string;
  /** What the site answered: 200, 404. */
  readonly status?: number;
}

/** Goes to the first page and returns once it can be read, so that nobody comes into a room before it. Nothing if it
 * takes too long; an error if it cannot be had, as nobody can do anything with a page of Chrome's that says so. */
export async function goToFirst(
  devtools: DevTools,
  /** The room's own with the page. */
  sessionId: string | undefined,
  start: string,
  log: RequestLog,
): Promise<FirstPage | undefined> {
  const until = Date.now() + FIRST_PAGE_MS;
  const navigation = devtools.send<{ errorText?: string; isDownload?: boolean }>(
    "Page.navigate",
    { url: start },
    sessionId,
  );
  const late = Bun.sleep(FIRST_PAGE_MS).then(() => undefined);
  const result = await Promise.race([navigation, late]);
  if (result?.errorText && !result.isDownload) {
    const { url, why } = log.lastRefused ?? {};
    if (why === NOT_ALLOWED)
      throw new Error(`${start} leads to ${url}, which is not a site of this room: allow it too`);
    throw new Error(`${start} cannot be had: ${why ?? result.errorText}`);
  }
  let found = "";
  for (; !found && !result?.isDownload && Date.now() < until; await Bun.sleep(10)) {
    // It fails while one document makes way for the next.
    const evaluation = devtools
      .send<{ result: { value?: string } }>("Runtime.evaluate", { expression: WHERE }, sessionId)
      .catch(() => undefined);
    // A page that is busy does not answer.
    const answer = await Promise.race([evaluation, late]);
    found = answer?.result.value ?? "";
  }
  return found ? JSON.parse(found) : undefined;
}
