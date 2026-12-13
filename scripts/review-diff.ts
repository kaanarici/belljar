// SPDX-License-Identifier: Apache-2.0
// Run the reviewer-owned copy against two immutable commits. Never load the candidate's code.
import { execFileSync } from "node:child_process";

export function changesGrader(path: string): boolean {
  return (
    /^(?:scripts|tests|\.github|packages\/(?:evals|oracle))\//.test(path) ||
    /(^|\/)(?:tests?|fixtures|__snapshots__)\//.test(path) ||
    /(^|\/)(?:package\.json|bun\.lockb?|bunfig\.toml|biome\.jsonc?|tsconfig[^/]*\.json|AGENTS\.md|CONTRIBUTING\.md|RELEASE\.md)$/.test(
      path,
    ) ||
    /\.(?:test|spec)\.[^/]+$/.test(path) ||
    path === "packages/cli/src/cli.ts"
  );
}

export function reviewDiff(base: string, candidate: string) {
  if (base === candidate || ![base, candidate].every((id) => /^[a-f0-9]{40}$/.test(id))) {
    throw new Error("Provide distinct full base and candidate commit IDs");
  }
  const git = (...args: string[]) =>
    execFileSync("git", ["--no-replace-objects", ...args], { encoding: "utf8" });
  for (const commit of [base, candidate]) {
    if (git("cat-file", "-t", commit).trim() !== "commit") throw new Error("Expected a commit");
  }
  git("merge-base", "--is-ancestor", base, candidate);
  // Without rename detection a moved or deleted control remains visible under its original path.
  return git("diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", base, candidate, "--")
    .split("\0")
    .filter(changesGrader);
}

if (import.meta.main) {
  const [base = "", candidate = ""] = process.argv.slice(2);
  const changed = reviewDiff(base, candidate);
  console.log(JSON.stringify({ base, candidate, changed }, null, 2));
  if (changed.length) {
    console.error("HOLD. Review these controls independently and rerun both revisions under the same rules.");
    process.exitCode = 1;
  }
}
