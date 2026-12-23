// SPDX-License-Identifier: Apache-2.0
// What an editor did not keep of the text that was written into it.

/** Editors that draw only what is in view show no fewer lines than this. */
const FULL_VIEW = 20;
const MAX_QUOTED = 80;

const linesOf = (text: string) => text.split("\n").flatMap((line) => line.replace(/\s+/g, " ").trim() || []);

/** Says why `shown` is not `wanted`. `isCut`: all that is shown is right, and the rest may only be out of view. */
export function describeMissing(wanted: string, shown: string): { reason: string; isCut: boolean } {
  const [all, kept] = [linesOf(wanted), linesOf(shown)];
  const left = new Map<string, number>();
  for (const line of kept) left.set(line, (left.get(line) ?? 0) + 1);
  const missing = all.filter((line) => {
    const count = left.get(line) ?? 0;
    if (count) left.set(line, count - 1);
    return !count;
  });
  const [first, ...more] = missing;
  if (first === undefined)
    return { reason: "the editor shows the lines in another order, or more", isCut: false };
  const start = kept.findIndex((line, i) => line !== all[i]);
  const head = start < 0 ? kept.length : start;
  const isCut =
    kept.length >= FULL_VIEW && kept.slice(head).every((line, i, tail) => line === all.at(i - tail.length));
  const quoted = JSON.stringify(first.length > MAX_QUOTED ? `${first.slice(0, MAX_QUOTED)}…` : first);
  const others = more.length ? ` and ${more.length} more of ${all.length} lines` : "";
  return { reason: `the editor does not show ${quoted}${others}`, isCut };
}
