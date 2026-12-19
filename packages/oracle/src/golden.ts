import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildChromeScreenInfoArg, inspectChromeBinary } from "@belljar/engine";
import type { OracleCapture, OracleServer } from "./server.ts";

export type GoldenMode = "headless-new" | "headed";

export async function captureGoldenRealChrome(
  server: OracleServer,
  options: { mode?: GoldenMode; executablePath?: string; timeoutMs?: number } = {},
): Promise<OracleCapture> {
  server.reset();
  const started = performance.now();
  const mode = options.mode ?? "headless-new";
  const binary = inspectChromeBinary(options.executablePath);
  const userDataDir = mkdtempSync(join(tmpdir(), "belljar-oracle-golden-"));

  // Zero CDP, zero Playwright, zero automation flags, zero --user-agent override:
  // pure real Chrome binary posting /report with 100% authentic Client Hints & TLS.
  const args: string[] = [];
  if (mode === "headless-new") {
    args.push("--headless=new", buildChromeScreenInfoArg(1440, 900));
  }
  args.push(
    `--user-data-dir=${userDataDir}`,
    `--ignore-certificate-errors-spki-list=${server.pin}`,
    "--no-first-run",
    "--no-default-browser-check",
    ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
    "--lang=en-US",
    "--window-size=1280,720",
    `${server.origin}/`,
  );

  const child = spawn(binary.executablePath, args, {
    stdio: "ignore",
    detached: true,
  });

  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });

  try {
    const inPage = await server.waitForReport(options.timeoutMs ?? 10_000);
    const { documentRequest, fetchRequest } = server.captured();
    return {
      profile: "golden-real-chrome",
      engine: mode === "headed" ? "real-chrome-headed" : "real-chrome-headless-new",
      executablePath: binary.executablePath,
      browserVersion: binary.version,
      durationMs: Math.round(performance.now() - started),
      documentRequest,
      fetchRequest,
      inPage,
    };
  } finally {
    const pid = child.pid;
    if (pid !== undefined) {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
      let termTimer: ReturnType<typeof setTimeout> | undefined;
      const graceful = await Promise.race([
        exited.then(() => true),
        new Promise<boolean>((resolve) => {
          termTimer = setTimeout(() => resolve(false), 400);
          termTimer.unref?.();
        }),
      ]);
      if (termTimer !== undefined) clearTimeout(termTimer);
      if (!graceful) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          exited,
          new Promise<void>((resolve) => {
            killTimer = setTimeout(resolve, 1_000);
            killTimer.unref?.();
          }),
        ]);
        if (killTimer !== undefined) clearTimeout(killTimer);
      }
    }
    rmSync(userDataDir, { recursive: true, force: true });
  }
}
