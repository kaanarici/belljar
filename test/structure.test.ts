// SPDX-License-Identifier: Apache-2.0
// Which part of the code may know of which: a rule that needs a browser, or a loop, shows here first.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

const SRC = join(import.meta.dir, "../src");
/** What each part may import besides its own files: the table in AGENTS.md. The ways in may import everything. */
const MAY_IMPORT: Record<string, readonly string[]> = {
  policy: [],
  storage: ["policy"],
  network: ["policy"],
  sandbox: ["network"],
  browser: ["policy", "storage", "network", "sandbox"],
  "options.ts": ["policy"],
  "room-folder.ts": ["policy", "storage", "network", "sandbox", "browser"],
  "room.ts": ["policy", "storage", "network", "sandbox", "browser", "options.ts", "room-folder.ts"],
  supervision: [
    "policy",
    "storage",
    "network",
    "sandbox",
    "browser",
    "options.ts",
    "room-folder.ts",
    "room.ts",
  ],
  "json-rpc.ts": [],
};
const partOf = (file: string) => (file.includes("/") ? (file.split("/")[0] ?? "") : file);
const files = [...new Bun.Glob("**/*.ts").scanSync(SRC)].filter((file) => !file.endsWith(".d.ts"));
const imports = files.flatMap((file) => {
  const text = readFileSync(join(SRC, file), "utf8");
  return [...text.matchAll(/^(?:import|\} from|export \{).*?"(\.[^"]+\.ts)";$/gm)].map(([, to = ""]) => ({
    file,
    to: normalize(join(dirname(file), to)),
  }));
});

test("each part imports only what the table in AGENTS.md allows", () => {
  expect(imports.length).toBeGreaterThan(60);
  const wrong = imports.filter(({ file, to }) => {
    const [part, other] = [partOf(file), partOf(to)];
    return part !== other && MAY_IMPORT[part] && !MAY_IMPORT[part].includes(other);
  });
  expect(wrong).toEqual([]);
});

test("no file leads back to itself", () => {
  const next = Map.groupBy(imports, ({ file }) => file);
  const reaches = (from: string, seen = new Set<string>()): Set<string> => {
    for (const { to } of next.get(from) ?? [])
      if (!seen.has(to)) {
        seen.add(to);
        reaches(to, seen);
      }
    return seen;
  };
  expect(files.filter((file) => reaches(file).has(file))).toEqual([]);
});

test("a rule has neither files nor network nor browser", () => {
  const text = files
    .filter((file) => file.startsWith("policy/"))
    .map((file) => readFileSync(join(SRC, file), "utf8"));
  const from = text.flatMap((one) =>
    [...one.matchAll(/from "(node:[^"]+|bun[^"]*)"/g)].map(([, name]) => name),
  );
  // node:net only for telling an address from a name.
  expect([...new Set(from)].sort()).toEqual(["node:crypto", "node:net"]);
});
