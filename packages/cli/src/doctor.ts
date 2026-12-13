import { release as osRelease } from "node:os";
import { debuglog } from "node:util";
import { inspectChromeBinary, isProcessAlive } from "@belljar/engine";
import { createBrowser, EgressRefusedError } from "@belljar/sdk";

export function extractUpstreamProxyError(tree: string): string | null {
  const match = tree.match(/upstream_error:\s*[^\n]+/i);
  return match ? match[0].trim() : null;
}

/** The oracle fidelity suite is verified against Google Chrome; Chromium builds drift in subtle ways. */
export function chromeFlavorWarning(executablePath: string): string | null {
  return /chromium/i.test(executablePath) && !/google[ -]?chrome/i.test(executablePath)
    ? `${executablePath} looks like Chromium, not Google Chrome. Belljar's oracle fidelity results are verified against Google Chrome Stable; install it or set BELLJAR_CHROME_PATH.`
    : null;
}

export async function runDoctor(jsonOnly: boolean): Promise<number> {
  const checks: Array<{ name: string; ok: boolean; detail: string; hint?: string }> = [];
  const warnings: string[] = [];
  let chromeInfo: ReturnType<typeof inspectChromeBinary> | null = null;

  try {
    chromeInfo = inspectChromeBinary();
    const flavor = chromeFlavorWarning(chromeInfo.executablePath);
    if (flavor) warnings.push(flavor);
    const isFullSha256 = /^sha256:[0-9a-f]{64}$/.test(chromeInfo.digest);
    checks.push({
      name: "chrome_binary",
      ok: isFullSha256 && chromeInfo.major > 0,
      detail: `${chromeInfo.executablePath} (${chromeInfo.productName ?? "Chrome"} ${chromeInfo.version}, ${chromeInfo.digest})`,
      ...(!isFullSha256 ? { hint: "Binary digest did not match sha256:<64 hex>" } : {}),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    checks.push({
      name: "chrome_binary",
      ok: false,
      detail: msg,
      hint: "Install Google Chrome Stable or set BELLJAR_CHROME_PATH=/path/to/google-chrome",
    });
  }

  let coldLaunchMs = 0;
  let leakedPids: number[] = [];

  if (chromeInfo) {
    const browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
    const t0 = performance.now();
    try {
      const session = await browser.open({ ttlMs: 15_000 });
      coldLaunchMs = Math.max(1, Math.round(performance.now() - t0));
      checks.push({
        name: "cold_launch",
        ok: true,
        detail: `Ready in ${coldLaunchMs}ms (boot=${session.readiness.bootMode}, digest=${session.readiness.engineDigest})`,
      });

      let egressBlockedCorrectly = false;
      let egressDetail = "";
      try {
        await session.goto("https://example.com", { timeoutMs: 5_000 });
        egressDetail = "Deny-all egress unexpectedly allowed navigation to https://example.com";
      } catch (err) {
        if (err instanceof EgressRefusedError && err.reason === "origin_not_allowed") {
          egressBlockedCorrectly = true;
          egressDetail = `Refused unallowed origin as expected (${err.reason})`;
        } else {
          egressDetail = `Unexpected error: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      checks.push({
        name: "deny_all_egress",
        ok: egressBlockedCorrectly,
        detail: egressDetail,
        ...(!egressBlockedCorrectly
          ? { hint: "Verify HostEgressBroker refuses navigation when no allow list is passed" }
          : {}),
      });

      const retired = await session.close("completed");
      await browser.close();
      await new Promise((r) => setTimeout(r, 80));
      const candidatePids = [...(retired.reapedPid ? [retired.reapedPid] : []), ...browser.liveTrackedPids];
      leakedPids = [...new Set(candidatePids)].filter((pid) => isProcessAlive(pid));
      checks.push({
        name: "process_reap",
        ok: leakedPids.length === 0,
        detail:
          leakedPids.length === 0
            ? "0 leaked Chrome processes"
            : `Leaked Chrome PIDs: ${leakedPids.join(", ")}`,
        ...(leakedPids.length > 0 ? { hint: "Check OS signal / process group cleanup permissions" } : {}),
      });
    } catch (error) {
      await browser.close().catch(() => debuglog("belljar")("doctor: Browser cleanup failed"));
      const msg = error instanceof Error ? error.message : String(error);
      checks.push({
        name: "cold_launch",
        ok: false,
        detail: msg,
        hint: "Ensure Google Chrome can launch with --headless=new and stdio pipe fd 3/4 on this host",
      });
    }
  }

  const allPassed = checks.every((c) => c.ok);
  const payload = {
    ok: allPassed,
    platform: process.platform,
    osRelease: osRelease(),
    arch: process.arch,
    chrome: chromeInfo
      ? {
          executablePath: chromeInfo.executablePath,
          ...(chromeInfo.productName ? { productName: chromeInfo.productName } : {}),
          version: chromeInfo.version,
          major: chromeInfo.major,
          digest: chromeInfo.digest,
        }
      : null,
    coldLaunchMs,
    leakedPids,
    checks,
    warnings,
  };

  if (jsonOnly) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(`Belljar Doctor (${payload.platform} ${payload.osRelease} ${payload.arch})`);
    if (chromeInfo) {
      console.log(`Chrome: ${chromeInfo.version} (${chromeInfo.executablePath})`);
      console.log(`Digest: ${chromeInfo.digest}`);
    }
    for (const check of checks) {
      const icon = check.ok ? "PASS" : "FAIL";
      console.log(`  [${icon}] ${check.name}: ${check.detail}`);
      if (!check.ok && check.hint) {
        console.log(`         fix: ${check.hint}`);
      }
    }
    for (const warning of warnings) console.log(`  [WARN] ${warning}`);
  }

  return allPassed ? 0 : 1;
}
