// SPDX-License-Identifier: Apache-2.0
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { release as osRelease } from "node:os";
import { debuglog } from "node:util";
import {
  type EngineSlotConfig,
  type EngineSlotInfo,
  isValidEngineDigest,
  isValidEngineLabel,
} from "@belljar/contracts/stealth";
import {
  buildEngineSlotInfo,
  type ChromeBinaryInfo,
  DEFAULT_CHROME_VERSION_TIMEOUT_MS,
  inspectChromeBinaryAsync,
  verifyEngineBinaryDigest,
} from "@belljar/engine";
import { type BelljarBrowser, type BrowserSession, createBrowser, EgressRefusedError } from "@belljar/sdk";
import { resolveRuntimeDir } from "./browse-state.ts";
import {
  classifyChromeBinaryFailure,
  classifyLaunchFailure,
  type DoctorCheck,
  inspectLiveSandbox,
  type ProbeOwnerStateOptions,
  preflightSandbox,
  probeFdHandoff,
  probeManagedNetnsHelper,
  probeOwnerState,
  probeStateDir,
  usesSessionOwners,
  verifyProcessGroupReap,
} from "./doctor-probes.ts";

export type { DoctorCheck } from "./doctor-probes.ts";

export interface DoctorOptions {
  jsonOnly?: boolean;
  managed?: boolean;
  timeoutMs?: number;
}

const DEFAULT_LAUNCH_TIMEOUT_MS = 5_000;
const DEFAULT_EGRESS_TIMEOUT_MS = 1_500;
const DEFAULT_REAP_TIMEOUT_MS = 600;

/**
 * Owner records with dead PIDs fail doctor. Stale tombstones alone only warn: they are compacted by an
 * owner-mode scan, so a host that left owner mode would otherwise fail doctor forever.
 */
export function ownerStateCheck(
  stateDir: string,
  warnings: string[],
  options?: ProbeOwnerStateOptions,
): DoctorCheck {
  const check = probeOwnerState(stateDir, options);
  if (check.ok || check.reason !== "stale_owner_tombstones") return check;
  if (check.hint) warnings.push(`owner_state: ${check.hint}`);
  return { name: check.name, ok: true, detail: check.detail, ms: check.ms };
}

/** Without session owners nothing uses the helper, so a host that cannot build it is still healthy. */
async function fdHandoffCheck(stateDir: string, warnings: string[]): Promise<DoctorCheck> {
  const check = await probeFdHandoff();
  if (check.ok || usesSessionOwners(stateDir)) return check;
  if (check.hint) warnings.push(`Optional: ${check.hint}`);
  return {
    name: check.name,
    ok: true,
    detail: "unavailable, not needed (session owners are off)",
    ms: check.ms,
  };
}

export function extractUpstreamProxyError(tree: string): string | null {
  const match = tree.match(/upstream_error:\s*[^\n]+/i);
  return match ? match[0].trim() : null;
}

/** The oracle fidelity suite is verified against Google Chrome; Chromium builds drift in subtle ways. */
export function chromeFlavorWarning(executablePath: string, engineLabel?: string): string | null {
  if (engineLabel && isValidEngineLabel(engineLabel.trim())) return null;
  return /chromium/i.test(executablePath) && !/google[ -]?chrome/i.test(executablePath)
    ? `${executablePath} looks like Chromium, not Google Chrome. Belljar's oracle fidelity results are verified against Google Chrome Stable; install it or set BELLJAR_CHROME_PATH.`
    : null;
}

function resolveExplicitDoctorBudgetMs(explicit?: number): number | undefined {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) return explicit;
  const fromEnv = process.env.BELLJAR_DOCTOR_TIMEOUT_MS
    ? Number.parseInt(process.env.BELLJAR_DOCTOR_TIMEOUT_MS, 10)
    : undefined;
  if (fromEnv !== undefined && Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return undefined;
}

/**
 * Computes a single doctor phase timeout. Without an explicit total budget, each phase gets its
 * own bounded default so one-time cold work (compiling libfdpass.so, hashing a 250 MiB Chrome
 * binary on cold disk) cannot starve cold_launch down to 500ms. When timeoutMs or
 * BELLJAR_DOCTOR_TIMEOUT_MS is set, the remaining total budget bounds each phase down to its floor.
 */
export function resolveDoctorPhaseTimeoutMs(
  phaseDefaultMs: number,
  phaseFloorMs: number,
  explicitBudgetMs: number | undefined,
  elapsedMs: number,
  allowBudgetExtension = false,
): number {
  if (explicitBudgetMs === undefined) return phaseDefaultMs;
  const remaining = Math.round(explicitBudgetMs - elapsedMs);
  const cap = allowBudgetExtension ? Math.max(phaseDefaultMs, explicitBudgetMs) : phaseDefaultMs;
  return Math.max(phaseFloorMs, Math.min(cap, remaining));
}

function isManagedRequested(explicit?: boolean): boolean {
  if (explicit === true) return true;
  const mode = (process.env.BELLJAR_MODE ?? process.env.BELLJAR_ISOLATION ?? "").trim().toLowerCase();
  return mode === "managed";
}

async function probeDenyAllEgress(session: BrowserSession, timeoutMs: number): Promise<DoctorCheck> {
  const t0 = performance.now();
  let originHits = 0;
  const server = http.createServer((_req, res) => {
    originHits += 1;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("origin-reached");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;
  const probeUrl = `http://127.0.0.1:${port}/doctor-deny-probe`;
  try {
    await session.goto(probeUrl, { timeoutMs: Math.max(400, timeoutMs) });
    return {
      name: "deny_all_egress",
      ok: false,
      reason: "deny_all_egress_bypassed",
      detail: `Deny-all egress unexpectedly allowed navigation to ${probeUrl} (originHits=${originHits})`,
      hint: "Verify HostEgressBroker refuses navigation when no allow list is passed",
      ms: Math.max(0, Math.round(performance.now() - t0)),
    };
  } catch (err) {
    const ms = Math.max(0, Math.round(performance.now() - t0));
    if (
      err instanceof EgressRefusedError &&
      (err.reason === "origin_not_allowed" || err.reason === "ssrf_private_ip_blocked") &&
      originHits === 0
    ) {
      return {
        name: "deny_all_egress",
        ok: true,
        detail: `Refused unallowed origin as expected (${err.reason}, originHits=0)`,
        ms,
      };
    }
    if (originHits > 0) {
      return {
        name: "deny_all_egress",
        ok: false,
        reason: "deny_all_egress_bypassed",
        detail: `Probe origin received ${originHits} request(s) under deny-all policy`,
        hint: "Verify HostEgressBroker blocks traffic before dialing any origin",
        ms,
      };
    }
    return {
      name: "deny_all_egress",
      ok: false,
      reason: "deny_all_egress_unexpected_error",
      detail: `Unexpected error: ${err instanceof Error ? err.message : String(err)}`,
      hint: "Verify HostEgressBroker refuses navigation when no allow list is passed",
      ms,
    };
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
}

/** The point of it all: an allowed page loads, runs its script, and can be read back. */
async function probeAllowedPage(browser: BelljarBrowser, pids: Set<number>, timeoutMs: number) {
  const t0 = performance.now();
  const name = "allowed_page";
  const page =
    "<!doctype html><title>doctor</title><h1></h1><script>document.querySelector('h1').textContent='sum '+(40+2)</script>";
  const server = http.createServer((_req, res) =>
    res.writeHead(200, { "content-type": "text/html" }).end(page),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  const ms = () => Math.max(0, Math.round(performance.now() - t0));
  try {
    const session = await browser.open({
      ttlMs: 15_000,
      allow: [origin],
      egressPolicy: { allowLoopbackOrigins: [origin] },
    });
    for (const pid of browser.liveTrackedPids) pids.add(pid);
    await session.goto(`${origin}/`, { timeoutMs });
    const { tree } = await session.snapshot();
    await session.close("completed");
    if (!tree.includes("sum 42")) throw new Error(`the page loaded but read back as ${JSON.stringify(tree)}`);
    return { name, ok: true, detail: "Loaded an allowed page, ran its script and read it back", ms: ms() };
  } catch (error) {
    return {
      name,
      ok: false,
      reason: "allowed_page_failed",
      detail: `Could not open an allowed page: ${error instanceof Error ? error.message : String(error)}`,
      hint: "Chrome starts but cannot browse. Check proxy settings (HTTP_PROXY, NO_PROXY) and local firewall rules",
      ms: ms(),
    };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
}

function readDoctorEngineSlot(checks: DoctorCheck[]): EngineSlotConfig | undefined {
  const executablePath = process.env.BELLJAR_CHROME_PATH?.trim() || undefined;
  const expectedDigest = process.env.BELLJAR_CHROME_DIGEST?.trim() || undefined;
  const label = process.env.BELLJAR_ENGINE_LABEL?.trim() || undefined;
  const nativeCrossOs = process.env.BELLJAR_ENGINE_NATIVE_CROSS_OS?.trim() === "1";
  const errors: string[] = [];
  if (label !== undefined && !isValidEngineLabel(label)) {
    errors.push(`Invalid BELLJAR_ENGINE_LABEL "${label}"`);
  }
  if (expectedDigest !== undefined && !isValidEngineDigest(expectedDigest)) {
    errors.push(`Invalid BELLJAR_CHROME_DIGEST "${expectedDigest}" (expected sha256:<64 hex>)`);
  }
  if (errors.length > 0) {
    checks.push({
      name: "engine_slot",
      ok: false,
      reason: "invalid_engine_slot",
      detail: errors.join("; "),
      hint: "Fix BELLJAR_ENGINE_LABEL / BELLJAR_CHROME_DIGEST environment variables",
      ms: 0,
    });
    return undefined;
  }
  if (!executablePath && !expectedDigest && !label && !nativeCrossOs) return undefined;
  return {
    ...(executablePath ? { executablePath } : {}),
    ...(expectedDigest ? { expectedDigest } : {}),
    ...(label ? { label } : {}),
    ...(nativeCrossOs ? { capabilities: { nativeCrossOsPersona: true } } : {}),
  };
}

function buildDoctorChromePayload(
  chromeInfo: ChromeBinaryInfo | null,
  engineSlot: EngineSlotConfig | undefined,
): (ChromeBinaryInfo & { engine: EngineSlotInfo }) | null {
  if (!chromeInfo) return null;
  return {
    executablePath: chromeInfo.executablePath,
    ...(chromeInfo.productName ? { productName: chromeInfo.productName } : {}),
    version: chromeInfo.version,
    major: chromeInfo.major,
    digest: chromeInfo.digest,
    engine: buildEngineSlotInfo(chromeInfo, engineSlot),
  };
}

function renderDoctorOutput(
  jsonOnly: boolean,
  payload: {
    ok: boolean;
    platform: NodeJS.Platform;
    osRelease: string;
    arch: string;
    stateDir: string;
    managed: boolean;
    chrome: (ChromeBinaryInfo & { engine: EngineSlotInfo }) | null;
    coldLaunchMs: number;
    leakedPids: number[];
    checks: DoctorCheck[];
    warnings: string[];
  },
): void {
  if (jsonOnly) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  console.log(`Belljar Doctor (${payload.platform} ${payload.osRelease} ${payload.arch})`);
  if (payload.chrome) {
    console.log(`Chrome: ${payload.chrome.version} (${payload.chrome.executablePath})`);
    console.log(`Digest: ${payload.chrome.digest}`);
  }
  for (const check of payload.checks) {
    const icon = check.ok ? "PASS" : "FAIL";
    const reasonTag = !check.ok && check.reason ? ` [${check.reason}]` : "";
    console.log(`  [${icon}] ${check.name}${reasonTag}: ${check.detail}`);
    if (!check.ok && check.hint) {
      console.log(`         fix: ${check.hint}`);
    }
  }
  for (const warning of payload.warnings) console.log(`  [WARN] ${warning}`);
}

export async function runDoctor(optionsOrJsonOnly: boolean | DoctorOptions = false): Promise<number> {
  const opts: DoctorOptions =
    typeof optionsOrJsonOnly === "boolean" ? { jsonOnly: optionsOrJsonOnly } : optionsOrJsonOnly;
  const jsonOnly = opts.jsonOnly === true;
  const managed = isManagedRequested(opts.managed);
  const explicitBudgetMs = resolveExplicitDoctorBudgetMs(opts.timeoutMs);
  const startedAt = performance.now();
  const phaseTimeoutMs = (phaseDefaultMs: number, phaseFloorMs: number, allowBudgetExtension = false) =>
    resolveDoctorPhaseTimeoutMs(
      phaseDefaultMs,
      phaseFloorMs,
      explicitBudgetMs,
      performance.now() - startedAt,
      allowBudgetExtension,
    );

  const checks: DoctorCheck[] = [];
  const warnings: string[] = [];
  const stateDir = resolveRuntimeDir();
  checks.push(probeStateDir(stateDir));
  checks.push(ownerStateCheck(stateDir, warnings));
  checks.push(await fdHandoffCheck(stateDir, warnings));

  let managedBlocked = false;
  if (managed) {
    const netnsCheck = await probeManagedNetnsHelper();
    checks.push(netnsCheck);
    managedBlocked = !netnsCheck.ok;
  }

  const engineSlot = readDoctorEngineSlot(checks);
  let chromeInfo: ChromeBinaryInfo | null = null;
  if (!managedBlocked) {
    const binaryStart = performance.now();
    try {
      const versionTimeoutMs = phaseTimeoutMs(DEFAULT_CHROME_VERSION_TIMEOUT_MS, 200);
      chromeInfo = await inspectChromeBinaryAsync(engineSlot?.executablePath, { versionTimeoutMs });
      verifyEngineBinaryDigest(chromeInfo, engineSlot?.expectedDigest);
      const flavor = chromeFlavorWarning(chromeInfo.executablePath, engineSlot?.label);
      if (flavor) warnings.push(flavor);
      const isFullSha256 = /^sha256:[0-9a-f]{64}$/.test(chromeInfo.digest);
      checks.push({
        name: "chrome_binary",
        ok: isFullSha256 && chromeInfo.major > 0,
        ...(!isFullSha256 || chromeInfo.major <= 0 ? { reason: "chrome_corrupt" } : {}),
        detail: `${chromeInfo.executablePath} (${chromeInfo.productName ?? "Chrome"} ${chromeInfo.version}, ${chromeInfo.digest})`,
        ...(!isFullSha256 ? { hint: "Binary digest did not match sha256:<64 hex>" } : {}),
        ms: Math.max(0, Math.round(performance.now() - binaryStart)),
      });
    } catch (error) {
      checks.push(classifyChromeBinaryFailure(error, binaryStart));
    }
  }

  const sandboxPreFail = !managedBlocked && chromeInfo ? preflightSandbox() : null;
  if (sandboxPreFail) checks.push(sandboxPreFail);

  let coldLaunchMs = 0;
  let leakedPids: number[] = [];

  if (!managedBlocked && chromeInfo && !sandboxPreFail) {
    const launchStart = performance.now();
    const browser = createBrowser({
      warmPoolSize: 0,
      maxConcurrent: 2,
      slotStartupTimeoutMs: phaseTimeoutMs(DEFAULT_LAUNCH_TIMEOUT_MS, 500, true),
    });
    const spawnedPgids = new Set<number>();
    try {
      const session = await browser.open({ ttlMs: 15_000, quietDenyAllWarning: true });
      coldLaunchMs = Math.max(1, Math.round(performance.now() - launchStart));
      for (const pid of browser.liveTrackedPids) spawnedPgids.add(pid);

      const digestMatched = session.readiness.engineDigest === chromeInfo.digest;
      checks.push({
        name: "cold_launch",
        ok: digestMatched,
        ...(!digestMatched ? { reason: "chrome_digest_mismatch" } : {}),
        detail: `Ready in ${coldLaunchMs}ms (boot=${session.readiness.bootMode}, digest=${session.readiness.engineDigest})`,
        ...(!digestMatched ? { hint: "Launched browser digest did not match inspected Chrome binary" } : {}),
        ms: coldLaunchMs,
      });

      const primaryPid = [...spawnedPgids][0];
      checks.push(
        primaryPid !== undefined
          ? inspectLiveSandbox(primaryPid)
          : {
              name: "sandbox",
              ok: false,
              reason: "sandbox_pid_missing",
              detail: "Could not locate Chrome PID to verify sandbox state",
              hint: "Verify LocalLeaseProvider tracks the spawned Chrome PID",
              ms: 0,
            },
      );

      const pageTimeoutMs = phaseTimeoutMs(DEFAULT_LAUNCH_TIMEOUT_MS, 500, true);
      checks.push(
        ...(await Promise.all([
          probeDenyAllEgress(session, phaseTimeoutMs(DEFAULT_EGRESS_TIMEOUT_MS, 200)),
          probeAllowedPage(browser, spawnedPgids, pageTimeoutMs),
        ])),
      );

      const retired = await session.close("completed");
      await browser.close();
      if (retired.reapedPid) spawnedPgids.add(retired.reapedPid);
      for (const pid of browser.liveTrackedPids) spawnedPgids.add(pid);

      const reapResult = await verifyProcessGroupReap(
        [...spawnedPgids],
        phaseTimeoutMs(DEFAULT_REAP_TIMEOUT_MS, 200),
      );
      leakedPids = reapResult.leakedPids;
      checks.push(reapResult.check);
    } catch (error) {
      for (const pid of browser.liveTrackedPids) spawnedPgids.add(pid);
      await browser.close().catch((closeErr) => {
        debuglog("belljar")(`doctor: Browser cleanup failed: ${String(closeErr)}`);
      });
      checks.push(classifyLaunchFailure(error, launchStart));
      if (spawnedPgids.size > 0) {
        const reapResult = await verifyProcessGroupReap([...spawnedPgids], 300);
        leakedPids = reapResult.leakedPids;
        if (!reapResult.check.ok) checks.push(reapResult.check);
      }
    }
  }

  const allPassed = checks.every((c) => c.ok);
  renderDoctorOutput(jsonOnly, {
    ok: allPassed,
    platform: process.platform,
    osRelease: osRelease(),
    arch: process.arch,
    stateDir,
    managed,
    chrome: buildDoctorChromePayload(chromeInfo, engineSlot),
    coldLaunchMs,
    leakedPids,
    checks,
    warnings,
  });

  return allPassed ? 0 : 1;
}
