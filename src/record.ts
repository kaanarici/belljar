// SPDX-License-Identifier: Apache-2.0
// What left the room, one line each, written before it leaves. An answer is a second line with the same number, so a
// request without one may or may not have arrived. A folder has one record, whatever rooms it had.
import { appendFileSync, existsSync, readFileSync } from "node:fs";

export const NOT_A_SITE = "not a site of this room";
const SHOWN = 2_000;
const short = (text: string | undefined) =>
  text && text.length > SHOWN ? `${text.slice(0, SHOWN)}… (${text.length} characters)` : text || undefined;

/** The last number in a record; an error if the file is something else. */
function lastNumber(path: string): number {
  try {
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
    const entries: { at?: string; n?: number }[] = lines.map((line) => JSON.parse(line));
    if (entries.every(({ at }) => at)) return entries.reduce((last, { n = 0 }) => Math.max(last, n), 0);
  } catch {}
  throw new Error(`${path} is yours. A room writes its record there: open it in another folder`);
}

export class RoomRecord {
  /** By this room. */
  sent = 0;
  #last: number;

  constructor(
    readonly path: string,
    start: string,
  ) {
    // What was sent before is what the next one has to know most of all.
    this.#last = existsSync(path) ? lastNumber(path) : 0;
    this.#write({ room: "opened", start });
  }
  #write(line: object): void {
    appendFileSync(this.path, `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`);
  }

  /** `standIns` says which secrets went as stand-ins, because the address is not theirs. */
  left(method: string, url: string, body = "", standIns: readonly string[] = []): number {
    this.sent += 1;
    this.#last += 1;
    const more = standIns.length ? { standIns } : {};
    this.#write({ n: this.#last, method, url, body: short(body), ...more });
    return this.#last;
  }
  answered(n: number, status: number | string, text?: string): void {
    this.#write({ n, answer: status, text: short(text) });
  }
  person(what: string): void {
    this.#write({ person: what });
  }
  held(method: string, url: string, why: string): void {
    this.#write({ refused: `${method} ${url}`.trim(), why });
  }
}

/** The site of "GET https://site/path" or "CONNECT site". */
const hostOf = (refused: string) => URL.parse(refused.split(" ")[1] ?? "")?.origin ?? refused.split(" ")[1];
const several = (texts: readonly string[], most: number) => [...new Set(texts)].slice(0, most);

/** What left the room while something ran, in a line or two; `size` is how long the record was before. */
export function sinceThen(recordFile: string, size: number, until: number): string {
  const lines = readFileSync(recordFile).subarray(size).toString().split("\n");
  const entries = lines.filter(Boolean).map((line) => JSON.parse(line));
  const left = entries.filter(({ method }) => method);
  const writes = left.filter(({ method }) => !/^(?:GET|HEAD|OPTIONS)$/.test(method));
  const answers = new Map(
    entries.filter((one) => one.answer !== undefined).map(({ n, answer }) => [n, answer]),
  );
  const shown = writes
    .slice(-5)
    .map(({ n, method, url }) => `${method} ${url} (${answers.get(n) ?? "no answer yet"})`);
  const standIns = left.flatMap(({ method, url, standIns = [] }) =>
    standIns.map((why: string) => `[room] ${method} ${url} got a stand-in, not the real value: ${why}`),
  );
  const held = entries.filter((one) => one.refused);
  const refused = held.map(({ refused, why }) => `${hostOf(refused)} (${why})`);
  const minutes = Math.max(0, Math.round((until - Date.now()) / 60_000));
  const list = shown.length ? `: ${writes.length > shown.length ? "… " : ""}${shown.join(", ")}` : "";
  return [
    // Not "left": that reads as what remains.
    `[room] This run sent ${left.length} requests, ${writes.length} of them writes${list}. The room stays open for ${minutes} more minutes.`,
    ...several(standIns, 3),
    ...(refused.length ? [`[room] refused: ${several(refused, 5).join("; ")}`] : []),
    ...(held.some(({ why }) => why === NOT_A_SITE)
      ? ["[room] Sites are added with --allow when a room is opened."]
      : []),
  ].join("\n");
}
