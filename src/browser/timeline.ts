// SPDX-License-Identifier: Apache-2.0
// The rows that the player of a recording shows next to the pictures, one for each event in the request log.
import { type Entry, isWrite, readLog } from "../storage/request-log.ts";

interface Row {
  /** Milliseconds since 1970, like the times of the pictures. */
  readonly at: number;
  readonly kind: "write" | "read" | "refused" | "note";
  readonly what: string;
  readonly about: string;
  /** The status of the response. */
  readonly status: number | string;
  /** Everything known about the event, for the tooltip. */
  readonly details: string;
}

/** Removes the scheme and the query, which is often longer than all the rest. */
const short = (url = "") => url.replace(/^\w+:\/\//, "").replace(/\?.*$/, "?…");

export function timeline(entries: readonly Entry[]): Row[] {
  const statuses = new Map(entries.flatMap(({ n, status }) => (status === undefined ? [] : [[n, status]])));
  const texts = new Map(entries.flatMap(({ n, text }) => (text ? [[n, text]] : [])));
  return entries.flatMap((entry): Row[] => {
    const { n, method, url, body, refused, why, person, room } = entry;
    const at = Date.parse(entry.at);
    if (person) return [{ at, kind: "note", what: "Person", about: person, status: "", details: "" }];
    if (room === "closing") return [];
    if (room)
      return [
        { at, kind: "note", what: "Room", about: `${room} ${why ?? short(url)}`, status: "", details: "" },
      ];
    if (refused) {
      const about = short(refused.split(" ")[1]);
      return [{ at, kind: "refused", what: "Refused", about, status: "", details: `${refused}\n\n${why}` }];
    }
    if (!method) return [];
    const details = [url, body, texts.get(n)].filter(Boolean).join("\n\n");
    const kind = isWrite(method) ? "write" : "read";
    return [{ at, kind, what: method, about: short(url), status: statuses.get(n) ?? "", details }];
  });
}

/** A script, because a page that is opened from a folder cannot read any other kind of file. */
export const TIMELINE_FILE = "timeline.js";
export const timelineScript = (logFile: string) =>
  `const timeline = ${JSON.stringify(timeline(readLog(logFile))).replaceAll("<", "\\u003c")};\n`;
