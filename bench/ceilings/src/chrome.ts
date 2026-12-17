// SPDX-License-Identifier: Apache-2.0
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { SuiteCdpClient } from "../../arch-suite/src/cdp-client.ts";
import { listProcessTree } from "./footprint.ts";
import { PipeCdpClient } from "./pipe-cdp.ts";

export type ChromeTransportMode = "ws" | "pipe-json" | "pipe-cbor";

export interface LaunchChromeOptions {
  readonly transport: ChromeTransportMode;
  readonly disableGpu?: boolean;
  readonly enableUnsafeExtensionDebugging?: boolean;
  readonly extraArgs?: readonly string[];
  readonly initialUrl?: string;
}

export interface LaunchedChrome {
  readonly pid: number;
  readonly homeDir: string;
  readonly transport: ChromeTransportMode;
  readonly wsUrl?: string;
  readonly pipeClient?: PipeCdpClient;
  readonly readyMs: number;
  connectWs(): Promise<SuiteCdpClient>;
  close(): Promise<void>;
}

const DEFAULT_CHROME_PATHS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];

export function resolveChromeBinary(): string {
  const fromEnv = process.env.CHROME_BIN;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  for (const p of DEFAULT_CHROME_PATHS) {
    if (existsSync(p)) return p;
  }
  throw new Error("Could not locate Google Chrome binary; set CHROME_BIN");
}

export function detectChromeVersion(): string {
  try {
    return execFileSync(resolveChromeBinary(), ["--version"], { encoding: "utf8", timeout: 5_000 }).trim();
  } catch {
    return "unknown";
  }
}

export function killProcessTree(rootPid: number): void {
  const procs = listProcessTree(rootPid);
  for (const p of procs) {
    try {
      process.kill(p.pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  try {
    process.kill(rootPid, "SIGKILL");
  } catch {
    // already gone
  }
}

/**
 * Launch raw Google Chrome (zero Belljar code) with isolated temp HOME and `--use-mock-keychain`.
 */
export async function launchRawChrome(options: LaunchChromeOptions): Promise<LaunchedChrome> {
  const binary = resolveChromeBinary();
  const homeDir = mkdtempSync(join(tmpdir(), "belljar-ceil-"));
  const userDataDir = join(homeDir, "profile");

  const args: string[] = [
    "--headless=new",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--metrics-recording-only",
    "--disable-default-apps",
    "--mute-audio",
    "--window-size=1280,720",
    `--user-data-dir=${userDataDir}`,
  ];

  if (process.platform === "darwin") {
    args.push("--use-mock-keychain");
  }
  if (options.disableGpu) {
    args.push("--disable-gpu");
  }
  if (options.enableUnsafeExtensionDebugging) {
    args.push("--enable-unsafe-extension-debugging");
  }
  if (options.transport === "ws") {
    args.push("--remote-debugging-port=0");
  } else if (options.transport === "pipe-json") {
    args.push("--remote-debugging-pipe");
  } else {
    args.push("--remote-debugging-pipe=cbor");
  }
  if (options.extraArgs) {
    args.push(...options.extraArgs);
  }
  args.push(options.initialUrl ?? "about:blank");

  const t0 = performance.now();
  const stdio: ("ignore" | "pipe")[] =
    options.transport === "ws" ? ["ignore", "ignore", "pipe"] : ["ignore", "ignore", "pipe", "pipe", "pipe"];

  const proc: ChildProcess = spawn(binary, args, {
    env: {
      ...process.env,
      HOME: homeDir,
      XDG_CONFIG_HOME: join(homeDir, ".config"),
      XDG_CACHE_HOME: join(homeDir, ".cache"),
    },
    stdio,
  });

  const pid = proc.pid;
  if (!pid) {
    rmSync(homeDir, { recursive: true, force: true });
    throw new Error("Failed to spawn Chrome process");
  }

  let closed = false;
  let pipeClient: PipeCdpClient | undefined;
  const cleanup = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    pipeClient?.close();
    killProcessTree(pid);
    await new Promise<void>((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, 1_500);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    rmSync(homeDir, { recursive: true, force: true });
  };

  try {
    if (options.transport === "ws") {
      let stderrText = "";
      const wsUrl = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Chrome WS endpoint timeout after 15s; stderr=${stderrText.slice(-400)}`));
        }, 15_000);
        proc.stderr?.on("data", (chunk: Buffer) => {
          stderrText += chunk.toString("utf8");
          const m = /DevTools listening on (ws:\/\/\S+)/.exec(stderrText);
          if (m?.[1]) {
            clearTimeout(timer);
            resolve(m[1]);
          }
        });
        proc.once("exit", (code, sig) => {
          clearTimeout(timer);
          reject(new Error(`Chrome exited before WS ready (code=${code}, sig=${sig}): ${stderrText}`));
        });
      });
      const readyMs = performance.now() - t0;
      return {
        pid,
        homeDir,
        transport: options.transport,
        wsUrl,
        readyMs,
        connectWs: () => SuiteCdpClient.connect(wsUrl),
        close: cleanup,
      };
    }

    const writer = proc.stdio[3] as Writable | null;
    const reader = proc.stdio[4] as Readable | null;
    if (!writer || !reader) {
      throw new Error("Chrome debugging pipe stdio[3]/stdio[4] unavailable");
    }
    pipeClient = new PipeCdpClient(writer, reader, options.transport === "pipe-cbor" ? "cbor" : "json");
    await pipeClient.send("Browser.getVersion");
    const readyMs = performance.now() - t0;

    return {
      pid,
      homeDir,
      transport: options.transport,
      pipeClient,
      readyMs,
      connectWs: () => Promise.reject(new Error("Chrome was launched in pipe mode, not WS mode")),
      close: cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
