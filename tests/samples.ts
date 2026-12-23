// SPDX-License-Identifier: Apache-2.0
// The samples of the guides, as a reader runs them, and what each says it prints.

export interface Sample {
  readonly name: string;
  readonly language: string;
  readonly code: string;
  /** What it says it prints, line by line. `...` stands for anything, and alone on a line for any lines. */
  readonly prints: readonly string[];
}

const BLOCK = /^```(\w+)\n([\s\S]*?)^```$/gm;
/** What stands behind a line that prints. */
const PRINTED: Readonly<Record<string, RegExp>> = {
  ts: /console\.log\(.*\);? \/\/ (.+)$/,
  python: /print\(.*\) {1,2}# (.+)$/,
  go: /fmt\.Println\(.*\) \/\/ (.+)$/,
};

export function samplesIn(guide: string, text: string): Sample[] {
  const blocks = [...text.matchAll(BLOCK)].map(({ index, 0: whole, 1: language = "", 2: code = "" }) => ({
    ...{ language, code, index, end: index + whole.length },
  }));
  return blocks.flatMap(({ language, code, index, end }, i) => {
    if (!["ts", "python", "go", "bash"].includes(language)) return [];
    const next = blocks[i + 1];
    const isShown = next?.language === "text" && !/\n#/.test(text.slice(end, next.index));
    const shown = isShown ? next.code.trimEnd().split("\n") : [];
    const behind = code.split("\n").flatMap((line) => PRINTED[language]?.exec(line)?.[1] ?? []);
    const line = text.slice(0, index).split("\n").length;
    return [{ name: `${guide}:${line} ${language}`, language, code, prints: [...behind, ...shown] }];
  });
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** What of `prints` is not in `output`, in that order, and what is too much. */
export function difference(prints: readonly string[], output: string): string | undefined {
  const lines = output.trimEnd().split("\n");
  let at = 0;
  let isLoose = false;
  for (const wanted of prints) {
    if (wanted.trim() === "...") {
      isLoose = true;
      continue;
    }
    const pattern = new RegExp(`^${wanted.trimEnd().split("...").map(escaped).join(".*")}$`);
    const found = lines.findIndex((line, i) => i >= at && pattern.test(line.trimEnd()));
    if (found < 0 || (!isLoose && found !== at))
      return `wanted ${JSON.stringify(wanted)}, got ${JSON.stringify(lines.slice(at, at + 12).join("\n"))}`;
    [at, isLoose] = [found + 1, false];
  }
  const rest = lines.slice(at).join("\n").trim();
  return isLoose || !rest ? undefined : `also printed ${JSON.stringify(rest.slice(0, 400))}`;
}
