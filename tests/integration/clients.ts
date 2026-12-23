// SPDX-License-Identifier: Apache-2.0
// One server and one way to call it as each customer would: CLI, MCP, TypeScript, Python and Go.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createMcpHandler } from "@belljar/cli";
import { startDaemon } from "@belljar/daemon";
import { type BelljarBrowser, createBrowser } from "@belljar/sdk";

const root = resolve(import.meta.dir, "../..");
const apiKey = "belljar_sk_every_client_0123456789abcdef";

export interface Ran {
  code: number;
  out: string;
  err: string;
}

async function run(cmd: string[], cwd: string, env: Record<string, string>): Promise<Ran> {
  const child = Bun.spawn(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out, err };
}

export function startClients() {
  const dir = mkdtempSync(join(tmpdir(), "belljar-clients-"));
  const keyFile = join(dir, "api.key");
  writeFileSync(keyFile, apiKey, { mode: 0o600 });
  const daemon = startDaemon({
    hostname: "127.0.0.1",
    port: 0,
    apiKeys: [
      { keyId: "k", principalId: "tenant", key: apiKey, capabilityCeiling: "full", allowAnyLoopback: true },
    ],
  });
  const reach = { BELLJAR_ENDPOINT: daemon.origin, BELLJAR_API_KEY: apiKey };
  const browsers: BelljarBrowser[] = [];
  const handlers: { close(): Promise<void> }[] = [];
  return {
    dir,
    daemon,
    /** `belljar browse ...` against the server, one named session per test. */
    cli:
      (session: string) =>
      (...args: string[]) =>
        run(
          [
            process.execPath,
            join(root, "packages/cli/src/cli.ts"),
            "browse",
            ...args,
            "--session",
            session,
            "--endpoint",
            daemon.origin,
            "--api-key-file",
            keyFile,
          ],
          dir,
          { BELLJAR_RUNTIME_DIR: join(dir, "run") },
        ),
    mcp() {
      const handler = createMcpHandler({ allowLoopbackEgress: true, outputDir: dir });
      handlers.push(handler);
      let id = 0;
      return async (name: string, args: Record<string, unknown>) => {
        const { result } = (await handler.handle({
          jsonrpc: "2.0",
          id: ++id,
          method: "tools/call",
          params: { name, arguments: args },
        })) as { result: { isError?: boolean; content: { text: string }[] } };
        const text = result.content[0]?.text ?? "";
        return {
          isError: result.isError === true,
          text,
          page: result.content[1]?.text ?? "",
          data: text.startsWith("{") ? JSON.parse(text) : {},
        };
      };
    },
    sdk(where: "local" | "server" = "server"): BelljarBrowser {
      const browser = createBrowser(where === "local" ? {} : { endpoint: daemon.origin, apiKey });
      browsers.push(browser);
      return browser;
    },
    /** Runs `body` with `browser` in scope. */
    python(body: string, env: Record<string, string> = {}) {
      const lines = body
        .trim()
        .split("\n")
        .map((line) => `    ${line}`);
      const code = ["import os", "import belljar", "with belljar.create_browser() as browser:", ...lines];
      return run(["python3", "-B", "-c", code.join("\n")], dir, {
        ...reach,
        ...env,
        PYTHONPATH: join(root, "sdks/python/src"),
      });
    },
    /** Runs `body` with `ctx`, `browser` and `check(err)` in scope. */
    go(body: string, env: Record<string, string> = {}, imports: string[] = []) {
      const app = mkdtempSync(join(dir, "go-"));
      const module = "github.com/kaanarici/belljar/sdks/go";
      writeFileSync(
        join(app, "go.mod"),
        `module app\n\ngo 1.22\n\nrequire ${module} v0.0.0\n\nreplace ${module} => ${join(root, "sdks/go")}\n`,
      );
      const packages = ["context", "fmt", "os", ...imports].map((name) => `\t"${name}"`).join("\n");
      writeFileSync(
        join(app, "main.go"),
        `package main

import (
${packages}

	belljar "${module}"
)

func check(err error) {
	if err != nil {
		fmt.Println("ERROR", err)
		os.Exit(1)
	}
}

func main() {
	ctx := context.Background()
	browser := belljar.CreateBrowser(belljar.Options{})
	defer browser.Close()
${body}
}
`,
      );
      return run(["go", "run", "."], app, { ...reach, ...env, GOFLAGS: "-mod=mod", GOPROXY: "off" });
    },
    async close() {
      await Promise.allSettled([...handlers, ...browsers].map((open) => open.close()));
      await daemon.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
