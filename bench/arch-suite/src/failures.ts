// SPDX-License-Identifier: Apache-2.0
import type { ArchAdapter, ScenarioResult, SessionHandle } from "./adapter.ts";
import { RawSlowWsClient, SuiteCdpClient } from "./cdp-client.ts";
import type { LocalFixtureServer } from "./fixtures.ts";
import { findLivePids, MIB, r2, sampleResources, summarizeLatencies } from "./metrics.ts";
import type { WorkloadRunContext } from "./workloads.ts";

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function openAndPing(
  adapter: ArchAdapter,
  fixture: LocalFixtureServer,
  idem: string,
  sid: string,
  seq: number,
  timeoutMs = 15_000,
): Promise<{ session: SessionHandle; cdp: SuiteCdpClient; key: string }> {
  const session = await adapter.createSession({ allowOrigins: [fixture.origin], idempotencyKey: idem });
  const cdp = await SuiteCdpClient.connect(session.cdpUrl, session.cdpHeaders, timeoutMs);
  await cdp.attachPrimaryPage(timeoutMs);
  await cdp.navigateAndWait(`${fixture.origin}/idle?sid=${encodeURIComponent(sid)}`, timeoutMs);
  const ok = await cdp.evaluate<boolean>(
    `fetch(${JSON.stringify(`${fixture.origin}/api/ping?sid=${encodeURIComponent(sid)}&seq=${seq}`)}).then(r => r.ok)`,
    true,
    timeoutMs,
  );
  if (!ok) {
    cdp.close();
    await session.close().catch(() => {});
    throw new Error(`ping failed for ${sid}:${seq}`);
  }
  return { session, cdp, key: `ping:${sid}:${seq}` };
}

async function cleanup(session?: SessionHandle, cdp?: SuiteCdpClient): Promise<void> {
  try {
    cdp?.close();
  } catch {
    // ignore
  }
  if (session) {
    await session.close().catch(() => {});
  }
}

export async function runKillChromeFailure(ctx: WorkloadRunContext): Promise<ScenarioResult> {
  const tStart = performance.now();
  if (!ctx.adapter.faults?.killChrome) {
    return {
      id: "kill_chrome",
      category: "failure",
      title: "Kill Chrome mid-session (SIGKILL)",
      status: "not_runnable",
      durationMs: 0,
      n: 1,
      summary: "Adapter does not expose faults.killChrome",
      reason: "killChrome fault hook unavailable",
      metrics: {},
    };
  }

  let s1: SessionHandle | undefined;
  let c1: SuiteCdpClient | undefined;
  let s2: SessionHandle | undefined;
  let c2: SuiteCdpClient | undefined;
  const expectedKeys: string[] = [];

  try {
    const first = await openAndPing(ctx.adapter, ctx.fixture, `${ctx.runId}-kc-1`, `${ctx.runId}-kc`, 1);
    s1 = first.session;
    c1 = first.cdp;
    expectedKeys.push(first.key);

    const closedPromise = new Promise<{ code: number; reason: string; atMs: number }>((resolve) => {
      c1?.onClose((code, reason) => resolve({ code, reason, atMs: performance.now() }));
    });

    const tKill = performance.now();
    const { killedPids } = await ctx.adapter.faults.killChrome(s1);
    if (killedPids.length === 0) {
      throw new Error("killChrome found no Chrome PID to kill");
    }

    // Measure how fast the active CDP connection or command notices Chrome died.
    const detectOutcome = await Promise.race([
      closedPromise.then((ev) => ({
        kind: "ws_close" as const,
        ms: ev.atMs - tKill,
        detail: `code=${ev.code} ${ev.reason}`,
      })),
      c1
        .evaluate("1+1", false, 8_000)
        .then(() => ({
          kind: "unexpected_ok" as const,
          ms: performance.now() - tKill,
          detail: "eval succeeded",
        }))
        .catch((e) => ({ kind: "cmd_error" as const, ms: performance.now() - tKill, detail: errMsg(e) })),
      Bun.sleep(8_000).then(() => ({ kind: "timeout" as const, ms: 8_000, detail: "no signal within 8s" })),
    ]);

    // Cleanly close dead session handle and measure recovery to a fresh working session.
    await cleanup(s1, c1);
    s1 = undefined;
    c1 = undefined;

    const tRec = performance.now();
    const second = await openAndPing(ctx.adapter, ctx.fixture, `${ctx.runId}-kc-2`, `${ctx.runId}-kc`, 2);
    const recoveryMs = performance.now() - tRec;
    s2 = second.session;
    c2 = second.cdp;
    expectedKeys.push(second.key);

    const health = await ctx.adapter.healthCheck();
    const survivingKilled = findLivePids(killedPids);
    const audit = ctx.fixture.ledger.audit(expectedKeys);
    const ok =
      detectOutcome.kind !== "unexpected_ok" &&
      detectOutcome.kind !== "timeout" &&
      health.ok &&
      survivingKilled.length === 0 &&
      audit.lost === 0 &&
      audit.duplicated === 0;

    return {
      id: "kill_chrome",
      category: "failure",
      title: "Kill Chrome mid-session (SIGKILL)",
      status: ok ? "pass" : "fail",
      durationMs: r2(performance.now() - tStart),
      n: 1,
      summary: `detect=${r2(detectOutcome.ms)}ms (${detectOutcome.kind}), recovery=${r2(recoveryMs)}ms, leftovers=${survivingKilled.length}`,
      ...(!ok
        ? { reason: `detect=${detectOutcome.kind} (${detectOutcome.detail}), health=${health.ok}` }
        : {}),
      metrics: {
        detectionMs: r2(detectOutcome.ms),
        recoveryMs: r2(recoveryMs),
        effects: audit,
      },
      details: { killedPids, survivingKilled, detectOutcome, health },
    };
  } catch (err) {
    return {
      id: "kill_chrome",
      category: "failure",
      title: "Kill Chrome mid-session (SIGKILL)",
      status: "fail",
      durationMs: r2(performance.now() - tStart),
      n: 1,
      summary: `failed: ${errMsg(err)}`,
      reason: errMsg(err),
      metrics: {},
    };
  } finally {
    await cleanup(s1, c1);
    await cleanup(s2, c2);
  }
}

export async function runKillHostProcessFailure(ctx: WorkloadRunContext): Promise<ScenarioResult> {
  const tStart = performance.now();
  if (!ctx.adapter.faults?.killHostProcess) {
    return {
      id: "kill_host_process",
      category: "failure",
      title: "Kill host process (SIGKILL daemon)",
      status: "not_runnable",
      durationMs: 0,
      n: 1,
      summary: "Adapter does not expose faults.killHostProcess",
      reason: "killHostProcess fault hook unavailable",
      metrics: {},
    };
  }

  let s1: SessionHandle | undefined;
  let c1: SuiteCdpClient | undefined;
  let s2: SessionHandle | undefined;
  let c2: SuiteCdpClient | undefined;
  let restartFn: (() => Promise<void>) | undefined;
  const expectedKeys: string[] = [];

  try {
    const first = await openAndPing(ctx.adapter, ctx.fixture, `${ctx.runId}-kh-1`, `${ctx.runId}-kh`, 1);
    s1 = first.session;
    c1 = first.cdp;
    expectedKeys.push(first.key);
    const originalHostId = s1.hostId;
    const browserPidsBefore = (await ctx.adapter.listProcesses())
      .filter((p) => p.role === "browser")
      .map((p) => p.pid);

    const closedPromise = new Promise<{ code: number; atMs: number }>((resolve) => {
      c1?.onClose((code) => resolve({ code, atMs: performance.now() }));
    });

    const tKill = performance.now();
    const killed = await ctx.adapter.faults.killHostProcess(s1);
    restartFn = killed.restart;

    const detect = await Promise.race([
      closedPromise.then((ev) => ({ kind: "ws_close" as const, ms: ev.atMs - tKill, code: ev.code })),
      Bun.sleep(8_000).then(() => ({ kind: "timeout" as const, ms: 8_000, code: -1 })),
    ]);

    c1.close();
    c1 = undefined;
    s1 = undefined;

    // Measure failover to surviving host process.
    const tRec = performance.now();
    let recovered = false;
    let lastRecErr = "";
    for (let attempt = 0; attempt < 15; attempt++) {
      try {
        const second = await openAndPing(
          ctx.adapter,
          ctx.fixture,
          `${ctx.runId}-kh-2-${attempt}`,
          `${ctx.runId}-kh`,
          2,
          10_000,
        );
        s2 = second.session;
        c2 = second.cdp;
        expectedKeys.push(second.key);
        recovered = true;
        break;
      } catch (err) {
        lastRecErr = errMsg(err);
        await Bun.sleep(300);
      }
    }
    const recoveryMs = performance.now() - tRec;

    // Check whether killing the host daemon with SIGKILL left orphaned Chrome processes behind.
    const orphanedChromePids = findLivePids(browserPidsBefore).filter((pid) => pid !== s2?.browserPid);
    const audit = ctx.fixture.ledger.audit(expectedKeys);
    const failedOverToOtherHost = Boolean(s2?.hostId && originalHostId && s2.hostId !== originalHostId);
    const ok = detect.kind === "ws_close" && recovered && audit.lost === 0 && audit.duplicated === 0;

    return {
      id: "kill_host_process",
      category: "failure",
      title: "Kill host process (SIGKILL daemon)",
      status: ok ? "pass" : "fail",
      durationMs: r2(performance.now() - tStart),
      n: 1,
      summary: `detect=${r2(detect.ms)}ms, failover=${r2(recoveryMs)}ms (${originalHostId ?? "?"}->${s2?.hostId ?? "?"}), orphanedChrome=${orphanedChromePids.length}`,
      ...(!ok ? { reason: `detect=${detect.kind}, recovered=${recovered} (${lastRecErr})` } : {}),
      metrics: {
        detectionMs: r2(detect.ms),
        recoveryMs: r2(recoveryMs),
        effects: audit,
      },
      details: {
        killedPid: killed.killedPid,
        originalHostId,
        failoverHostId: s2?.hostId,
        failedOverToOtherHost,
        orphanedChromePids,
        lastRecErr: lastRecErr || undefined,
      },
    };
  } catch (err) {
    return {
      id: "kill_host_process",
      category: "failure",
      title: "Kill host process (SIGKILL daemon)",
      status: "fail",
      durationMs: r2(performance.now() - tStart),
      n: 1,
      summary: `failed: ${errMsg(err)}`,
      reason: errMsg(err),
      metrics: {},
    };
  } finally {
    await cleanup(s1, c1);
    await cleanup(s2, c2);
    if (restartFn) {
      await restartFn().catch(() => {});
    }
  }
}

export async function runControlPlaneRestartFailure(ctx: WorkloadRunContext): Promise<ScenarioResult> {
  const tStart = performance.now();
  if (!ctx.adapter.faults?.restartControlPlane) {
    return {
      id: "control_plane_restart",
      category: "failure",
      title: "Control-plane restart mid-session",
      status: "not_runnable",
      durationMs: 0,
      n: 1,
      summary: "Adapter does not expose faults.restartControlPlane",
      reason: "restartControlPlane fault hook unavailable",
      metrics: {},
    };
  }

  let s1: SessionHandle | undefined;
  let c1: SuiteCdpClient | undefined;
  let c1Reconnected: SuiteCdpClient | undefined;
  let s2: SessionHandle | undefined;
  let c2: SuiteCdpClient | undefined;
  const expectedKeys: string[] = [];

  try {
    const idem1 = `${ctx.runId}-cpr-1`;
    const first = await openAndPing(ctx.adapter, ctx.fixture, idem1, `${ctx.runId}-cpr`, 1);
    s1 = first.session;
    c1 = first.cdp;
    expectedKeys.push(first.key);

    const tRestart = performance.now();
    const { downtimeMs } = await ctx.adapter.faults.restartControlPlane();

    // 1. Check if existing mid-session CDP survived or can reconnect cleanly after restart.
    let activeWsSurvived = false;
    let reconnectSucceeded = false;
    try {
      const v = await c1.evaluate<number>("1 + 1", false, 3_000);
      if (v === 2) activeWsSurvived = true;
    } catch {
      activeWsSurvived = false;
    }

    if (!activeWsSurvived && s1.refreshCdp) {
      try {
        const fresh = await s1.refreshCdp();
        c1Reconnected = await SuiteCdpClient.connect(fresh.cdpUrl, fresh.cdpHeaders, 8_000);
        await c1Reconnected.attachPrimaryPage();
        const ok = await c1Reconnected.evaluate<boolean>(
          `fetch(${JSON.stringify(`${ctx.fixture.origin}/api/ping?sid=${ctx.runId}-cpr&seq=2`)}).then(r => r.ok)`,
          true,
        );
        if (ok) {
          expectedKeys.push(`ping:${ctx.runId}-cpr:2`);
          reconnectSucceeded = true;
        }
      } catch {
        reconnectSucceeded = false;
      }
    } else if (activeWsSurvived) {
      const ok = await c1.evaluate<boolean>(
        `fetch(${JSON.stringify(`${ctx.fixture.origin}/api/ping?sid=${ctx.runId}-cpr&seq=2`)}).then(r => r.ok)`,
        true,
      );
      if (ok) expectedKeys.push(`ping:${ctx.runId}-cpr:2`);
    }

    // 2. Check idempotency replay after restart (must return existing handle, never create duplicate!).
    let idemReplayedSameId = false;
    try {
      const replayed = await ctx.adapter.createSession({
        allowOrigins: [ctx.fixture.origin],
        idempotencyKey: idem1,
      });
      idemReplayedSameId = replayed.id === s1.id;
      if (!idemReplayedSameId) await replayed.close().catch(() => {});
    } catch {
      idemReplayedSameId = false;
    }

    // 3. Create a brand new session after restart and verify Step 3.
    const second = await openAndPing(ctx.adapter, ctx.fixture, `${ctx.runId}-cpr-3`, `${ctx.runId}-cpr`, 3);
    const recoveryMs = performance.now() - tRestart;
    s2 = second.session;
    c2 = second.cdp;
    expectedKeys.push(second.key);

    const audit = ctx.fixture.ledger.audit(expectedKeys);
    const sessionSurvivedOrReconnected = activeWsSurvived || reconnectSucceeded;
    const ok = sessionSurvivedOrReconnected && audit.lost === 0 && audit.duplicated === 0;

    return {
      id: "control_plane_restart",
      category: "failure",
      title: "Control-plane restart mid-session",
      status: ok ? "pass" : "fail",
      durationMs: r2(performance.now() - tStart),
      n: 1,
      summary: `downtime=${r2(downtimeMs)}ms, recovery=${r2(recoveryMs)}ms, wsSurvived=${activeWsSurvived}, cdpReconnected=${reconnectSucceeded}, idemDedup=${idemReplayedSameId}`,
      ...(!ok
        ? {
            reason: `mid-session did not survive or reconnect (wsSurvived=${activeWsSurvived}, reconnected=${reconnectSucceeded})`,
          }
        : {}),
      metrics: {
        recoveryMs: r2(recoveryMs),
        effects: audit,
      },
      details: { downtimeMs: r2(downtimeMs), activeWsSurvived, reconnectSucceeded, idemReplayedSameId },
    };
  } catch (err) {
    return {
      id: "control_plane_restart",
      category: "failure",
      title: "Control-plane restart mid-session",
      status: "fail",
      durationMs: r2(performance.now() - tStart),
      n: 1,
      summary: `failed: ${errMsg(err)}`,
      reason: errMsg(err),
      metrics: {},
    };
  } finally {
    c1Reconnected?.close();
    await cleanup(s1, c1);
    await cleanup(s2, c2);
  }
}

export async function runDbUnavailableFailure(ctx: WorkloadRunContext): Promise<ScenarioResult> {
  const tStart = performance.now();
  if (!ctx.adapter.faults?.setDbUnavailable) {
    return {
      id: "db_unavailable",
      category: "failure",
      title: "Control-plane DB unavailable",
      status: "not_runnable",
      durationMs: 0,
      n: 1,
      summary: "Adapter does not expose faults.setDbUnavailable",
      reason: "setDbUnavailable fault hook unavailable",
      metrics: {},
    };
  }

  let s1: SessionHandle | undefined;
  let c1: SuiteCdpClient | undefined;
  let s2: SessionHandle | undefined;
  let c2: SuiteCdpClient | undefined;
  const expectedKeys: string[] = [];
  let dbDown = false;

  try {
    const first = await openAndPing(ctx.adapter, ctx.fixture, `${ctx.runId}-db-1`, `${ctx.runId}-db`, 1);
    s1 = first.session;
    c1 = first.cdp;
    expectedKeys.push(first.key);

    const { mechanism } = await ctx.adapter.faults.setDbUnavailable(true);
    dbDown = true;

    // 1. New session create must fail closed cleanly while DB is down.
    let createFailedClosed = false;
    let createError = "";
    const tDet = performance.now();
    try {
      const stray = await ctx.adapter.createSession({
        allowOrigins: [ctx.fixture.origin],
        idempotencyKey: `${ctx.runId}-db-during-outage`,
      });
      await stray.close().catch(() => {});
    } catch (err) {
      createFailedClosed = true;
      createError = errMsg(err);
    }
    const detectionMs = performance.now() - tDet;

    // 2. Check /readyz health during DB outage.
    const healthDuring = await ctx.adapter.healthCheck();

    // 3. Existing active session should keep running over CDP despite control-plane DB outage.
    let activeSessionKeptWorking = false;
    try {
      const ok = await c1.evaluate<boolean>(
        `fetch(${JSON.stringify(`${ctx.fixture.origin}/api/ping?sid=${ctx.runId}-db&seq=2`)}).then(r => r.ok)`,
        true,
        6_000,
      );
      if (ok) {
        expectedKeys.push(`ping:${ctx.runId}-db:2`);
        activeSessionKeptWorking = true;
      }
    } catch {
      activeSessionKeptWorking = false;
    }

    // 4. Restore DB and measure recovery time to first healthy new session.
    const tRec = performance.now();
    await ctx.adapter.faults.setDbUnavailable(false);
    dbDown = false;
    const second = await openAndPing(ctx.adapter, ctx.fixture, `${ctx.runId}-db-3`, `${ctx.runId}-db`, 3);
    const recoveryMs = performance.now() - tRec;
    s2 = second.session;
    c2 = second.cdp;
    expectedKeys.push(second.key);

    const healthAfter = await ctx.adapter.healthCheck();
    const audit = ctx.fixture.ledger.audit(expectedKeys);
    const ok =
      createFailedClosed &&
      activeSessionKeptWorking &&
      healthAfter.ok &&
      audit.lost === 0 &&
      audit.duplicated === 0;

    return {
      id: "db_unavailable",
      category: "failure",
      title: "Control-plane DB unavailable",
      status: ok ? "pass" : "fail",
      durationMs: r2(performance.now() - tStart),
      n: 1,
      summary: `failClosed=${createFailedClosed}, readyzDuring=${healthDuring.status}, activeSessionSurvived=${activeSessionKeptWorking}, recovery=${r2(recoveryMs)}ms`,
      ...(!ok
        ? {
            reason: `failClosed=${createFailedClosed}, activeSurvived=${activeSessionKeptWorking}, healthAfter=${healthAfter.ok}`,
          }
        : {}),
      metrics: {
        detectionMs: r2(detectionMs),
        recoveryMs: r2(recoveryMs),
        effects: audit,
      },
      details: {
        mechanism,
        createFailedClosed,
        createError,
        healthDuring,
        healthAfter,
        activeSessionKeptWorking,
      },
    };
  } catch (err) {
    return {
      id: "db_unavailable",
      category: "failure",
      title: "Control-plane DB unavailable",
      status: "fail",
      durationMs: r2(performance.now() - tStart),
      n: 1,
      summary: `failed: ${errMsg(err)}`,
      reason: errMsg(err),
      metrics: {},
    };
  } finally {
    if (dbDown) {
      await ctx.adapter.faults.setDbUnavailable(false).catch(() => {});
    }
    await cleanup(s1, c1);
    await cleanup(s2, c2);
  }
}

export async function runSlowClientBackpressureFailure(ctx: WorkloadRunContext): Promise<ScenarioResult> {
  const tStart = performance.now();
  let slowSession: SessionHandle | undefined;
  let canarySession: SessionHandle | undefined;
  let canaryCdp: SuiteCdpClient | undefined;
  let slowRaw: RawSlowWsClient | undefined;
  let slowSetupCdp: SuiteCdpClient | undefined;

  try {
    slowSession = await ctx.adapter.createSession({
      allowOrigins: [ctx.fixture.origin],
      idempotencyKey: `${ctx.runId}-bp-slow`,
    });
    canarySession = await ctx.adapter.createSession({
      allowOrigins: [ctx.fixture.origin],
      idempotencyKey: `${ctx.runId}-bp-canary`,
    });

    // Navigate slow session to /slow-stream first, then disconnect normal client and attach paused raw TCP WS.
    slowSetupCdp = await SuiteCdpClient.connect(slowSession.cdpUrl, slowSession.cdpHeaders);
    await slowSetupCdp.attachPrimaryPage();
    await slowSetupCdp.navigateAndWait(`${ctx.fixture.origin}/slow-stream`);
    slowSetupCdp.close();
    slowSetupCdp = undefined;

    canaryCdp = await SuiteCdpClient.connect(canarySession.cdpUrl, canarySession.cdpHeaders);
    await canaryCdp.attachPrimaryPage();
    await canaryCdp.navigateAndWait(`${ctx.fixture.origin}/idle?sid=bp-canary`);

    // Measure canary baseline latency before slow-client pressure.
    const canaryBeforeMs: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      await canaryCdp.evaluate<number>("1 + 1");
      canaryBeforeMs.push(performance.now() - t0);
    }

    const resBefore = sampleResources(await ctx.adapter.listProcesses(), false);

    // Connect raw TCP WS client and STOP reading from kernel socket to build server-side send backpressure.
    const wsCreds = slowSession.refreshCdp
      ? await slowSession.refreshCdp()
      : { cdpUrl: slowSession.cdpUrl, cdpHeaders: slowSession.cdpHeaders };
    slowRaw = await RawSlowWsClient.connect(wsCreds.cdpUrl, wsCreds.cdpHeaders);
    slowRaw.pauseReading();

    const tPressure = performance.now();
    // Flood server with requests that each produce a ~256 KiB reply without draining TCP recv buffer.
    let framesSent = 0;
    const burstCount = ctx.scale === "fast" ? 80 : 160;
    for (let i = 1; i <= burstCount; i++) {
      const sent = slowRaw.sendText(
        JSON.stringify({
          id: i,
          method: "Runtime.evaluate",
          params: { expression: `"B".repeat(256 * 1024)`, returnByValue: true },
        }),
      );
      if (!sent) break;
      framesSent += 1;
    }

    // While slow client is wedged, run 40 timed CDP probes on healthy canary session!
    const canaryDuringMs: number[] = [];
    let canaryErrors = 0;
    for (let i = 0; i < 40; i++) {
      const t0 = performance.now();
      try {
        const v = await canaryCdp.evaluate<number>(`${i} + 10`, false, 5_000);
        if (v !== i + 10) canaryErrors += 1;
        canaryDuringMs.push(performance.now() - t0);
      } catch {
        canaryErrors += 1;
      }
      await Bun.sleep(25);
    }

    const resPeak = sampleResources(await ctx.adapter.listProcesses(), false);
    const slowClosedByServer = slowRaw.isClosed;
    const detectionMs = slowRaw.closeTimestampMs ? r2(slowRaw.closeTimestampMs - tPressure) : undefined;

    slowRaw.destroy();
    slowRaw = undefined;
    await Bun.sleep(400);

    const resAfter = sampleResources(await ctx.adapter.listProcesses(), false);
    const health = await ctx.adapter.healthCheck();

    const baseLat = summarizeLatencies(canaryBeforeMs);
    const duringLat = summarizeLatencies(canaryDuringMs);
    const rssDeltaMiB = r2((resPeak.totalRssBytes - resBefore.totalRssBytes) / MIB);
    const ok = canaryErrors === 0 && health.ok && rssDeltaMiB < 512;

    return {
      id: "slow_client_backpressure",
      category: "failure",
      title: "Slow client and backpressure",
      status: ok ? "pass" : "fail",
      durationMs: r2(performance.now() - tStart),
      n: canaryDuringMs.length,
      summary: `canary p50 ${baseLat.p50Ms}ms->${duringLat.p50Ms}ms (p99=${duringLat.p99Ms}ms, err=${canaryErrors}), slowShed=${slowClosedByServer}, rssDelta=${rssDeltaMiB} MiB`,
      ...(!ok
        ? { reason: `canaryErrors=${canaryErrors}, health=${health.ok}, rssDeltaMiB=${rssDeltaMiB}` }
        : {}),
      metrics: {
        latency: duringLat,
        subLatencies: { canaryBaseline: baseLat },
        peakRssMiB: r2(resPeak.totalRssBytes / MIB),
        rssDeltaMiB,
        ...(detectionMs !== undefined ? { detectionMs } : {}),
      },
      details: {
        framesSent,
        slowClosedByServer,
        canaryErrors,
        postDisconnectRssMiB: r2(resAfter.totalRssBytes / MIB),
        health,
      },
    };
  } catch (err) {
    return {
      id: "slow_client_backpressure",
      category: "failure",
      title: "Slow client and backpressure",
      status: "fail",
      durationMs: r2(performance.now() - tStart),
      n: 0,
      summary: `failed: ${errMsg(err)}`,
      reason: errMsg(err),
      metrics: {},
    };
  } finally {
    slowRaw?.destroy();
    slowSetupCdp?.close();
    await cleanup(slowSession);
    await cleanup(canarySession, canaryCdp);
  }
}

export async function runDiskFullFailure(ctx: WorkloadRunContext): Promise<ScenarioResult> {
  const tStart = performance.now();
  if (!ctx.adapter.faults?.setDiskFull) {
    return {
      id: "disk_full",
      category: "failure",
      title: "Disk full (ENOSPC)",
      status: "not_runnable",
      durationMs: 0,
      n: 1,
      summary: "Adapter does not expose faults.setDiskFull",
      reason: "setDiskFull fault hook unavailable",
      metrics: {},
    };
  }

  let diskFullActive = false;
  let session: SessionHandle | undefined;
  let cdp: SuiteCdpClient | undefined;

  try {
    const setup = await ctx.adapter.faults.setDiskFull(true);
    if (!setup.supported) {
      return {
        id: "disk_full",
        category: "failure",
        title: "Disk full (ENOSPC)",
        status: "not_runnable",
        durationMs: r2(performance.now() - tStart),
        n: 0,
        summary: `Not runnable here: ${setup.reason ?? setup.mechanism}`,
        reason: setup.reason ?? setup.mechanism,
        metrics: {},
      };
    }
    diskFullActive = true;

    // Attempt operations that write to disk (session creation and/or file upload / profile save) on the full volume.
    let writeFailedCleanly = false;
    let failureDetail = "";
    const tDet = performance.now();
    try {
      session = await ctx.adapter.createSession({
        allowOrigins: [ctx.fixture.origin],
        idempotencyKey: `${ctx.runId}-diskfull-1`,
      });
      if (session.uploadFile) {
        const payload = new Uint8Array(256 * 1024);
        payload.fill(0x41);
        await session.uploadFile("enospc-test.bin", payload);
      }
      if (session.saveProfile) {
        await session.saveProfile(`enospc-prof-${ctx.runId.slice(0, 6)}`, [ctx.fixture.origin]);
      }
    } catch (err) {
      writeFailedCleanly = true;
      failureDetail = errMsg(err);
    }
    const detectionMs = performance.now() - tDet;
    await cleanup(session, cdp);
    session = undefined;
    cdp = undefined;

    // Control plane must remain alive (not crashed by unhandled ENOSPC).
    const healthDuring = await ctx.adapter.healthCheck();

    // Free space / clear disk-full condition and measure recovery.
    const tRec = performance.now();
    await ctx.adapter.faults.setDiskFull(false);
    diskFullActive = false;

    const recovered = await openAndPing(
      ctx.adapter,
      ctx.fixture,
      `${ctx.runId}-diskfull-rec`,
      `${ctx.runId}-df`,
      1,
    );
    const recoveryMs = performance.now() - tRec;
    session = recovered.session;
    cdp = recovered.cdp;
    const audit = ctx.fixture.ledger.audit([recovered.key]);

    const ok = writeFailedCleanly && healthDuring.ok && audit.lost === 0 && audit.duplicated === 0;
    return {
      id: "disk_full",
      category: "failure",
      title: "Disk full (ENOSPC)",
      status: ok ? "pass" : "fail",
      durationMs: r2(performance.now() - tStart),
      n: 1,
      summary: `enospcHandled=${writeFailedCleanly}, controlPlaneAlive=${healthDuring.ok}, recovery=${r2(recoveryMs)}ms`,
      ...(!ok ? { reason: `writeFailedCleanly=${writeFailedCleanly}, healthDuring=${healthDuring.ok}` } : {}),
      metrics: {
        detectionMs: r2(detectionMs),
        recoveryMs: r2(recoveryMs),
        effects: audit,
      },
      details: { mechanism: setup.mechanism, failureDetail, healthDuring },
    };
  } catch (err) {
    return {
      id: "disk_full",
      category: "failure",
      title: "Disk full (ENOSPC)",
      status: "fail",
      durationMs: r2(performance.now() - tStart),
      n: 1,
      summary: `failed: ${errMsg(err)}`,
      reason: errMsg(err),
      metrics: {},
    };
  } finally {
    await cleanup(session, cdp);
    if (diskFullActive) {
      await ctx.adapter.faults.setDiskFull(false).catch(() => {});
    }
  }
}

export async function runClockSkewFailure(ctx: WorkloadRunContext): Promise<ScenarioResult> {
  const tStart = performance.now();
  if (!ctx.adapter.faults?.setClockSkew) {
    return {
      id: "clock_skew",
      category: "failure",
      title: "Clock skew (+120s host vs control plane)",
      status: "not_runnable",
      durationMs: 0,
      n: 1,
      summary: "Adapter does not expose faults.setClockSkew",
      reason: "setClockSkew fault hook unavailable",
      metrics: {},
    };
  }

  let skewed = false;
  let s1: SessionHandle | undefined;
  let c1: SuiteCdpClient | undefined;
  let s2: SessionHandle | undefined;
  let c2: SuiteCdpClient | undefined;
  const expectedKeys: string[] = [];

  try {
    const applied = await ctx.adapter.faults.setClockSkew(120);
    if (!applied.supported) {
      return {
        id: "clock_skew",
        category: "failure",
        title: "Clock skew (+120s host vs control plane)",
        status: "not_runnable",
        durationMs: r2(performance.now() - tStart),
        n: 0,
        summary: `Not runnable here: ${applied.reason ?? applied.mechanism}`,
        reason: applied.reason ?? applied.mechanism,
        metrics: {},
      };
    }
    skewed = true;

    let skewSessionSucceeded = false;
    let skewError = "";
    const tProbe = performance.now();
    try {
      const res = await openAndPing(ctx.adapter, ctx.fixture, `${ctx.runId}-skew-1`, `${ctx.runId}-skew`, 1);
      s1 = res.session;
      c1 = res.cdp;
      expectedKeys.push(res.key);
      skewSessionSucceeded = true;
    } catch (err) {
      skewError = errMsg(err);
    }
    const probeMs = performance.now() - tProbe;
    await cleanup(s1, c1);
    s1 = undefined;
    c1 = undefined;

    // Restore normal clock and measure recovery.
    const tRec = performance.now();
    await ctx.adapter.faults.setClockSkew(0);
    skewed = false;
    const rec = await openAndPing(ctx.adapter, ctx.fixture, `${ctx.runId}-skew-rec`, `${ctx.runId}-skew`, 2);
    const recoveryMs = performance.now() - tRec;
    s2 = rec.session;
    c2 = rec.cdp;
    expectedKeys.push(rec.key);

    const audit = ctx.fixture.ledger.audit(expectedKeys);
    // Under +120s skew, either cleanly failing closed (auth/token rejected) OR completing cleanly without
    // corruption is informative; crashing or losing recovery is a failure.
    const healthAfter = await ctx.adapter.healthCheck();
    const ok = healthAfter.ok && audit.lost === 0 && audit.duplicated === 0;

    return {
      id: "clock_skew",
      category: "failure",
      title: "Clock skew (+120s host vs control plane)",
      status: ok ? "pass" : "fail",
      durationMs: r2(performance.now() - tStart),
      n: 1,
      summary: skewSessionSucceeded
        ? `tolerated +120s host skew (probe=${r2(probeMs)}ms), recovery=${r2(recoveryMs)}ms`
        : `rejected under +120s host skew (${skewError.slice(0, 80)}), recovery=${r2(recoveryMs)}ms`,
      metrics: {
        detectionMs: r2(probeMs),
        recoveryMs: r2(recoveryMs),
        effects: audit,
      },
      details: {
        offsetSec: 120,
        mechanism: applied.mechanism,
        skewSessionSucceeded,
        skewError: skewError || undefined,
      },
    };
  } catch (err) {
    return {
      id: "clock_skew",
      category: "failure",
      title: "Clock skew (+120s host vs control plane)",
      status: "fail",
      durationMs: r2(performance.now() - tStart),
      n: 1,
      summary: `failed: ${errMsg(err)}`,
      reason: errMsg(err),
      metrics: {},
    };
  } finally {
    await cleanup(s1, c1);
    await cleanup(s2, c2);
    if (skewed) {
      await ctx.adapter.faults.setClockSkew(0).catch(() => {});
    }
  }
}

export async function runNetworkPartitionFailure(ctx: WorkloadRunContext): Promise<ScenarioResult> {
  const tStart = performance.now();
  if (!ctx.adapter.faults?.setNetworkPartition) {
    return {
      id: "network_partition",
      category: "failure",
      title: "Network partition (local TCP blackhole)",
      status: "not_runnable",
      durationMs: 0,
      n: 1,
      summary: "Adapter does not expose faults.setNetworkPartition",
      reason: "setNetworkPartition fault hook unavailable",
      metrics: {},
    };
  }

  let partitionedHostId: string | undefined;
  let s1: SessionHandle | undefined;
  let c1: SuiteCdpClient | undefined;
  let s2: SessionHandle | undefined;
  let c2: SuiteCdpClient | undefined;
  let s3: SessionHandle | undefined;
  let c3: SuiteCdpClient | undefined;
  const expectedKeys: string[] = [];

  try {
    const first = await openAndPing(ctx.adapter, ctx.fixture, `${ctx.runId}-np-1`, `${ctx.runId}-np`, 1);
    s1 = first.session;
    c1 = first.cdp;
    expectedKeys.push(first.key);

    // Inject silent blackhole partition between control plane and the host serving s1.
    const tPart = performance.now();
    const part = await ctx.adapter.faults.setNetworkPartition(s1.hostId, "blackhole");
    partitionedHostId = part.hostId;

    // 1. Measure detection time on an in-flight CDP command to the partitioned host.
    let detectError = "";
    try {
      await c1.evaluate("1 + 1", false, 4_000);
      detectError = "unexpected_ok";
    } catch (err) {
      detectError = errMsg(err);
    }
    const detectionMs = performance.now() - tPart;
    c1.close();
    c1 = undefined;

    // 2. While host is still blackholed, create a new session and verify failover to surviving host.
    const tFailover = performance.now();
    let failoverSucceeded = false;
    let failoverErr = "";
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        const second = await openAndPing(
          ctx.adapter,
          ctx.fixture,
          `${ctx.runId}-np-failover-${attempt}`,
          `${ctx.runId}-np`,
          2,
          8_000,
        );
        s2 = second.session;
        c2 = second.cdp;
        expectedKeys.push(second.key);
        failoverSucceeded = true;
        break;
      } catch (err) {
        failoverErr = errMsg(err);
        await Bun.sleep(300);
      }
    }
    const failoverMs = performance.now() - tFailover;

    // 3. Heal partition and measure recovery back to healthy cluster.
    const tHeal = performance.now();
    await ctx.adapter.faults.setNetworkPartition(partitionedHostId, "pass");
    partitionedHostId = undefined;

    // Close old session on healed host and verify a fresh post-heal session succeeds.
    await cleanup(s1);
    s1 = undefined;
    const third = await openAndPing(ctx.adapter, ctx.fixture, `${ctx.runId}-np-healed`, `${ctx.runId}-np`, 3);
    const healRecoveryMs = performance.now() - tHeal;
    s3 = third.session;
    c3 = third.cdp;
    expectedKeys.push(third.key);

    const audit = ctx.fixture.ledger.audit(expectedKeys);
    const ok =
      detectError !== "unexpected_ok" && failoverSucceeded && audit.lost === 0 && audit.duplicated === 0;

    return {
      id: "network_partition",
      category: "failure",
      title: "Network partition (local TCP blackhole)",
      status: ok ? "pass" : "fail",
      durationMs: r2(performance.now() - tStart),
      n: 1,
      summary: `detect=${r2(detectionMs)}ms, failover=${r2(failoverMs)}ms (${part.hostId}->${s2?.hostId ?? "?"}), heal=${r2(healRecoveryMs)}ms`,
      ...(!ok ? { reason: `detect=${detectError}, failover=${failoverSucceeded} (${failoverErr})` } : {}),
      metrics: {
        detectionMs: r2(detectionMs),
        recoveryMs: r2(failoverMs),
        effects: audit,
      },
      details: {
        mechanism: part.mechanism,
        partitionedHostId: part.hostId,
        failoverHostId: s2?.hostId,
        failoverMs: r2(failoverMs),
        healRecoveryMs: r2(healRecoveryMs),
        detectError,
        failoverErr: failoverErr || undefined,
      },
    };
  } catch (err) {
    return {
      id: "network_partition",
      category: "failure",
      title: "Network partition (local TCP blackhole)",
      status: "fail",
      durationMs: r2(performance.now() - tStart),
      n: 1,
      summary: `failed: ${errMsg(err)}`,
      reason: errMsg(err),
      metrics: {},
    };
  } finally {
    if (partitionedHostId) {
      await ctx.adapter.faults.setNetworkPartition(partitionedHostId, "pass").catch(() => {});
    }
    await cleanup(s1, c1);
    await cleanup(s2, c2);
    await cleanup(s3, c3);
  }
}

export const ALL_FAILURES: readonly {
  readonly id: string;
  readonly run: (ctx: WorkloadRunContext) => Promise<ScenarioResult>;
}[] = [
  { id: "kill_chrome", run: runKillChromeFailure },
  { id: "kill_host_process", run: runKillHostProcessFailure },
  { id: "control_plane_restart", run: runControlPlaneRestartFailure },
  { id: "db_unavailable", run: runDbUnavailableFailure },
  { id: "slow_client_backpressure", run: runSlowClientBackpressureFailure },
  { id: "disk_full", run: runDiskFullFailure },
  { id: "clock_skew", run: runClockSkewFailure },
  { id: "network_partition", run: runNetworkPartitionFailure },
];
