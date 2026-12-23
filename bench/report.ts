// SPDX-License-Identifier: Apache-2.0
// Numbers out of attempts. An attempt that failed counts like any other: in how many there were, and in how long.

export interface Attempt {
  readonly who: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly totalMs: number;
  /** Milliseconds of each step that finished. */
  readonly stepsMs: Readonly<Record<string, number>>;
}

/** The middle one, or the mean of the two in the middle. */
export function median(samples: readonly number[]): number {
  const sorted = samples.toSorted((a, b) => a - b);
  const middle = sorted.length / 2;
  return ((sorted[Math.ceil(middle) - 1] ?? Number.NaN) + (sorted[Math.floor(middle)] ?? Number.NaN)) / 2;
}

/** `median (lowest to highest)`, or a dash when there is nothing to tell. */
export function spread(samples: readonly number[], digits = 0): string {
  if (!samples.length) return "-";
  const [middle, low, high] = [median(samples), Math.min(...samples), Math.max(...samples)].map((value) =>
    value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits }),
  );
  return `${middle} (${low} to ${high})`;
}

export const table = (head: readonly string[], rows: readonly (readonly (string | number)[])[]): string =>
  [head, head.map((_, column) => (column ? "---:" : "---")), ...rows]
    .map((row) => `| ${row.join(" | ")} |`)
    .join("\n");

/** Takes turns: whoever went first goes last in the next round. */
export const turns = <T>(all: readonly T[], round: number): T[] =>
  all.map((_, index) => all[(index + round) % all.length] as T);

export function jobTable(attempts: readonly Attempt[]): string {
  const steps = [...new Set(attempts.flatMap(({ stepsMs }) => Object.keys(stepsMs)))];
  const names = [...new Set(attempts.map(({ who }) => who))];
  return table(
    ["Milliseconds", "Jobs", "Failed", "Whole job", ...steps],
    names.map((name) => {
      const own = attempts.filter(({ who }) => who === name);
      const step = (key: string) => own.flatMap(({ stepsMs }) => stepsMs[key] ?? []);
      return [
        name,
        own.length,
        own.filter(({ ok }) => !ok).length,
        spread(own.map(({ totalMs }) => totalMs)),
        ...steps.map((key) =>
          key === "session" ? spread(step(key)) : (spread(step(key)).split(" ")[0] ?? "-"),
        ),
      ];
    }),
  );
}
