// SPDX-License-Identifier: Apache-2.0
// The TypeScript package exports what docs/API.md explains, and nothing else. Whatever any page or example imports is there.
import { expect, test } from "bun:test";
import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as sdk from "@belljar/sdk";
import ts from "typescript";

const root = resolve(import.meta.dir, "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const index = resolve(root, "packages/sdk/src/index.ts");

/** Types too, which are gone at run time. */
function exported(): string[] {
  const { config } = ts.readConfigFile(resolve(root, "tsconfig.json"), ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, root);
  const program = ts.createProgram([index], options);
  const checker = program.getTypeChecker();
  const file = program.getSourceFile(index);
  const module = file && checker.getSymbolAtLocation(file);
  if (!module) throw new Error("no exports");
  return checker
    .getExportsOfModule(module)
    .map(({ name }) => name)
    .sort();
}
/** The first column of its tables. */
function explained(section = read("docs/API.md")): string[] {
  const rows = section.split("\n").flatMap((line) => /^\| (`[^|]+) \|/.exec(line)?.[1] ?? []);
  return rows.flatMap((cell) => [...cell.matchAll(/`(\w+)`/g)].map(([, name = ""]) => name)).sort();
}

test("docs/API.md explains every exported name once, and no other", () => {
  expect(explained()).toEqual(exported());
});

test("what the docs and examples import is exported", () => {
  const names = new Set(exported());
  const pages = ["*.md", "docs/**/*.md", "skills/**/*.md", "sdks/*/README.md", "examples/**/*.{md,ts}"];
  const imported = globSync(pages, { cwd: root })
    .flatMap((file) =>
      [...read(file).matchAll(/import (?:type )?\{([^}]*)\} from "@belljar\/sdk"/g)].flatMap(
        ([, list = ""]) => list.split(",").map((name) => name.replace(/^\s*(type )?|\s*$/g, "")),
      ),
    )
    .filter(Boolean);
  expect(imported.length).toBeGreaterThan(20);
  expect(imported.filter((name) => !names.has(name))).toEqual([]);
});

test("every error it exports is a BelljarError", () => {
  const errors = explained(read("docs/API.md").split("## Errors")[1]);
  expect(errors.length).toBeGreaterThan(10);
  const all = new Map<string, unknown>(Object.entries(sdk));
  const isOurs = (name: string) => {
    const error = all.get(name) as typeof sdk.BelljarError;
    return error === sdk.BelljarError || error.prototype instanceof sdk.BelljarError;
  };
  expect(errors.filter((name) => !isOurs(name))).toEqual([]);
});
