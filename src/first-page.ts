// SPDX-License-Identifier: Apache-2.0
// The first page of a room, or why it cannot be had.
import type { Line } from "./line.ts";
import { NOT_A_SITE, type RoomRecord } from "./record.ts";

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
  line: Line,
  targetId: string,
  start: string,
  record: RoomRecord,
): Promise<FirstPage | undefined> {
  const { sessionId } = await line.send<{ sessionId: string }>("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  const until = Date.now() + FIRST_PAGE_MS;
  const going = line.send<{ errorText?: string; isDownload?: boolean }>(
    "Page.navigate",
    { url: start },
    sessionId,
  );
  const went = await Promise.race([going, Bun.sleep(FIRST_PAGE_MS)]);
  if (went?.errorText && !went.isDownload) {
    const { url, why } = record.lastHeld ?? {};
    if (why === NOT_A_SITE)
      throw new Error(`${start} leads to ${url}, which is not a site of this room: allow it too`);
    throw new Error(`${start} cannot be had: ${why ?? went.errorText}`);
  }
  let found = "";
  for (; !found && !went?.isDownload && Date.now() < until; await Bun.sleep(10)) {
    // It fails while one document makes way for the next.
    const answer = await line
      .send<{ result: { value?: string } }>("Runtime.evaluate", { expression: WHERE }, sessionId)
      .catch(() => undefined);
    found = answer?.result.value ?? "";
  }
  await line.send("Target.detachFromTarget", { sessionId });
  return found ? JSON.parse(found) : undefined;
}
