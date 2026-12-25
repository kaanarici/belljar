// SPDX-License-Identifier: Apache-2.0
// The log of a room: a line of JSON for every request its browser sends, written before the request leaves. The status
// of the response is a second line with the same number, for writes and for reads that failed. A write without one may
// or may not have arrived. A folder has one log for all its rooms, so that the next room knows what was already sent.
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { NOT_ALLOWED } from "../policy/allowlist.ts";
import type { Redacted } from "../policy/secrets.ts";

export const REQUEST_LOG = "requests.jsonl";
/** Whether a request may have changed something at its site. Opening a WebSocket or WebTransport alone does not. */
export const isWrite = (method = "") => !/^(?:GET|HEAD|OPTIONS|SOCKET|TRANSPORT)$/.test(method);
/** Whether the status of a response says that the request failed. A text says why there was no response. */
export const isFailure = (status: number | string) =>
  typeof status === "string" ? status !== "" : status >= 400;
const MAX_TEXT = 2_000;
const short = (text: string) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text);

/** Only the second one says that they are done. The third is also a phone that went to another app for a moment. */
export type PersonEvent = "took over" | "handed back" | "was cut off";

export interface Entry {
  readonly at: string;
  readonly n?: number;
  readonly method?: string;
  readonly url?: string;
  readonly body?: string;
  /** Secrets that were put into the request, by name. */
  readonly secrets?: readonly string[];
  /** The reasons why other secrets were not put in. */
  readonly withheld?: readonly string[];
  /** The status of the response, or why there was none. */
  readonly status?: number | string;
  /** The beginning of the response to a write: a site may report an error with a status of 200. */
  readonly text?: string;
  readonly refused?: string;
  readonly why?: string;
  readonly download?: string;
  /** Why a download is not in the folder, although Chrome completed it. */
  readonly lost?: string;
  readonly person?: PersonEvent;
  /** Closing takes a moment, to save the login and take the last pictures. The room counts as closed from then on. */
  readonly room?: "opened" | "closing" | "closed";
  /** Whether the login was saved when the room closed. */
  readonly login?: LoginOutcome;
}
export interface LoginOutcome {
  readonly name: string;
  readonly isSaved: boolean;
  readonly why?: string;
}

/** The entries in a text. Skips a line that was cut off, for example by a power failure. */
export function parseLog(text: string): Entry[] {
  return text.split("\n").flatMap((line) => {
    try {
      const entry = JSON.parse(line);
      return entry?.at ? [entry] : [];
    } catch {
      return [];
    }
  });
}
const textOf = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
export const readLog = (path: string): Entry[] => parseLog(textOf(path));

/** The last entry that `isIt` accepts; undefined if there is none. A log can be long, and most of it is not read. */
function lastIn(text: string, isIt: (entry: Entry) => unknown): Entry | undefined {
  for (let end = text.length; end > 0; ) {
    const start = text.lastIndexOf("\n", end - 1);
    const [entry] = parseLog(text.slice(start + 1, end));
    if (entry && isIt(entry)) return entry;
    end = start;
  }
  return undefined;
}
/** The last entry about a room opening or closing; undefined if there is none. */
export const lastRoomIn = (path: string) => lastIn(textOf(path), ({ room }) => room);

/** When a person last said that they are done with the browser; undefined if nobody has. */
export const lastHandBackIn = (path: string) =>
  lastIn(textOf(path), ({ person }) => person === "handed back")?.at;

/** Whether a file can be used as a log: it does not exist, is empty, or is one already. */
export function isLog(path: string): boolean {
  const [first = ""] = textOf(path).split("\n", 1);
  return !first || parseLog(first).length > 0;
}

interface SentRequest {
  readonly method: string;
  readonly url: Redacted;
  readonly body?: Redacted | "(a file)";
  readonly secrets?: readonly string[];
  readonly withheld?: readonly string[];
}

export class RequestLog {
  /** How many requests this room has sent. */
  count = 0;
  /** Origins that were requested but are not allowed, and how often. */
  readonly refusedSites = new Map<string, number>();
  lastRefused?: { readonly url: string; readonly why: string };
  #n: number;
  #isClosed = false;

  constructor(
    private readonly path: string,
    start: string,
  ) {
    const before = textOf(path);
    if (before && !before.endsWith("\n")) appendFileSync(path, "\n");
    noteKilledRoom(path);
    // A status has the number of its request, which may be an earlier one. So go back to the last request itself, and
    // take the highest number on the way, as the line of a later request may be damaged.
    this.#n = 0;
    lastIn(before, ({ n = 0, method }) => {
      this.#n = Math.max(this.#n, n);
      return n && method;
    });
    this.#write({ room: "opened", url: start });
  }
  #write(entry: Omit<Entry, "at">): void {
    appendFileSync(this.path, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  }

  /** Returns the number of the request in the log. */
  sent({ method, url, body, secrets = [], withheld = [] }: SentRequest): number {
    this.count += 1;
    this.#n += 1;
    this.#write({
      n: this.#n,
      method,
      url,
      ...(body && { body: short(body) }),
      ...(secrets.length && { secrets }),
      ...(withheld.length && { withheld }),
    });
    return this.#n;
  }
  answered(n: number, status: number | string): void {
    this.#write({ n, status });
  }
  answerText(n: number, text: Redacted): void {
    if (text) this.#write({ n, text: short(text) });
  }
  refused(method: string, url: Redacted, why: string): void {
    this.lastRefused = { url, why };
    if (why === NOT_ALLOWED && /^https?:/.test(url)) {
      const { origin } = new URL(url);
      this.refusedSites.set(origin, (this.refusedSites.get(origin) ?? 0) + 1);
    }
    this.#write({ refused: `${method} ${url}`, why });
  }
  downloaded(download: string, url: Redacted, lost?: string): void {
    this.#write({ download, url, lost });
  }
  person(what: PersonEvent): void {
    this.#write({ person: what });
  }
  closing(why: string): void {
    this.#write({ room: "closing", why });
  }
  closed(why: string, login?: LoginOutcome): void {
    if (!this.#isClosed) this.#write({ room: "closed", why, login });
    this.#isClosed = true;
  }
}

/** Logs the end of a room that was killed and could not do so itself. */
export function noteKilledRoom(path: string): void {
  const last = lastRoomIn(path);
  if (!last || last.room === "closed") return;
  const entry: Entry = { at: new Date().toISOString(), room: "closed", why: "it was killed" };
  appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

const unique = (texts: readonly string[], most: number) => [...new Set(texts)].slice(0, most);

/** Call this before a command runs. The function it returns summarizes in a few lines what the room did since then. */
export function summaryFrom(path: string): (until: number) => Promise<string> {
  const { size } = statSync(path, { throwIfNoEntry: false }) ?? { size: 0 };
  return async (until) => summarize(parseLog(await Bun.file(path).slice(size).text()), until);
}
/** `until` is when the room ends. */
function summarize(entries: readonly Entry[], until: number): string {
  const requests = entries.filter(({ method }) => method);
  const writes = requests.filter(({ method }) => isWrite(method));
  const statuses = new Map(entries.flatMap(({ n, status }) => (status === undefined ? [] : [[n, status]])));
  const inWords = ({ n, method, url }: Entry) => `${method} ${url} (${statuses.get(n) ?? "no answer yet"})`;
  // Identical requests share a line: pages often repeat the same analytics request.
  const shown = [...new Set(writes.map(inWords))];
  const list = shown.length ? `: ${shown.length > 5 ? "… " : ""}${shown.slice(-5).join(", ")}` : "";
  const failed = requests.filter(({ n, method }) => !isWrite(method) && statuses.has(n)).map(inWords);
  const closed = entries.find(({ room }) => room === "closing" || room === "closed");
  const minutes = Math.max(0, Math.round((until - Date.now()) / 60_000));
  const downloads = unique(
    entries.flatMap(({ download, lost }) =>
      download ? [lost ? `${download} (lost: ${lost})` : download] : [],
    ),
    5,
  );
  const refused = entries.flatMap(({ refused, why }) => {
    const [, url = ""] = refused?.split(" ") ?? [];
    return refused ? [`${/^https?:/.test(url) ? new URL(url).origin : url} (${why})`] : [];
  });
  const lines = [
    // "While this ran", because other programs may have sent requests too. "Left" could be read as "remaining".
    `While this ran, the browser sent ${requests.length} requests, ${writes.length} of them writes${list}.`,
    closed ? `The room is closed: ${closed.why}.` : `The room stays open for ${minutes} more minutes.`,
    downloads.length > 0 && `Downloaded: ${downloads.join(", ")}`,
    failed.length > 0 && `Failed: ${unique(failed, 5).join(", ")}`,
    entries.some(({ person }) => person) &&
      "A person had the browser meanwhile. Programs waited, and may have given up on something.",
    ...unique(
      requests.flatMap(({ method, url, withheld = [] }) =>
        withheld.map((why) => `${method} ${url} got the placeholder, not the real value: ${why}`),
      ),
      3,
    ),
    refused.length > 0 && `refused: ${unique(refused, 5).join("; ")}`,
    entries.some(({ why }) => why === NOT_ALLOWED) &&
      'Sites are added when a room is opened: with --allow, or "allow" over HTTP.',
  ];
  return lines.flatMap((line) => (line ? [`[room] ${line}`] : [])).join("\n");
}
