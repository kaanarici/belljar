// SPDX-License-Identifier: Apache-2.0
// What left the room, one line each, written before it leaves. An answer is a second line with the same number, so a
// request without one may or may not have arrived.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const SHOWN = 2_000;
const short = (text: string | undefined) =>
  text && text.length > SHOWN ? `${text.slice(0, SHOWN)}… (${text.length} characters)` : text || undefined;

export class RoomRecord {
  sent = 0;

  constructor(readonly path: string) {
    writeFileSync(path, "");
  }
  #write(line: object): void {
    appendFileSync(this.path, `${JSON.stringify(line)}\n`);
  }

  left(method: string, url: string, body?: string): number {
    this.sent += 1;
    this.#write({ n: this.sent, at: new Date().toISOString(), method, url, body: short(body) });
    return this.sent;
  }
  answered(n: number, status: number | string, text?: string): void {
    this.#write({ n, at: new Date().toISOString(), answer: status, text: short(text) });
  }
  person(what: string): void {
    this.#write({ at: new Date().toISOString(), person: what });
  }
  held(method: string, url: string, why: string): void {
    this.#write({ at: new Date().toISOString(), refused: `${method} ${url}`.trim(), why });
  }
}

/** The site of "GET https://site/path" or "CONNECT site". */
const hostOf = (refused: string) => URL.parse(refused.split(" ")[1] ?? "")?.origin ?? refused.split(" ")[1];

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
  const refused = [
    ...new Set(entries.filter((one) => one.refused).map(({ refused, why }) => `${hostOf(refused)} (${why})`)),
  ];
  const minutes = Math.max(0, Math.round((until - Date.now()) / 60_000));
  const list = shown.length ? `: ${writes.length > shown.length ? "… " : ""}${shown.join(", ")}` : "";
  return [
    // Not "left": that reads as what remains.
    `[room] This run sent ${left.length} requests, ${writes.length} of them writes${list}. The room stays open for ${minutes} more minutes.`,
    ...(refused.length ? [`[room] refused: ${refused.slice(0, 5).join("; ")}`] : []),
  ].join("\n");
}
