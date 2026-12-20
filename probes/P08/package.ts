#!/usr/bin/env bun
// P08 packaging: build every alternative for every target serially, record build wall time, raw size and gzip size.
// usage: bun probes/P08/package.ts <outDir>
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";

const out = resolve(process.argv[2] ?? "/tmp/p08/out");
const here = import.meta.dir;
const repo = resolve(here, "../..");
mkdirSync(out, { recursive: true });

type Target = "darwin-arm64" | "linux-amd64" | "linux-arm64" | "linux-amd64-musl" | "linux-arm64-musl";
const bunTarget: Record<Target, string> = {
  "darwin-arm64": "bun-darwin-arm64",
  "linux-amd64": "bun-linux-x64",
  "linux-arm64": "bun-linux-arm64",
  "linux-amd64-musl": "bun-linux-x64-musl",
  "linux-arm64-musl": "bun-linux-arm64-musl",
};
const goTarget: Partial<Record<Target, [string, string]>> = {
  "darwin-arm64": ["darwin", "arm64"],
  "linux-amd64": ["linux", "amd64"],
  "linux-arm64": ["linux", "arm64"],
};
const rustTarget: Partial<Record<Target, string>> = {
  "darwin-arm64": "aarch64-apple-darwin",
  "linux-amd64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
};

function run(cmd: string[], cwd: string, env: Record<string, string> = {}): number {
  const t0 = performance.now();
  const r = spawnSync(cmd[0] as string, cmd.slice(1), {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`${cmd.join(" ")} failed:\n${r.stdout}\n${r.stderr}`);
  return Math.round(performance.now() - t0);
}

const rows: Array<Record<string, unknown>> = [];
function record(alt: string, target: Target, file: string, buildMs: number): void {
  const bytes = statSync(file).size;
  const gz = gzipSync(readFileSync(file), { level: 9 }).length;
  const kind = spawnSync("file", ["-b", file], { encoding: "utf8" }).stdout.trim();
  rows.push({ alt, target, file, buildMs, bytes, gzBytes: gz, kind });
  console.log(
    `${alt}\t${target}\t${buildMs}ms\t${(bytes / 2 ** 20).toFixed(1)}MiB\tgz ${(gz / 2 ** 20).toFixed(1)}MiB\t${kind}`,
  );
}

// The CLI source assumes a checkout in 4 places; a plain `bun build --compile` binary crashes on every command
// (ENOENT /$bunfs/root/handoff-ui.html at module init). Rewrite them for the compiled build only.
const SINGLE_BINARY_REWRITES: Record<string, Array<[string, string]>> = {
  "handoff-session.ts": [
    [
      'readFileSync(new URL("./handoff-ui.html", import.meta.url), "utf8")',
      'readFileSync(__p08Html, "utf8")',
    ],
  ],
  "cli.ts": [['resolve(import.meta.dir, "../../../skills/belljar/SKILL.md")', "__p08Skill"]],
  // The compiled executable is its own entrypoint: re-exec it, not bun + cli.ts.
  "browse-state.ts": [["        cliEntry,\n", ""]],
  "mcp.ts": [
    ['args: [resolve(import.meta.dir, "cli.ts"), "mcp", ...forwardArgs]', 'args: ["mcp", ...forwardArgs]'],
  ],
};
const SINGLE_BINARY_IMPORTS: Record<string, string> = {
  "handoff-session.ts": `import __p08Html from "${join(repo, "packages/bridge/src/handoff-ui.html")}" with { type: "file" };\n`,
  "cli.ts": `import __p08Skill from "${join(repo, "skills/belljar/SKILL.md")}" with { type: "file" };\n`,
};
const singleBinary: import("bun").BunPlugin = {
  name: "p08-single-binary",
  setup(build) {
    build.onLoad(
      { filter: /packages\/(bridge|cli)\/src\/(handoff-session|cli|browse-state|mcp)\.ts$/ },
      ({ path }) => {
        const name = path.split("/").pop() ?? "";
        let src = readFileSync(path, "utf8");
        for (const [from, to] of SINGLE_BINARY_REWRITES[name] ?? []) {
          if (!src.includes(from)) throw new Error(`p08: ${JSON.stringify(from)} not found in ${path}`);
          src = src.replace(from, to);
        }
        return { contents: (SINGLE_BINARY_IMPORTS[name] ?? "") + src, loader: "ts" };
      },
    );
  },
};
for (const t of Object.keys(bunTarget) as Target[]) {
  const f = join(out, `bun-${t}`);
  const t0 = performance.now();
  const r = await Bun.build({
    entrypoints: [join(repo, "packages/cli/src/cli.ts")],
    compile: { target: bunTarget[t] as never, outfile: f },
    minify: true,
    plugins: [singleBinary],
  });
  if (!r.success) throw new AggregateError(r.logs, `bun ${t} build failed`);
  record("bun", t, f, Math.round(performance.now() - t0));
}
for (const [t, [os, arch]] of Object.entries(goTarget) as Array<[Target, [string, string]]>) {
  const f = join(out, `go-${t}`);
  const ms = run(["go", "build", "-a", "-trimpath", "-ldflags=-s -w", "-o", f, "."], join(here, "go"), {
    CGO_ENABLED: "0",
    GOOS: os,
    GOARCH: arch,
  });
  record("go", t, f, ms);
}
const cargoDir = join(out, "..", "cargo");
for (const [t, triple] of Object.entries(rustTarget) as Array<[Target, string]>) {
  const sub = t === "darwin-arm64" ? "build" : "zigbuild";
  const ms = run(
    ["rustup", "run", "stable", "cargo", sub, "--release", "--target", triple],
    join(here, "rust"),
    {
      CARGO_TARGET_DIR: cargoDir,
      RUSTUP_TOOLCHAIN: "stable",
      PATH: `${process.env.HOME}/.cargo/bin:${process.env.PATH}`,
    },
  );
  const f = join(out, `rust-${t}`);
  run(["cp", join(cargoDir, triple, "release", "belljar-p08"), f], here);
  record("rust", t, f, ms);
}
writeFileSync(join(out, "package.json"), `${JSON.stringify(rows, null, 2)}\n`);
