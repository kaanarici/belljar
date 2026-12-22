import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildChromeScreenInfoArg, inspectChromeBinary, signalProcessGroup } from "@belljar/engine";
import type { OracleCapture, OracleServer } from "./server.ts";

export type GoldenMode = "headless-new" | "headed";

const MAX_REFERENCE_ATTEMPTS = 5;

/**
 * Real Chrome's first visit, with no automation. Chrome sometimes reloads its start page by itself (a reload
 * sends `cache-control`) or resumes TLS from its own preconnect (extension 0029). Neither is a first visit, so
 * it is taken again. The candidate gets no such allowance.
 */
const isFirstVisit = ({ documentRequest }: OracleCapture): boolean =>
  documentRequest?.headers["cache-control"] === undefined &&
  !documentRequest?.tlsClientHello?.extensions.includes("0029");

export async function captureGoldenRealChrome(
  server: OracleServer,
  mode: GoldenMode = "headless-new",
  captureOnce: typeof captureReference = captureReference,
): Promise<OracleCapture> {
  for (let attempt = 1; attempt <= MAX_REFERENCE_ATTEMPTS; attempt++) {
    const capture = await captureOnce(server, mode);
    if (isFirstVisit(capture)) return capture;
  }
  throw new Error(`Reference Chrome gave no clean first visit in ${MAX_REFERENCE_ATTEMPTS} tries`);
}

async function captureReference(server: OracleServer, mode: GoldenMode): Promise<OracleCapture> {
  server.reset();
  const started = performance.now();
  const binary = inspectChromeBinary();
  const userDataDir = mkdtempSync(join(tmpdir(), "belljar-oracle-golden-"));
  const args = [
    ...(mode === "headless-new" ? ["--headless=new", buildChromeScreenInfoArg(1440, 900)] : []),
    `--user-data-dir=${userDataDir}`,
    `--ignore-certificate-errors-spki-list=${server.pin}`,
    "--no-first-run",
    "--no-default-browser-check",
    ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
    "--lang=en-US",
    "--window-size=1280,720",
    `${server.origin}/`,
  ];
  const child = spawn(binary.executablePath, args, { stdio: "ignore", detached: true });
  const exited = new Promise((resolve) => child.once("exit", resolve).once("error", resolve));
  try {
    const inPage = await server.waitForReport();
    return {
      profile: "golden-real-chrome",
      engine: `real-chrome-${mode}`,
      executablePath: binary.executablePath,
      browserVersion: binary.version,
      durationMs: Math.round(performance.now() - started),
      ...server.captured(),
      inPage,
    };
  } finally {
    // The profile is thrown away, so nothing is lost by killing the whole group at once.
    signalProcessGroup(child.pid ?? 0, "SIGKILL");
    await exited;
    rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}
