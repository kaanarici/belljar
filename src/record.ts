// SPDX-License-Identifier: Apache-2.0
// What left the room, one line each, written before it leaves. What the site said to a write, or to a read that failed,
// is a second line with the same number: a write without one may or may not have arrived. A folder has one record,
// whatever rooms it had.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

export const NOT_A_SITE = "not a site of this room";
export const READ_ONLY = "this room only reads";
export const READS = /^(?:GET|HEAD|OPTIONS)$/;
/** So much of a text is kept. */
const SHOWN = 2_000;
/** By characters, of which an emoji is one and not two. If the text is only the beginning, `bytes` is how long all is. */
const short = (text = "", bytes?: number) => {
  const shown = [...text.slice(0, SHOWN * 2)].slice(0, SHOWN).join("");
  if (bytes) return `${shown}… (${bytes} bytes)`;
  if (shown.length === text.length) return text || undefined;
  const all = text.length - (text.match(/[\ud800-\udbff]/g)?.length ?? 0);
  return `${shown}… (${all} characters)`;
};

interface Entry {
  readonly at: string;
  readonly n?: number;
  readonly method?: string;
  readonly url?: string;
  readonly standIns?: readonly string[];
  readonly filled?: readonly string[];
  readonly typed?: string;
  readonly person?: string;
  readonly download?: string;
  readonly answer?: number | string;
  readonly refused?: string;
  readonly why?: string;
  readonly room?: "opened" | "closed";
  readonly login?: string;
}

/** Of the secrets in a request, those that were put in, and why others went as stand-ins. */
export interface SecretsOf {
  readonly filled?: readonly string[];
  readonly standIns?: readonly string[];
}

/** The entries in a piece of a record. A line that was cut off when the power went is none. */
export function readEntries(text: string): Entry[] {
  return text.split("\n").flatMap((line) => {
    try {
      const entry = JSON.parse(line);
      return entry?.at ? [entry] : [];
    } catch {
      return [];
    }
  });
}

/** Whether a file can be a record's: it is not there, or empty, or one. */
export function isRecord(path: string): boolean {
  const [first = ""] = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
  return !first || readEntries(first).length > 0;
}

export class RoomRecord {
  /** By this room. */
  sent = 0;
  /** Sites that something asked for and that are none of this room's, and how often. */
  readonly refused = new Map<string, number>();
  /** What was refused last. */
  lastHeld?: { readonly url: string; readonly why: string };
  /** Stand-ins that a program gave to the browser since their site was last sent something, and that site. */
  #typed: readonly (readonly [name: string, origin: string])[] = [];
  #last = 0;
  #isClosed = false;

  constructor(
    readonly path: string,
    start: string,
  ) {
    noteKilled(path);
    if (existsSync(path)) this.#goOn(readFileSync(path, "utf8"));
    this.#write({ room: "opened", start });
  }
  /** What was sent before is what the next one has to know most of all. */
  #goOn(text: string): void {
    this.#last = readEntries(text).reduce((last, { n = 0 }) => Math.max(last, n), 0);
    if (text && !text.endsWith("\n")) appendFileSync(this.path, "\n");
  }
  #write(line: object): void {
    appendFileSync(this.path, `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`);
  }

  left(method: string, url: string, body?: string, secrets: SecretsOf = {}, bytes?: number): number {
    const { filled, standIns } = secrets;
    this.sent += 1;
    this.#last += 1;
    if (!READS.test(method) || filled)
      this.#typed = this.#typed.filter(([, origin]) => URL.parse(url)?.origin !== origin);
    this.#write({ n: this.#last, method, url, body: short(body, bytes), filled, standIns });
    return this.#last;
  }
  /** A program gave the stand-in of a secret to the browser. It may do so several times on its way into one form. */
  typed(name: string, origin: string): void {
    if (this.#typed.some(([one]) => one === name)) return;
    this.#typed = [...this.#typed, [name, origin]];
    this.#write({ typed: name, url: origin });
  }
  downloaded(download: string, url: string): void {
    this.#write({ download, url });
  }
  /** `to` is where it points to. */
  answered(n: number, status: number | string, to?: string): void {
    this.#write({ n, answer: status, to: short(to) });
  }
  /** What an answer said, once it was through. */
  said(n: number, text: string): void {
    this.#write({ n, text: short(text) ?? "" });
  }
  person(what: string): void {
    this.#write({ person: what });
  }
  held(method: string, url: string, why: string): void {
    this.lastHeld = { url, why };
    if (why === NOT_A_SITE && /^https?:/.test(url)) {
      const { origin } = new URL(url);
      this.refused.set(origin, (this.refused.get(origin) ?? 0) + 1);
    }
    this.#write({ refused: `${method} ${url}`.trim(), why });
  }
  /** `login` is what became of the saved login. */
  closed(why: string, login?: string): void {
    if (!this.#isClosed) this.#write({ room: "closed", why, login });
    this.#isClosed = true;
  }
}

/** For a room that could not say so itself. */
export function noteKilled(path: string): void {
  if (!existsSync(path)) return;
  if (readEntries(readFileSync(path, "utf8")).findLast(({ room }) => room)?.room !== "opened") return;
  const line = { at: new Date().toISOString(), room: "closed", why: "it was killed" };
  appendFileSync(path, `\n${JSON.stringify(line)}\n`);
}

/** The site of "GET https://site/path" or "CONNECT site". */
const hostOf = (refused = "") => URL.parse(refused.split(" ")[1] ?? "")?.origin ?? refused.split(" ")[1];
const several = (texts: readonly string[], most: number) => [...new Set(texts)].slice(0, most);

/** What left the room while something ran, in a line or two; `size` is how long the record was before. */
export async function sinceThen(recordFile: string, size: number, until: number): Promise<string> {
  const entries = readEntries(await Bun.file(recordFile).slice(size).text());
  const left = entries.filter(({ method }) => method);
  const writes = left.filter(({ method = "" }) => !READS.test(method));
  const answers = new Map(entries.flatMap(({ n, answer }) => (answer === undefined ? [] : [[n, answer]])));
  const shown = writes
    .slice(-5)
    // What goes over a socket has no answer of its own.
    .map(({ n, method, url }) =>
      method === "SOCKET" ? `${method} ${url}` : `${method} ${url} (${answers.get(n) ?? "no answer yet"})`,
    );
  const standIns = left.flatMap(({ method, url, standIns = [] }) =>
    standIns.map((why) => `[room] ${method} ${url} got a stand-in, not the real value: ${why}`),
  );
  // Given to a page, whose site was then sent something, but not that.
  const lost = entries.flatMap(({ typed, url: site }, i) => {
    const later = entries
      .slice(i)
      .filter(({ method, url = "" }) => method && URL.parse(url)?.origin === site);
    const hasIt = ({ filled = [], standIns: kept = [] }: Entry) =>
      [...filled, ...kept].some((one) => one.split(" ")[0] === typed);
    return typed && later.some((entry) => writes.includes(entry)) && !later.some(hasIt) ? [typed] : [];
  });
  const downloads = entries.flatMap(({ download }) => download ?? []);
  const held = entries.filter(({ refused }) => refused);
  const refused = held.map(({ refused, why }) => `${hostOf(refused)} (${why})`);
  const closed = entries.find(({ room }) => room === "closed");
  const minutes = Math.max(0, Math.round((until - Date.now()) / 60_000));
  const list = shown.length ? `: ${writes.length > shown.length ? "… " : ""}${shown.join(", ")}` : "";
  return [
    // "Left" reads as what remains, and other programs may have run at the same time.
    `[room] While this ran, the browser sent ${left.length} requests, ${writes.length} of them writes${list}.`,
    closed
      ? `[room] The room is closed: ${closed.why}.`
      : `[room] The room stays open for ${minutes} more minutes.`,
    ...(downloads.length ? [`[room] Downloaded: ${several(downloads, 5).join(", ")}`] : []),
    ...(entries.some(({ person }) => person)
      ? ["[room] A person had the browser meanwhile. Programs waited, and may have given up on something."]
      : []),
    ...several(standIns, 3),
    ...several(lost, 3).map(
      (name) =>
        `[room] ${name} was given to the page, but nothing sent since has it. A page that hashes it first gets the stand-in: there a person signs in once with \`belljar show\`, and --login keeps it.`,
    ),
    ...(refused.length ? [`[room] refused: ${several(refused, 5).join("; ")}`] : []),
    ...(held.some(({ why }) => why === NOT_A_SITE)
      ? ['[room] Sites are added when a room is opened: with --allow, or "allow" over HTTP.']
      : []),
  ].join("\n");
}
