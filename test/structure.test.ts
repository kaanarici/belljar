// SPDX-License-Identifier: Apache-2.0
// Which part of the code may import which. This fails first if a rule comes to need a browser, or imports form a cycle.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

const SRC = join(import.meta.dir, "../src");
/** What each part may import besides its own files, see the table in AGENTS.md. The entry points may import all. */
const MAY_IMPORT: Record<string, readonly string[]> = {
  policy: [],
  storage: ["policy"],
  network: ["policy"],
  sandbox: ["storage", "network"],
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

test("no file imports itself, directly or through others", () => {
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

test("the rules in policy/ use neither files nor the network nor a browser", () => {
  const text = files
    .filter((file) => file.startsWith("policy/"))
    .map((file) => readFileSync(join(SRC, file), "utf8"));
  const from = text.flatMap((one) =>
    [...one.matchAll(/from "(node:[^"]+|bun[^"]*)"/g)].map(([, name]) => name),
  );
  // node:net only tells an IP address from a name.
  expect([...new Set(from)].sort()).toEqual(["node:crypto", "node:net"]);
});

/** What a file may do to the world outside this program, and the only files that do it. Whoever adds one decides here
 * whether it can get past the sandbox, the request gate or the end of a room. */
const EFFECTS: Record<string, readonly [use: RegExp, files: string]> = {
  "starts a process": [
    /\b(?:spawn|execFile|execSync)(?:Sync)?\(/,
    `browser/chrome.ts sandbox/playwright.ts sandbox/port-forwarder.ts sandbox/programs.ts sandbox/stage.ts
    supervision/disk.ts supervision/room-main.ts supervision/rooms.ts`,
  ],
  "connects or listens": [
    /\bnet\.(?:connect|createServer)\(|\bBun\.serve\b|\bnew WebSocket\(|\bawait fetch\(|\bdns\.\w+\(/,
    `browser/chrome.ts browser/devtools-proxy.ts browser/live-view.ts cli.ts
    network/egress-proxy.ts network/resolve.ts sandbox/port-forwarder.ts server.ts`,
  ],
  "reads environment variables, which may be secrets": [
    /\bprocess\.env\b/,
    "browser/chrome.ts cli.ts sandbox/index.ts storage/home.ts supervision/rooms.ts",
  ],
};
for (const [effect, [use, allowed]] of Object.entries(EFFECTS))
  test(`a file that ${effect} is on the list for that`, () => {
    const found = files.filter((file) => use.test(readFileSync(join(SRC, file), "utf8")));
    expect(found.sort()).toEqual(allowed.split(/\s+/));
  });

test("of the rules in policy/, only one-time codes depend on the time", () => {
  const isTimed = (file: string) =>
    /\bDate\b|\bperformance\b|\bsetTimeout\b/.test(readFileSync(join(SRC, file), "utf8"));
  expect(files.filter((file) => file.startsWith("policy/") && isTimed(file))).toEqual(["policy/totp.ts"]);
});
