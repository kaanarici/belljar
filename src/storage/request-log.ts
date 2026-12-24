// SPDX-License-Identifier: Apache-2.0
// The log of a room: a line of JSON for every request its browser sends, written before it leaves. The status that the
// site answered is a second line with the same number, for writes and for reads that failed. A write without one may or
// may not have arrived. A folder has one log, whatever rooms it had, so the next one knows what was sent already.
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { NOT_ALLOWED } from "../policy/allowlist.ts";

export const REQUEST_LOG = "requests.jsonl";
/** Whether a request may have changed something at its site. A connection that is opened has not yet. */
export const isWrite = (method = "") => !/^(?:GET|HEAD|OPTIONS|SOCKET|TRANSPORT)$/.test(method);
const MAX_TEXT = 2_000;
const short = (text: string) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text);

export interface Entry {
  readonly at: string;
  readonly n?: number;
  readonly method?: string;
  readonly url?: string;
  readonly body?: string;
  /** Secrets that were put into the request, by name. */
  readonly secrets?: readonly string[];
  /** Why others were not. */
  readonly withheld?: readonly string[];
  /** What the site answered, or why nothing came. */
  readonly status?: number | string;
  /** The beginning of its answer to a write: a site may say no with a status that says yes. */
  readonly text?: string;
  readonly refused?: string;
  readonly why?: string;
  readonly download?: string;
  /** Why a download is not in the folder although Chrome had it. */
  readonly lost?: string;
  readonly person?: string;
  /** Closing takes a moment, for the login and the last pictures. What a program hears then is that it is over. */
  readonly room?: "opened" | "closing" | "closed";
  /** What became of the saved login when the room closed. */
  readonly login?: LoginOutcome;
}
export interface LoginOutcome {
  readonly name: string;
  readonly isSaved: boolean;
  readonly why?: string;
}

/** The entries in a text. A line that was cut off when the power went is none. */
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
export const readLog = (path: string): Entry[] =>
  existsSync(path) ? parseLog(readFileSync(path, "utf8")) : [];

/** How the last room of a log ended; undefined if there was none. */
export const lastRoomIn = (path: string) => readLog(path).findLast(({ room }) => room);

/** Whether a file can be used as a log: it is not there, or empty, or is one. */
export function isLog(path: string): boolean {
  const [first = ""] = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
  return !first || parseLog(first).length > 0;
}

interface SentRequest {
  readonly method: string;
  readonly url: string;
  readonly body?: string;
  readonly secrets?: readonly string[];
  readonly withheld?: readonly string[];
}

export class RequestLog {
  /** Requests of this room. */
  count = 0;
  /** Sites that were asked for and are not allowed, and how often. */
  readonly refusedSites = new Map<string, number>();
  lastRefused?: { readonly url: string; readonly why: string };
  #n: number;
  #isClosed = false;

  constructor(
    private readonly path: string,
    start: string,
  ) {
    const before = existsSync(path) ? readFileSync(path, "utf8") : "";
    if (before && !before.endsWith("\n")) appendFileSync(path, "\n");
    noteKilledRoom(path);
    this.#n = Math.max(0, ...parseLog(before).map(({ n = 0 }) => n));
    this.#write({ room: "opened", url: start });
  }
  #write(entry: Omit<Entry, "at">): void {
    appendFileSync(this.path, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  }

  /** Returns the number of the request. */
  sent({ method, url, body = "", secrets = [], withheld = [] }: SentRequest): number {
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
  answerText(n: number, text: string): void {
    if (text) this.#write({ n, text: short(text) });
  }
  refused(method: string, url: string, why: string): void {
    this.lastRefused = { url, why };
    if (why === NOT_ALLOWED && /^https?:/.test(url)) {
      const { origin } = new URL(url);
      this.refusedSites.set(origin, (this.refusedSites.get(origin) ?? 0) + 1);
    }
    this.#write({ refused: `${method} ${url}`, why });
  }
  downloaded(download: string, url: string, lost?: string): void {
    this.#write({ download, url, lost });
  }
  person(what: "took over" | "handed back"): void {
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

/** For a room that could not say so itself. */
export function noteKilledRoom(path: string): void {
  const last = lastRoomIn(path);
  if (!last || last.room === "closed") return;
  const entry: Entry = { at: new Date().toISOString(), room: "closed", why: "it was killed" };
  appendFileSync(path, `${JSON.stringify(entry)}\n`);
}

const unique = (texts: readonly string[], most: number) => [...new Set(texts)].slice(0, most);

/** To be called before a command runs. What it returns says afterwards, in a few lines, what the room did meanwhile. */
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
  // The same one many times over is one line: pages count their visitors.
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
    // "Left" would read as what remains, and other programs may have run at the same time.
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
