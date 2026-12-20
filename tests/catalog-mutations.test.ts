// SPDX-License-Identifier: Apache-2.0
// Seeds the 7 P06 drift mutations, a local-only shortcut, and the 4 I26 forbidden edges against the real
// static conformance gates (`scripts/check-boundaries.ts`, `scripts/catalog-gen.ts --check`, and `tsc`).
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const SCRATCH_DIRS: string[] = [];
const MUTATION_TIMEOUT_MS = 30_000;

function createTempRepoCopy(): string {
  const dir = mkdtempSync(join(tmpdir(), "belljar-mut-"));
  SCRATCH_DIRS.push(dir);
  for (const name of [
    "package.json",
    "tsconfig.json",
    "biome.json",
    "packages",
    "sdks",
    "scripts",
    "tests",
    "bench",
  ]) {
    const src = join(REPO_ROOT, name);
    if (!existsSync(src)) continue;
    cpSync(src, join(dir, name), {
      recursive: true,
      filter: (p) =>
        !p.includes("/node_modules") &&
        !p.includes("/dist") &&
        !p.includes("/__pycache__") &&
        !p.includes("/.venv") &&
        !p.includes(".egg-info"),
    });
  }
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"));
  mkdirSync(join(dir, "packages/sdk/node_modules"), { recursive: true });
  return dir;
}

function runCmd(cwd: string, cmd: readonly string[]): { ok: boolean; output: string } {
  const res = spawnSync(cmd[0] ?? "bun", cmd.slice(1), {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NO_PROXY: "127.0.0.1,localhost" },
  });
  return { ok: res.status === 0, output: `${res.stdout}${res.stderr}`.trim() };
}

function patchFile(root: string, rel: string, find: RegExp, replace: string): void {
  const abs = join(root, rel);
  const before = readFileSync(abs, "utf8");
  if (!find.test(before)) throw new Error(`Mutation anchor did not match in ${rel}`);
  writeFileSync(abs, before.replace(find, replace), "utf8");
}

afterAll(() => {
  for (const dir of SCRATCH_DIRS) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("I01 static conformance: all 7 P06 drift mutations + local-only shortcut fail", () => {
  test(
    "baseline clean copy passes catalog-gen --check and check:boundaries",
    () => {
      const root = createTempRepoCopy();
      expect(runCmd(root, ["bun", "scripts/catalog-gen.ts", "--check"]).ok).toBe(true);
      expect(runCmd(root, ["bun", "scripts/check-boundaries.ts"]).ok).toBe(true);
    },
    MUTATION_TIMEOUT_MS,
  );

  test(
    "M1: removing the watch handler fails tsc (satisfies CatalogHandlers)",
    () => {
      const root = createTempRepoCopy();
      patchFile(
        root,
        "packages/runtime/src/catalog-handlers.ts",
        /\n {2}watch:[\s\S]*?ctx\.runtime\.watchPoll\(args\),/,
        "",
      );
      const tsc = runCmd(root, [join(REPO_ROOT, "node_modules/.bin/tsc"), "--noEmit"]);
      expect(tsc.ok).toBe(false);
      expect(tsc.output).toContain("watch");
    },
    MUTATION_TIMEOUT_MS,
  );

  test("M2a: adding a TS-only local cookies() method to generated client fails catalog --check", () => {
    const root = createTempRepoCopy();
    patchFile(
      root,
      "packages/sdk/src/generated/catalog-client.ts",
      /\n\}\n$/,
      '\n\n  cookies(): Promise<string> {\n    return Promise.resolve("local-only");\n  }\n}\n',
    );
    const check = runCmd(root, ["bun", "scripts/check-boundaries.ts"]);
    expect(check.ok).toBe(false);
    expect(check.output).toContain("Stale or hand-edited generated catalog file");
  });

  test("M2b: making watch local-only in generated TS client fails catalog --check", () => {
    const root = createTempRepoCopy();
    patchFile(
      root,
      "packages/sdk/src/generated/catalog-client.ts",
      /watch\(args: WatchCatalogInput = \{\}\): Promise<WatchCatalogResult> \{\n/,
      'watch(args: WatchCatalogInput = {}): Promise<WatchCatalogResult> {\n    if (this.transport.transportKind !== "local") throw new Error("local_only");\n',
    );
    const check = runCmd(root, ["bun", "scripts/check-boundaries.ts"]);
    expect(check.ok).toBe(false);
    expect(check.output).toContain("Stale or hand-edited generated catalog file");
  });

  test(
    "M3: weakening snapshot rights in catalog.ts without major bump fails frozen 1.0 check",
    () => {
      const root = createTempRepoCopy();
      patchFile(root, "packages/contracts/src/catalog.ts", /rights: \["session:read"\],/, "rights: [],");
      runCmd(root, ["bun", "scripts/catalog-gen.ts"]);
      const check = runCmd(root, ["bun", "scripts/check-boundaries.ts"]);
      expect(check.ok).toBe(false);
      expect(check.output).toContain("frozen 1.0 surface");
    },
    MUTATION_TIMEOUT_MS,
  );

  test(
    "M4: renaming watch.after to cursor without major bump fails frozen 1.0 check",
    () => {
      const root = createTempRepoCopy();
      patchFile(root, "packages/contracts/src/catalog.ts", /\bafter: \{/, "cursor: {");
      patchFile(root, "packages/contracts/src/catalog.ts", /cursorField: "after",/, 'cursorField: "cursor",');
      patchFile(root, "packages/contracts/src/catalog.ts", /cli: "after",/, 'cli: "cursor",');
      runCmd(root, ["bun", "scripts/catalog-gen.ts"]);
      const check = runCmd(root, ["bun", "scripts/check-boundaries.ts"]);
      expect(check.ok).toBe(false);
      expect(check.output).toContain("frozen 1.0 surface");
    },
    MUTATION_TIMEOUT_MS,
  );

  test("M5: client sending drifted field name in generated CLI/SDK fails catalog --check", () => {
    const root = createTempRepoCopy();
    patchFile(root, "packages/contracts/src/generated/catalog-cli.ts", /field: "after"/, 'field: "since"');
    const check = runCmd(root, ["bun", "scripts/check-boundaries.ts"]);
    expect(check.ok).toBe(false);
    expect(check.output).toContain("Stale or hand-edited generated catalog file");
  });

  test("M6: exposing an undeclared op over MCP in generated catalog-mcp.ts fails catalog --check", () => {
    const root = createTempRepoCopy();
    patchFile(
      root,
      "packages/contracts/src/generated/catalog-mcp.ts",
      /CATALOG_MCP_TOOLS: readonly CatalogMcpToolSpec\[] = \[\n/,
      'CATALOG_MCP_TOOLS: readonly CatalogMcpToolSpec[] = [\n  { op: "snapshot", name: "browser_upload", title: "Upload", description: "Leaked", readOnlyHint: false, inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false } },\n',
    );
    const check = runCmd(root, ["bun", "scripts/check-boundaries.ts"]);
    expect(check.ok).toBe(false);
    expect(check.output).toContain("Stale or hand-edited generated catalog file");
  });

  test("local-only shortcut in session-capabilities.ts or session-ops.ts fails conformance", () => {
    const root = createTempRepoCopy();
    patchFile(root, "packages/contracts/src/session-capabilities.ts", /watch: "bt",/, 'watch: "l",');
    const check = runCmd(root, ["bun", "scripts/check-boundaries.ts"]);
    expect(check.ok).toBe(false);
    expect(check.output).toContain('Catalog operation "watch" is marked local-only');
  });
});

describe("I26 mechanical boundaries: 4 seeded forbidden edges fail check:boundaries", () => {
  test("1. client-to-engine import in CLI browse command fails", () => {
    const root = createTempRepoCopy();
    patchFile(
      root,
      "packages/cli/src/browse.ts",
      /^\/\/ SPDX-License-Identifier: Apache-2\.0\n/,
      '// SPDX-License-Identifier: Apache-2.0\nimport type { LocalLeaseProvider } from "@belljar/engine";\nexport type _Leak = LocalLeaseProvider;\n',
    );
    const check = runCmd(root, ["bun", "scripts/check-boundaries.ts"]);
    expect(check.ok).toBe(false);
    expect(check.output).toContain("CLI client command imports forbidden workspace package");
  });

  test("2. route bypass (direct control.callOp for snapshot in session-ops.ts) fails", () => {
    const root = createTempRepoCopy();
    patchFile(
      root,
      "packages/sdk/src/session-ops.ts",
      /const result = await catalog\.snapshot\(toWireSnapshotOptions\(options\)\);/,
      'const result = (await control.callOp("snapshot", toWireSnapshotOptions(options))).value;',
    );
    const check = runCmd(root, ["bun", "scripts/check-boundaries.ts"]);
    expect(check.ok).toBe(false);
    expect(check.output).toContain("Direct control.callOp() bypass");
  });

  test("3. file import cycle across contracts/src fails", () => {
    const root = createTempRepoCopy();
    patchFile(
      root,
      "packages/contracts/src/errors.ts",
      /^/,
      'import type { CatalogOpError } from "./catalog.ts";\nexport type _Cycle = CatalogOpError;\n',
    );
    patchFile(
      root,
      "packages/contracts/src/catalog.ts",
      /^\/\/ SPDX-License-Identifier: Apache-2\.0\n/,
      '// SPDX-License-Identifier: Apache-2.0\nimport type { BelljarError } from "./errors.ts";\nexport type _Cycle2 = BelljarError;\n',
    );
    const check = runCmd(root, ["bun", "scripts/check-boundaries.ts"]);
    expect(check.ok).toBe(false);
    expect(check.output).toContain("File-Level Import Cycles");
  });

  test("4. candidate import in independent bench/arch-suite runner fails", () => {
    const root = createTempRepoCopy();
    patchFile(
      root,
      "bench/arch-suite/src/adapter.ts",
      /^/,
      'import type { BrowserSession } from "@belljar/sdk";\nexport type _Leak = BrowserSession;\n',
    );
    const check = runCmd(root, ["bun", "scripts/check-boundaries.ts"]);
    expect(check.ok).toBe(false);
    expect(check.output).toContain("Independent benchmark runner imports candidate module");
  });

  test("5. renaming a 1.1 catalog field without regenerating fails check:boundaries for Python target", () => {
    const root = createTempRepoCopy();
    patchFile(
      root,
      "packages/contracts/src/catalog.ts",
      /\bincludeProvenance: \{/,
      "includeProvenanceInfo: {",
    );
    const check = runCmd(root, ["bun", "scripts/check-boundaries.ts"]);
    expect(check.ok).toBe(false);
    expect(check.output).toContain("sdks/python/src/belljar/_generated/catalog_client.py");
  });

  test("6. hand-editing generated Python client fails check:boundaries", () => {
    const root = createTempRepoCopy();
    patchFile(
      root,
      "sdks/python/src/belljar/_generated/catalog_client.py",
      /args\["after"\] = after/,
      'args["since"] = after',
    );
    const check = runCmd(root, ["bun", "scripts/check-boundaries.ts"]);
    expect(check.ok).toBe(false);
    expect(check.output).toContain("Stale or hand-edited generated catalog file: sdks/python/");
  });

  test(
    "7. Python SDK direct call_op bypass and runtime dependency fail check:boundaries",
    () => {
      const root1 = createTempRepoCopy();
      patchFile(
        root1,
        "sdks/python/src/belljar/client.py",
        /return self\.catalog\.snapshot\(/,
        'return self.transport.call_op("snapshot", {})  # ',
      );
      const c1 = runCmd(root1, ["bun", "scripts/check-boundaries.ts"]);
      expect(c1.ok).toBe(false);
      expect(c1.output).toContain("Direct call_op() bypass");

      const root2 = createTempRepoCopy();
      patchFile(
        root2,
        "sdks/python/pyproject.toml",
        /dependencies = \[\]/,
        'dependencies = ["requests>=2.0"]',
      );
      const c2 = runCmd(root2, ["bun", "scripts/check-boundaries.ts"]);
      expect(c2.ok).toBe(false);
      expect(c2.output).toContain("Python SDK must declare zero runtime dependencies");
    },
    MUTATION_TIMEOUT_MS,
  );

  test("8. renaming a 1.1 catalog field without regenerating fails check:boundaries for Go target", () => {
    const root = createTempRepoCopy();
    patchFile(
      root,
      "packages/contracts/src/catalog.ts",
      /\bincludeProvenance: \{/,
      "includeProvenanceInfo: {",
    );
    const check = runCmd(root, ["bun", "scripts/check-boundaries.ts"]);
    expect(check.ok).toBe(false);
    expect(check.output).toContain("sdks/go/catalog_client_gen.go");
  });

  test("9. hand-editing generated Go client fails check:boundaries", () => {
    const root = createTempRepoCopy();
    patchFile(
      root,
      "sdks/go/catalog_client_gen.go",
      /args\["after"\] = \*in\.After/,
      'args["since"] = *in.After',
    );
    const check = runCmd(root, ["bun", "scripts/check-boundaries.ts"]);
    expect(check.ok).toBe(false);
    expect(check.output).toContain("Stale or hand-edited generated catalog file: sdks/go/");
  });

  test(
    "10. Go SDK direct CallOp bypass and runtime dependency fail check:boundaries",
    () => {
      const root1 = createTempRepoCopy();
      patchFile(
        root1,
        "sdks/go/client.go",
        /return s\.Catalog\.Snapshot\(/,
        'return s.Transport.CallOp(ctx, "snapshot", nil, nil) // ',
      );
      const c1 = runCmd(root1, ["bun", "scripts/check-boundaries.ts"]);
      expect(c1.ok).toBe(false);
      expect(c1.output).toContain("Direct CallOp() bypass");

      const root2 = createTempRepoCopy();
      patchFile(root2, "sdks/go/go.mod", /go 1\.22\n/, "go 1.22\n\nrequire example.com/dep v1.0.0\n");
      const c2 = runCmd(root2, ["bun", "scripts/check-boundaries.ts"]);
      expect(c2.ok).toBe(false);
      expect(c2.output).toContain("Go SDK must declare zero runtime dependencies");
    },
    MUTATION_TIMEOUT_MS,
  );

  test(
    "11. extra stale file in generated SDK directories fails check:boundaries",
    () => {
      const rootPy = createTempRepoCopy();
      writeFileSync(join(rootPy, "sdks/python/src/belljar/_generated/stale_extra.py"), "# stale\n", "utf8");
      const cPy = runCmd(rootPy, ["bun", "scripts/check-boundaries.ts"]);
      expect(cPy.ok).toBe(false);
      expect(cPy.output).toContain("Unexpected stale file in generated catalog directory");

      const rootGo = createTempRepoCopy();
      writeFileSync(join(rootGo, "sdks/go/stale_extra_gen.go"), "package belljar\n", "utf8");
      const cGo = runCmd(rootGo, ["bun", "scripts/check-boundaries.ts"]);
      expect(cGo.ok).toBe(false);
      expect(cGo.output).toContain("Unexpected stale file in generated catalog directory");
    },
    MUTATION_TIMEOUT_MS,
  );
});
