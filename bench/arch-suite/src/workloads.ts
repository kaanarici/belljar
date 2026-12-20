// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import type { ArchAdapter, BootMode, ScenarioResult, SessionHandle, WireCounters } from "./adapter.ts";
import { SuiteCdpClient } from "./cdp-client.ts";
import type { LocalFixtureServer } from "./fixtures.ts";
import {
  detectSyscallSupport,
  diffWireCounters,
  emptyWireCounters,
  findLivePids,
  MIB,
  r2,
  r3,
  readLinuxSyscalls,
  sampleResources,
  summarizeLatencies,
} from "./metrics.ts";

export interface WorkloadRunContext {
  readonly adapter: ArchAdapter;
  readonly fixture: LocalFixtureServer;
  readonly scale: "fast" | "standard";
  readonly runId: string;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function wireSnapshot(adapter: ArchAdapter): WireCounters {
  return adapter.getWireCounters ? adapter.getWireCounters() : emptyWireCounters();
}

function makeWireMetrics(
  cdpTxBytes: number,
  cdpRxBytes: number,
  before: WireCounters,
  after: WireCounters,
  ops: number,
) {
  const diff = diffWireCounters(before, after);
  const totalBytes =
    cdpTxBytes +
    cdpRxBytes +
    diff.controlPlaneToHostTxBytes +
    diff.controlPlaneToHostRxBytes +
    diff.httpApiTxBytes +
    diff.httpApiRxBytes;
  return {
    cdpTxBytes,
    cdpRxBytes,
    controlToHostTxBytes: diff.controlPlaneToHostTxBytes,
    controlToHostRxBytes: diff.controlPlaneToHostRxBytes,
    httpApiTxBytes: diff.httpApiTxBytes,
    httpApiRxBytes: diff.httpApiRxBytes,
    totalBytes,
    ...(ops > 0 ? { bytesPerOp: Math.round(totalBytes / ops) } : {}),
  };
}

function makeSyscallsMetric(before: number | undefined, after: number | undefined) {
  const sup = detectSyscallSupport();
  if (sup.available && before !== undefined && after !== undefined) {
    return { available: true, count: Math.max(0, after - before) };
  }
  return { available: false, reason: sup.note };
}

async function openAndConnect(
  adapter: ArchAdapter,
  allowOrigin: string,
  extra: {
    idempotencyKey?: string;
    ttlMs?: number;
    profileId?: string;
    profileAllowedOrigins?: string[];
  } = {},
) {
  const t0 = performance.now();
  const session = await adapter.createSession({ allowOrigins: [allowOrigin], ...extra });
  const createMs = performance.now() - t0;
  const t1 = performance.now();
  const cdp = await SuiteCdpClient.connect(session.cdpUrl, session.cdpHeaders);
  await cdp.attachPrimaryPage();
  const cdpConnectMs = performance.now() - t1;
  return { session, cdp, createMs, cdpConnectMs };
}

async function safeCloseSession(
  session: SessionHandle | undefined,
  cdp: SuiteCdpClient | undefined,
): Promise<void> {
  try {
    cdp?.close();
  } catch {
    // ignore
  }
  if (session) {
    try {
      await session.close();
    } catch {
      // ignore
    }
  }
}

async function runSessionStartWorkload(
  ctx: WorkloadRunContext,
  kind: "cold_start" | "warm_start",
): Promise<ScenarioResult> {
  const isWarm = kind === "warm_start";
  const n = isWarm ? (ctx.scale === "fast" ? 6 : 15) : ctx.scale === "fast" ? 4 : 10;
  const tStart = performance.now();
  if (ctx.adapter.reconfigure) {
    await ctx.adapter.reconfigure({
      warmPoolSize: isWarm ? 4 : 0,
      maxConcurrent: 8,
    });
  }
  if (isWarm) {
    // Allow warm browser slots to finish booting before sampling.
    await Bun.sleep(2_200);
  }

  const procsBefore = await ctx.adapter.listProcesses();
  const resBefore = sampleResources(procsBefore, true);
  const sysBefore = readLinuxSyscalls(procsBefore.map((p) => p.pid));
  const wireBefore = wireSnapshot(ctx.adapter);

  const createMs: number[] = [];
  const connectMs: number[] = [];
  const readyMs: number[] = [];
  const bootModes: Record<BootMode, number> = { warm: 0, cold: 0, unknown: 0 };
  let cdpTx = 0;
  let cdpRx = 0;
  let peakRss = resBefore.totalRssBytes;
  const errors: string[] = [];

  for (let i = 0; i < n; i++) {
    let session: SessionHandle | undefined;
    let cdp: SuiteCdpClient | undefined;
    try {
      const t0 = performance.now();
      const opened = await openAndConnect(ctx.adapter, ctx.fixture.origin, {
        idempotencyKey: `${ctx.runId}-${kind}-${i}`,
      });
      session = opened.session;
      cdp = opened.cdp;
      await cdp.navigateAndWait(`${ctx.fixture.origin}/idle?sid=${kind}-${i}`);
      const marker = await cdp.evaluate<string>(`document.getElementById("idle-marker")?.textContent || ""`);
      if (marker !== `ready:${kind}-${i}`) {
        throw new Error(`unexpected marker: ${marker}`);
      }
      const total = performance.now() - t0;
      createMs.push(opened.createMs);
      connectMs.push(opened.cdpConnectMs);
      readyMs.push(total);
      bootModes[session.bootMode] += 1;

      const mid = sampleResources(await ctx.adapter.listProcesses(), false);
      if (mid.totalRssBytes > peakRss) peakRss = mid.totalRssBytes;
    } catch (err) {
      errors.push(`iter ${i}: ${errMsg(err)}`);
    } finally {
      if (cdp) {
        const st = cdp.getStats();
        cdpTx += st.txBytes;
        cdpRx += st.rxBytes;
      }
      await safeCloseSession(session, cdp);
    }
    if (isWarm && i + 1 < n) {
      await Bun.sleep(450);
    }
  }

  const procsAfter = await ctx.adapter.listProcesses();
  const resAfter = sampleResources(procsAfter, true);
  const sysAfter = readLinuxSyscalls(procsAfter.map((p) => p.pid));
  const wireAfter = wireSnapshot(ctx.adapter);
  const durationMs = r2(performance.now() - tStart);
  const lat = summarizeLatencies(readyMs);
  const createLat = summarizeLatencies(createMs);
  const warmHitRate = readyMs.length > 0 ? r2((bootModes.warm / readyMs.length) * 100) : 0;

  return {
    id: kind,
    category: "workload",
    title: isWarm ? "Warm session start" : "Cold session start",
    status: errors.length === 0 && readyMs.length === n ? "pass" : "fail",
    durationMs,
    n: readyMs.length,
    summary: isWarm
      ? `ready p50=${lat.p50Ms}ms (create p50=${createLat.p50Ms}ms), warmHit=${warmHitRate}% (${bootModes.warm}/${readyMs.length})`
      : `ready p50=${lat.p50Ms}ms (create p50=${createLat.p50Ms}ms), cold=${bootModes.cold}/${readyMs.length}`,
    ...(errors.length > 0 ? { reason: errors.slice(0, 3).join("; ") } : {}),
    metrics: {
      latency: lat,
      subLatencies: {
        create: createLat,
        cdpConnect: summarizeLatencies(connectMs),
      },
      throughput: { value: r2(readyMs.length / Math.max(0.001, durationMs / 1000)), unit: "sessions/s" },
      peakRssMiB: r2(peakRss / MIB),
      rssDeltaMiB: r2((peakRss - resBefore.totalRssBytes) / MIB),
      cpuMs: {
        driverUserMs: r2(resAfter.cpuUserMs - resBefore.cpuUserMs),
        driverSysMs: r2(resAfter.cpuSysMs - resBefore.cpuSysMs),
        childCpuMs: r2(Math.max(0, resAfter.childCpuMs - resBefore.childCpuMs)),
        msPerOp: readyMs.length > 0 ? r2((resAfter.cpuUserMs - resBefore.cpuUserMs) / readyMs.length) : 0,
      },
      allocations: {
        heapDeltaBytes: resAfter.driverHeapUsedBytes - resBefore.driverHeapUsedBytes,
        objectDelta: resAfter.driverObjectCount - resBefore.driverObjectCount,
      },
      syscalls: makeSyscallsMetric(sysBefore, sysAfter),
      wireBytes: makeWireMetrics(cdpTx, cdpRx, wireBefore, wireAfter, readyMs.length),
    },
    details: { bootModes, warmHitRatePct: warmHitRate, errors },
  };
}

export async function runCdpRttWorkload(ctx: WorkloadRunContext): Promise<ScenarioResult> {
  const n = ctx.scale === "fast" ? 300 : 1_000;
  const tStart = performance.now();
  if (ctx.adapter.reconfigure) {
    await ctx.adapter.reconfigure({ warmPoolSize: 0, maxConcurrent: 8 });
  }
  let session: SessionHandle | undefined;
  let cdp: SuiteCdpClient | undefined;

  try {
    const opened = await openAndConnect(ctx.adapter, ctx.fixture.origin, {
      idempotencyKey: `${ctx.runId}-cdp-rtt`,
    });
    session = opened.session;
    cdp = opened.cdp;
    await cdp.navigateAndWait(`${ctx.fixture.origin}/idle?sid=cdp-rtt`);

    for (let w = 0; w < 20; w++) {
      await cdp.evaluate<number>("1 + 1");
    }

    const procsBefore = await ctx.adapter.listProcesses();
    const resBefore = sampleResources(procsBefore, true);
    const sysBefore = readLinuxSyscalls(procsBefore.map((p) => p.pid));
    const wireBefore = wireSnapshot(ctx.adapter);
    const cdpBefore = cdp.getStats();

    const samples: number[] = [];
    const loopT0 = performance.now();
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      const val = await cdp.evaluate<number>(`${i} + 1`);
      const dt = performance.now() - t0;
      if (val !== i + 1) throw new Error(`CDP eval mismatch at ${i}: got ${String(val)}`);
      samples.push(dt);
    }
    const loopMs = performance.now() - loopT0;

    const cdpAfter = cdp.getStats();
    const procsAfter = await ctx.adapter.listProcesses();
    const resAfter = sampleResources(procsAfter, true);
    const sysAfter = readLinuxSyscalls(procsAfter.map((p) => p.pid));
    const wireAfter = wireSnapshot(ctx.adapter);

    const lat = summarizeLatencies(samples);
    const rps = r2(n / Math.max(0.001, loopMs / 1000));
    const heapDelta = resAfter.driverHeapUsedBytes - resBefore.driverHeapUsedBytes;

    return {
      id: "cdp_rtt",
      category: "workload",
      title: "CDP command round-trip microbench",
      status: "pass",
      durationMs: r2(performance.now() - tStart),
      n,
      summary: `p50=${lat.p50Ms}ms, p99=${lat.p99Ms}ms, p99.9=${lat.p999Ms}ms, ${rps} cmds/s`,
      metrics: {
        latency: lat,
        throughput: { value: rps, unit: "cmds/s" },
        peakRssMiB: r2(resAfter.totalRssBytes / MIB),
        cpuMs: {
          driverUserMs: r2(resAfter.cpuUserMs - resBefore.cpuUserMs),
          driverSysMs: r2(resAfter.cpuSysMs - resBefore.cpuSysMs),
          childCpuMs: r2(Math.max(0, resAfter.childCpuMs - resBefore.childCpuMs)),
          msPerOp: r3(
            (resAfter.cpuUserMs - resBefore.cpuUserMs + (resAfter.cpuSysMs - resBefore.cpuSysMs)) / n,
          ),
        },
        allocations: {
          heapDeltaBytes: heapDelta,
          objectDelta: resAfter.driverObjectCount - resBefore.driverObjectCount,
          bytesPerOp: Math.round(heapDelta / n),
        },
        syscalls: makeSyscallsMetric(sysBefore, sysAfter),
        wireBytes: makeWireMetrics(
          cdpAfter.txBytes - cdpBefore.txBytes,
          cdpAfter.rxBytes - cdpBefore.rxBytes,
          wireBefore,
          wireAfter,
          n,
        ),
      },
      details: { loopMs: r2(loopMs) },
    };
  } catch (err) {
    return {
      id: "cdp_rtt",
      category: "workload",
      title: "CDP command round-trip microbench",
      status: "fail",
      durationMs: r2(performance.now() - tStart),
      n: 0,
      summary: `failed: ${errMsg(err)}`,
      reason: errMsg(err),
      metrics: {},
    };
  } finally {
    await safeCloseSession(session, cdp);
  }
}

export async function runScriptedFlow20Workload(ctx: WorkloadRunContext): Promise<ScenarioResult> {
  const flows = ctx.scale === "fast" ? 2 : 5;
  const stepsPerFlow = 20;
  const tStart = performance.now();

  const procsBefore = await ctx.adapter.listProcesses();
  const resBefore = sampleResources(procsBefore, true);
  const sysBefore = readLinuxSyscalls(procsBefore.map((p) => p.pid));
  const wireBefore = wireSnapshot(ctx.adapter);

  const flowMs: number[] = [];
  const stepMs: number[] = [];
  const expectedKeys: string[] = [];
  const errors: string[] = [];
  let cdpTx = 0;
  let cdpRx = 0;
  let cdpCommands = 0;

  for (let f = 0; f < flows; f++) {
    const sid = `${ctx.runId}-flow-${f}`;
    let session: SessionHandle | undefined;
    let cdp: SuiteCdpClient | undefined;
    try {
      const opened = await openAndConnect(ctx.adapter, ctx.fixture.origin, {
        idempotencyKey: `${ctx.runId}-flow20-${f}`,
      });
      session = opened.session;
      cdp = opened.cdp;
      const tFlow = performance.now();
      await cdp.navigateAndWait(`${ctx.fixture.origin}/flow?sid=${encodeURIComponent(sid)}&page=1`);

      for (let step = 1; step <= stepsPerFlow; step++) {
        const tStep = performance.now();
        const nonce = `n${f}-${step}`;
        const expectedKey = `step:${sid}:${step}:${nonce}`;
        expectedKeys.push(expectedKey);

        // Fill input + select + stamp step/nonce attributes, then compute button center for real CDP mouse click.
        const modes = ["alpha", "beta", "gamma"];
        const mode = modes[step % modes.length] ?? "alpha";
        const box = await cdp.evaluate<{ x: number; y: number }>(
          `(() => {
            const inp = document.getElementById("note-input");
            const sel = document.getElementById("mode-select");
            const btn = document.getElementById("commit-btn");
            inp.value = ${JSON.stringify(`flow-${f}-step-${step}`)};
            sel.value = ${JSON.stringify(mode)};
            btn.dataset.step = ${JSON.stringify(String(step))};
            btn.dataset.nonce = ${JSON.stringify(nonce)};
            const r = btn.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`,
        );
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x: box.x,
          y: box.y,
          button: "left",
          clickCount: 1,
        });
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: box.x,
          y: box.y,
          button: "left",
          clickCount: 1,
        });

        // Wait for DOM status to reflect server response for this exact step+nonce.
        const ok = await cdp.evaluate<boolean>(
          `new Promise((resolve) => {
            const target = ${JSON.stringify(`ok:${expectedKey}:`)};
            const el = document.getElementById("last-status");
            const deadline = Date.now() + 8000;
            const poll = () => {
              if (el && el.textContent && el.textContent.startsWith(target)) { resolve(true); return; }
              if (Date.now() > deadline) { resolve(false); return; }
              setTimeout(poll, 10);
            };
            poll();
          })`,
          true,
        );
        if (!ok) {
          throw new Error(`step ${step} did not observe expected server ack (${expectedKey})`);
        }

        // Every 5th step (except final), perform a cross-document page navigation.
        if (step % 5 === 0 && step < stepsPerFlow) {
          const loaded = cdp.waitForEvent("Page.loadEventFired", 15_000);
          await cdp.evaluate(`document.getElementById("next-page").click()`);
          await loaded;
        }

        stepMs.push(performance.now() - tStep);
      }

      flowMs.push(performance.now() - tFlow);
    } catch (err) {
      errors.push(`flow ${f}: ${errMsg(err)}`);
    } finally {
      if (cdp) {
        const st = cdp.getStats();
        cdpTx += st.txBytes;
        cdpRx += st.rxBytes;
        cdpCommands += st.commandsSent;
      }
      await safeCloseSession(session, cdp);
    }
  }

  const procsAfter = await ctx.adapter.listProcesses();
  const resAfter = sampleResources(procsAfter, true);
  const sysAfter = readLinuxSyscalls(procsAfter.map((p) => p.pid));
  const wireAfter = wireSnapshot(ctx.adapter);
  const audit = ctx.fixture.ledger.audit(expectedKeys);
  const durationMs = r2(performance.now() - tStart);
  const flowLat = summarizeLatencies(flowMs);
  const stepLat = summarizeLatencies(stepMs);
  const ok = errors.length === 0 && audit.lost === 0 && audit.duplicated === 0 && flowMs.length === flows;

  return {
    id: "scripted_flow_20",
    category: "workload",
    title: "20-step scripted flow",
    status: ok ? "pass" : "fail",
    durationMs,
    n: stepMs.length,
    summary: `flow p50=${flowLat.p50Ms}ms, step p50=${stepLat.p50Ms}ms, effects=${audit.observed}/${audit.expected} (lost=${audit.lost}, dup=${audit.duplicated})`,
    ...(errors.length > 0 ? { reason: errors.slice(0, 3).join("; ") } : {}),
    metrics: {
      latency: stepLat,
      subLatencies: { fullFlow20: flowLat },
      throughput: { value: r2(stepMs.length / Math.max(0.001, durationMs / 1000)), unit: "steps/s" },
      peakRssMiB: r2(resAfter.totalRssBytes / MIB),
      cpuMs: {
        driverUserMs: r2(resAfter.cpuUserMs - resBefore.cpuUserMs),
        driverSysMs: r2(resAfter.cpuSysMs - resBefore.cpuSysMs),
        childCpuMs: r2(Math.max(0, resAfter.childCpuMs - resBefore.childCpuMs)),
      },
      allocations: {
        heapDeltaBytes: resAfter.driverHeapUsedBytes - resBefore.driverHeapUsedBytes,
        objectDelta: resAfter.driverObjectCount - resBefore.driverObjectCount,
      },
      syscalls: makeSyscallsMetric(sysBefore, sysAfter),
      wireBytes: makeWireMetrics(cdpTx, cdpRx, wireBefore, wireAfter, stepMs.length),
      effects: audit,
    },
    details: {
      flowsCompleted: flowMs.length,
      cdpCommandsPerStep: stepMs.length > 0 ? r2(cdpCommands / stepMs.length) : 0,
      errors,
    },
  };
}

export async function runExtractionHeavyWorkload(ctx: WorkloadRunContext): Promise<ScenarioResult> {
  const n = ctx.scale === "fast" ? 6 : 20;
  const tStart = performance.now();
  let session: SessionHandle | undefined;
  let cdp: SuiteCdpClient | undefined;

  try {
    const opened = await openAndConnect(ctx.adapter, ctx.fixture.origin, {
      idempotencyKey: `${ctx.runId}-extract`,
    });
    session = opened.session;
    cdp = opened.cdp;

    const tNav = performance.now();
    await cdp.navigateAndWait(`${ctx.fixture.origin}/extract`, 25_000);
    const navMs = performance.now() - tNav;

    const procsBefore = await ctx.adapter.listProcesses();
    const resBefore = sampleResources(procsBefore, true);
    const sysBefore = readLinuxSyscalls(procsBefore.map((p) => p.pid));
    const wireBefore = wireSnapshot(ctx.adapter);
    const cdpBefore = cdp.getStats();

    const extractMs: number[] = [];
    const extractExpr = `(() => {
      const rows = document.querySelectorAll("#catalog tbody tr.item-row");
      const out = new Array(rows.length);
      let checksum = 0;
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const price = Number(r.dataset.price);
        const stock = Number(r.dataset.stock);
        checksum = (checksum + price + stock) % 1000000007;
        out[i] = {
          id: Number(r.dataset.id),
          sku: r.children[1].textContent,
          cat: r.children[2].textContent,
          price,
          stock,
        };
      }
      return { count: out.length, checksum, payload: JSON.stringify(out) };
    })()`;

    let lastPayloadBytes = 0;
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      const res = await cdp.evaluate<{ count: number; checksum: number; payload: string }>(extractExpr);
      const dt = performance.now() - t0;
      if (res.count !== ctx.fixture.extractExpectedRows) {
        throw new Error(`expected ${ctx.fixture.extractExpectedRows} rows, got ${res.count}`);
      }
      if (res.checksum !== ctx.fixture.extractExpectedChecksum) {
        throw new Error(`checksum mismatch: ${res.checksum} !== ${ctx.fixture.extractExpectedChecksum}`);
      }
      lastPayloadBytes = Buffer.byteLength(res.payload, "utf8");
      extractMs.push(dt);
    }

    // Also time one full DOM.getDocument + DOM.getOuterHTML to measure large CDP DOM transfer.
    const tDom = performance.now();
    const doc = await cdp.send<{ root?: { nodeId?: number } }>("DOM.getDocument", { depth: 1 });
    let outerHtmlBytes = 0;
    if (doc.root?.nodeId) {
      const html = await cdp.send<{ outerHTML?: string }>("DOM.getOuterHTML", { nodeId: doc.root.nodeId });
      outerHtmlBytes = Buffer.byteLength(html.outerHTML ?? "", "utf8");
    }
    const outerHtmlMs = performance.now() - tDom;

    const cdpAfter = cdp.getStats();
    const procsAfter = await ctx.adapter.listProcesses();
    const resAfter = sampleResources(procsAfter, true);
    const sysAfter = readLinuxSyscalls(procsAfter.map((p) => p.pid));
    const wireAfter = wireSnapshot(ctx.adapter);

    const lat = summarizeLatencies(extractMs);
    const totalWireBytes = cdpAfter.rxBytes - cdpBefore.rxBytes;
    const durationMs = r2(performance.now() - tStart);

    return {
      id: "extraction_heavy",
      category: "workload",
      title: "Extraction-heavy page (2,500 rows / ~15k DOM nodes)",
      status: "pass",
      durationMs,
      n,
      summary: `p50=${lat.p50Ms}ms, p99=${lat.p99Ms}ms, payload=${Math.round(lastPayloadBytes / 1024)}KiB/extract, outerHTML=${Math.round(outerHtmlBytes / 1024)}KiB in ${r2(outerHtmlMs)}ms`,
      metrics: {
        latency: lat,
        throughput: { value: r2(totalWireBytes / MIB / Math.max(0.001, durationMs / 1000)), unit: "MiB/s" },
        peakRssMiB: r2(resAfter.totalRssBytes / MIB),
        rssDeltaMiB: r2((resAfter.totalRssBytes - resBefore.totalRssBytes) / MIB),
        cpuMs: {
          driverUserMs: r2(resAfter.cpuUserMs - resBefore.cpuUserMs),
          driverSysMs: r2(resAfter.cpuSysMs - resBefore.cpuSysMs),
          childCpuMs: r2(Math.max(0, resAfter.childCpuMs - resBefore.childCpuMs)),
        },
        allocations: {
          heapDeltaBytes: resAfter.driverHeapUsedBytes - resBefore.driverHeapUsedBytes,
          objectDelta: resAfter.driverObjectCount - resBefore.driverObjectCount,
        },
        syscalls: makeSyscallsMetric(sysBefore, sysAfter),
        wireBytes: makeWireMetrics(
          cdpAfter.txBytes - cdpBefore.txBytes,
          cdpAfter.rxBytes - cdpBefore.rxBytes,
          wireBefore,
          wireAfter,
          n,
        ),
      },
      details: {
        navMs: r2(navMs),
        outerHtmlMs: r2(outerHtmlMs),
        outerHtmlBytes,
        extractPayloadBytes: lastPayloadBytes,
        rowsVerified: ctx.fixture.extractExpectedRows,
      },
    };
  } catch (err) {
    return {
      id: "extraction_heavy",
      category: "workload",
      title: "Extraction-heavy page (2,500 rows / ~15k DOM nodes)",
      status: "fail",
      durationMs: r2(performance.now() - tStart),
      n: 0,
      summary: `failed: ${errMsg(err)}`,
      reason: errMsg(err),
      metrics: {},
    };
  } finally {
    await safeCloseSession(session, cdp);
  }
}

export async function runIdleDensityWorkload(ctx: WorkloadRunContext): Promise<ScenarioResult> {
  const targetSessions = ctx.scale === "fast" ? 6 : 12;
  const tStart = performance.now();

  if (ctx.adapter.reconfigure) {
    await ctx.adapter.reconfigure({
      warmPoolSize: 0,
      maxConcurrent: Math.max(16, targetSessions + 4),
    });
  }

  const procsBefore = await ctx.adapter.listProcesses();
  const resBefore = sampleResources(procsBefore, true);
  const wireBefore = wireSnapshot(ctx.adapter);

  const opened: Array<{ session: SessionHandle; cdp: SuiteCdpClient }> = [];
  const openMs: number[] = [];
  const probeMs: number[] = [];
  const errors: string[] = [];
  let cdpTx = 0;
  let cdpRx = 0;

  try {
    for (let i = 0; i < targetSessions; i++) {
      const t0 = performance.now();
      try {
        const item = await openAndConnect(ctx.adapter, ctx.fixture.origin, {
          idempotencyKey: `${ctx.runId}-density-${i}`,
          ttlMs: 120_000,
        });
        await item.cdp.navigateAndWait(`${ctx.fixture.origin}/idle?sid=dense-${i}`);
        opened.push({ session: item.session, cdp: item.cdp });
        openMs.push(performance.now() - t0);
      } catch (err) {
        errors.push(`open ${i}: ${errMsg(err)}`);
      }
    }

    // Hold all idle sessions concurrently to stabilize Chrome renderer/helper RSS.
    await Bun.sleep(2_000);
    const procsPeak = await ctx.adapter.listProcesses();
    const resPeak = sampleResources(procsPeak, false);

    // Probe every open session via CDP to confirm all sessions remain alive and responsive.
    let aliveProbes = 0;
    for (let i = 0; i < opened.length; i++) {
      const item = opened[i];
      if (!item) continue;
      const t0 = performance.now();
      try {
        const text = await item.cdp.evaluate<string>(
          `document.getElementById("idle-marker")?.textContent || ""`,
        );
        if (text === `ready:dense-${i}`) aliveProbes += 1;
        probeMs.push(performance.now() - t0);
      } catch (err) {
        errors.push(`probe ${i}: ${errMsg(err)}`);
      }
    }

    const browserPids = procsPeak.filter((p) => p.role === "browser").map((p) => p.pid);

    for (const item of opened) {
      const st = item.cdp.getStats();
      cdpTx += st.txBytes;
      cdpRx += st.rxBytes;
    }
    await Promise.all(opened.map((item) => safeCloseSession(item.session, item.cdp)));
    opened.length = 0;
    await Bun.sleep(800);

    const leakedBrowserPids = findLivePids(browserPids);
    const procsAfter = await ctx.adapter.listProcesses();
    const resAfter = sampleResources(procsAfter, true);
    const wireAfter = wireSnapshot(ctx.adapter);

    const count = Math.max(1, aliveProbes);
    const deltaRssBytes = Math.max(0, resPeak.totalRssBytes - resBefore.totalRssBytes);
    const rssPerSessionMiB = r2(deltaRssBytes / count / MIB);
    const browserRssPerSessionMiB = r2(resPeak.byRoleRssBytes.browser / count / MIB);
    const probeLat = summarizeLatencies(probeMs);

    return {
      id: "idle_density",
      category: "workload",
      title: `Many idle sessions (density, K=${targetSessions})`,
      status:
        aliveProbes === targetSessions && errors.length === 0 && leakedBrowserPids.length === 0
          ? "pass"
          : "fail",
      durationMs: r2(performance.now() - tStart),
      n: aliveProbes,
      summary: `${aliveProbes}/${targetSessions} alive, ${rssPerSessionMiB} MiB/session (total peak ${r2(resPeak.totalRssBytes / MIB)} MiB, browser=${browserRssPerSessionMiB} MiB/session), probe p50=${probeLat.p50Ms}ms`,
      ...(errors.length > 0 ? { reason: errors.slice(0, 3).join("; ") } : {}),
      metrics: {
        latency: probeLat,
        subLatencies: { open: summarizeLatencies(openMs) },
        rssPerSessionMiB,
        peakRssMiB: r2(resPeak.totalRssBytes / MIB),
        rssDeltaMiB: r2(deltaRssBytes / MIB),
        cpuMs: {
          driverUserMs: r2(resAfter.cpuUserMs - resBefore.cpuUserMs),
          driverSysMs: r2(resAfter.cpuSysMs - resBefore.cpuSysMs),
          childCpuMs: r2(Math.max(0, resAfter.childCpuMs - resBefore.childCpuMs)),
        },
        wireBytes: makeWireMetrics(cdpTx, cdpRx, wireBefore, wireAfter, count),
      },
      details: {
        targetSessions,
        aliveProbes,
        peakProcessCount: resPeak.processCount,
        byRolePeakMiB: {
          control_plane: r2(resPeak.byRoleRssBytes.control_plane / MIB),
          host: r2(resPeak.byRoleRssBytes.host / MIB),
          browser: r2(resPeak.byRoleRssBytes.browser / MIB),
        },
        postCloseRssMiB: r2(resAfter.totalRssBytes / MIB),
        leakedBrowserPids,
        errors,
      },
    };
  } finally {
    await Promise.all(opened.map((item) => safeCloseSession(item.session, item.cdp)));
  }
}

export async function runBurstAdmissionWorkload(ctx: WorkloadRunContext): Promise<ScenarioResult> {
  const maxConcurrent = ctx.scale === "fast" ? 4 : 8;
  const burstSize = ctx.scale === "fast" ? 8 : 16;
  const tStart = performance.now();

  if (ctx.adapter.reconfigure) {
    await ctx.adapter.reconfigure({
      warmPoolSize: Math.min(4, maxConcurrent),
      maxConcurrent,
    });
    await Bun.sleep(2_000);
  }

  const procsBefore = await ctx.adapter.listProcesses();
  const resBefore = sampleResources(procsBefore, true);
  const wireBefore = wireSnapshot(ctx.adapter);

  const admitted: SessionHandle[] = [];
  const admittedMs: number[] = [];
  const refusedMs: number[] = [];
  const errorMsgs: string[] = [];
  const expectedKeys: string[] = [];
  let cdpTx = 0;
  let cdpRx = 0;

  try {
    const tBurst = performance.now();
    // Fire `burstSize` distinct creates + 2 duplicate idempotency-key replays concurrently.
    const dupKey = `${ctx.runId}-burst-0`;
    const requests = [
      ...Array.from({ length: burstSize }, (_, i) => ({
        idem: `${ctx.runId}-burst-${i}`,
        isReplay: false,
      })),
      { idem: dupKey, isReplay: true },
      { idem: dupKey, isReplay: true },
    ];

    const outcomes = await Promise.all(
      requests.map(async (req) => {
        const t0 = performance.now();
        try {
          const s = await ctx.adapter.createSession({
            allowOrigins: [ctx.fixture.origin],
            idempotencyKey: req.idem,
          });
          return { ok: true as const, session: s, ms: performance.now() - t0, isReplay: req.isReplay };
        } catch (err) {
          const msg = errMsg(err);
          const isCapacityRefusal = /429|capacity|max_active|refused|busy/i.test(msg);
          return {
            ok: false as const,
            ms: performance.now() - t0,
            isCapacityRefusal,
            msg,
            isReplay: req.isReplay,
          };
        }
      }),
    );
    const burstWallMs = performance.now() - tBurst;

    const uniqueIds = new Set<string>();
    let replayDistinctIds = 0;
    let replayMatchedPrimary = 0;

    for (const out of outcomes) {
      if (out.ok) {
        admittedMs.push(out.ms);
        if (!uniqueIds.has(out.session.id)) {
          uniqueIds.add(out.session.id);
          admitted.push(out.session);
          if (out.isReplay) replayDistinctIds += 1;
        } else if (out.isReplay) {
          replayMatchedPrimary += 1;
        }
      } else if (out.isCapacityRefusal) {
        refusedMs.push(out.ms);
      } else {
        errorMsgs.push(out.msg);
      }
    }

    // Verify every admitted unique session can execute a real CDP ping recorded in the fixture ledger.
    await Promise.all(
      admitted.map(async (session, idx) => {
        let cdp: SuiteCdpClient | undefined;
        try {
          cdp = await SuiteCdpClient.connect(session.cdpUrl, session.cdpHeaders);
          await cdp.attachPrimaryPage();
          await cdp.navigateAndWait(`${ctx.fixture.origin}/idle?sid=burst-${idx}`);
          const key = `ping:burst-${idx}:1`;
          expectedKeys.push(key);
          const ok = await cdp.evaluate<boolean>(
            `fetch(${JSON.stringify(`${ctx.fixture.origin}/api/ping?sid=burst-${idx}&seq=1`)}).then(r => r.ok)`,
            true,
          );
          if (!ok) errorMsgs.push(`burst ping failed for session ${idx}`);
        } catch (err) {
          errorMsgs.push(`burst verify ${idx}: ${errMsg(err)}`);
        } finally {
          if (cdp) {
            const st = cdp.getStats();
            cdpTx += st.txBytes;
            cdpRx += st.rxBytes;
            cdp.close();
          }
        }
      }),
    );

    const procsPeak = await ctx.adapter.listProcesses();
    const resPeak = sampleResources(procsPeak, false);

    await Promise.all(admitted.map((s) => s.close().catch(() => {})));
    admitted.length = 0;

    const procsAfter = await ctx.adapter.listProcesses();
    const resAfter = sampleResources(procsAfter, true);
    const wireAfter = wireSnapshot(ctx.adapter);
    const audit = ctx.fixture.ledger.audit(expectedKeys);
    const lat = summarizeLatencies(admittedMs);
    const overAdmitted = uniqueIds.size > maxConcurrent;
    const status =
      uniqueIds.size > 0 &&
      !overAdmitted &&
      audit.lost === 0 &&
      audit.duplicated === 0 &&
      errorMsgs.length === 0
        ? "pass"
        : "fail";

    return {
      id: "burst_admission",
      category: "workload",
      title: `Burst admission (${burstSize} concurrent vs cap ${maxConcurrent})`,
      status,
      durationMs: r2(performance.now() - tStart),
      n: uniqueIds.size,
      summary: `admitted=${uniqueIds.size}/${burstSize}, capacityRefused=${refusedMs.length}, unexpectedErr=${errorMsgs.length}, replayDedup=${replayMatchedPrimary}/2, p50=${lat.p50Ms}ms`,
      ...(errorMsgs.length > 0 ? { reason: errorMsgs.slice(0, 3).join("; ") } : {}),
      metrics: {
        latency: lat,
        ...(refusedMs.length > 0 ? { subLatencies: { refused: summarizeLatencies(refusedMs) } } : {}),
        throughput: { value: r2(uniqueIds.size / Math.max(0.001, burstWallMs / 1000)), unit: "sessions/s" },
        peakRssMiB: r2(resPeak.totalRssBytes / MIB),
        cpuMs: {
          driverUserMs: r2(resAfter.cpuUserMs - resBefore.cpuUserMs),
          driverSysMs: r2(resAfter.cpuSysMs - resBefore.cpuSysMs),
          childCpuMs: r2(Math.max(0, resAfter.childCpuMs - resBefore.childCpuMs)),
        },
        wireBytes: makeWireMetrics(cdpTx, cdpRx, wireBefore, wireAfter, Math.max(1, uniqueIds.size)),
        effects: audit,
      },
      details: {
        burstSize,
        maxConcurrent,
        admittedUnique: uniqueIds.size,
        capacityRefused: refusedMs.length,
        replayMatchedPrimary,
        replayDistinctIds,
        burstWallMs: r2(burstWallMs),
        errors: errorMsgs,
      },
    };
  } finally {
    await Promise.all(admitted.map((s) => s.close().catch(() => {})));
  }
}

export async function runLongLivedSessionWorkload(ctx: WorkloadRunContext): Promise<ScenarioResult> {
  // 70s in standard scale specifically tests past the 60s default control-token TTL window.
  const holdSeconds = ctx.scale === "fast" ? 20 : 70;
  const intervalMs = 5_000;
  const tStart = performance.now();
  if (ctx.adapter.reconfigure) {
    await ctx.adapter.reconfigure({ warmPoolSize: 0, maxConcurrent: 8 });
  }

  let session: SessionHandle | undefined;
  let cdp: SuiteCdpClient | undefined;
  const probeMs: number[] = [];
  const rssSeries: Array<{ elapsedSec: number; totalRssMiB: number; driverHeapMiB: number }> = [];
  const expectedKeys: string[] = [];
  let failureAtSec: number | undefined;
  let failureReason: string | undefined;
  let refreshedWorked = false;

  const procsBefore = await ctx.adapter.listProcesses();
  const resBefore = sampleResources(procsBefore, true);
  const wireBefore = wireSnapshot(ctx.adapter);

  try {
    const opened = await openAndConnect(ctx.adapter, ctx.fixture.origin, {
      idempotencyKey: `${ctx.runId}-long-lived`,
      ttlMs: 300_000,
    });
    session = opened.session;
    cdp = opened.cdp;
    await cdp.navigateAndWait(`${ctx.fixture.origin}/idle?sid=long-lived`);
    // Let initial browser renderer/helper startup settle before measuring RSS drift.
    await Bun.sleep(1_000);

    const tHoldStart = performance.now();
    let seq = 0;
    while (performance.now() - tHoldStart < holdSeconds * 1000) {
      seq += 1;
      const elapsedSec = r2((performance.now() - tHoldStart) / 1000);
      const key = `ping:long-lived:${seq}`;
      const tOp = performance.now();
      try {
        const ok = await cdp.evaluate<boolean>(
          `fetch(${JSON.stringify(`${ctx.fixture.origin}/api/ping?sid=long-lived&seq=${seq}`)}).then(r => r.ok)`,
          true,
          8_000,
        );
        if (!ok) throw new Error(`ping ${seq} returned non-ok`);
        expectedKeys.push(key);
        probeMs.push(performance.now() - tOp);
      } catch (err) {
        failureAtSec = elapsedSec;
        failureReason = errMsg(err);
        // Probe whether refreshing CDP endpoint recovers or whether the owner/control token itself expired.
        if (session.refreshCdp) {
          try {
            const fresh = await session.refreshCdp();
            const cdp2 = await SuiteCdpClient.connect(fresh.cdpUrl, fresh.cdpHeaders, 5_000);
            await cdp2.attachPrimaryPage();
            const v = await cdp2.evaluate<number>("2 + 2");
            cdp2.close();
            if (v === 4) refreshedWorked = true;
          } catch {
            refreshedWorked = false;
          }
        }
        break;
      }

      const snap = sampleResources(await ctx.adapter.listProcesses(), false);
      rssSeries.push({
        elapsedSec,
        totalRssMiB: r2(snap.totalRssBytes / MIB),
        driverHeapMiB: r2(snap.driverHeapUsedBytes / MIB),
      });

      const remaining = holdSeconds * 1000 - (performance.now() - tHoldStart);
      if (remaining > 0) {
        await Bun.sleep(Math.min(intervalMs, remaining));
      }
    }

    const cdpStats = cdp.getStats();
    const procsAfter = await ctx.adapter.listProcesses();
    const resAfter = sampleResources(procsAfter, true);
    const wireAfter = wireSnapshot(ctx.adapter);
    const audit = ctx.fixture.ledger.audit(expectedKeys);
    const lat = summarizeLatencies(probeMs);

    const firstRss = rssSeries[0]?.totalRssMiB ?? 0;
    const lastRss = rssSeries[rssSeries.length - 1]?.totalRssMiB ?? firstRss;
    const rssSlopeMiBPerMin =
      rssSeries.length >= 2
        ? r2(
            (lastRss - firstRss) /
              Math.max(
                0.01,
                ((rssSeries[rssSeries.length - 1]?.elapsedSec ?? 1) - (rssSeries[0]?.elapsedSec ?? 0)) / 60,
              ),
          )
        : 0;

    const survived = failureAtSec === undefined;
    return {
      id: "long_lived_session",
      category: "workload",
      title: `Long-lived session (${holdSeconds}s hold, 5m requested TTL)`,
      status: survived && audit.lost === 0 && audit.duplicated === 0 ? "pass" : "fail",
      durationMs: r2(performance.now() - tStart),
      n: probeMs.length,
      summary: survived
        ? `survived ${holdSeconds}s (${probeMs.length} probes, p50=${lat.p50Ms}ms, rssSlope=${rssSlopeMiBPerMin} MiB/min)`
        : `died at ${failureAtSec}s (requested 300s TTL): ${failureReason}; refreshCdpWorked=${refreshedWorked}`,
      ...(!survived ? { reason: `Session died at ${failureAtSec}s: ${failureReason}` } : {}),
      metrics: {
        latency: lat,
        peakRssMiB: r2(Math.max(...rssSeries.map((r) => r.totalRssMiB), resAfter.totalRssBytes / MIB)),
        rssDeltaMiB: r2(lastRss - firstRss),
        cpuMs: {
          driverUserMs: r2(resAfter.cpuUserMs - resBefore.cpuUserMs),
          driverSysMs: r2(resAfter.cpuSysMs - resBefore.cpuSysMs),
          childCpuMs: r2(Math.max(0, resAfter.childCpuMs - resBefore.childCpuMs)),
        },
        wireBytes: makeWireMetrics(
          cdpStats.txBytes,
          cdpStats.rxBytes,
          wireBefore,
          wireAfter,
          Math.max(1, probeMs.length),
        ),
        effects: audit,
      },
      details: {
        holdSeconds,
        survived,
        failureAtSec,
        failureReason,
        refreshedWorked,
        rssSlopeMiBPerMin,
        rssSeries,
      },
    };
  } finally {
    await safeCloseSession(session, cdp);
  }
}

export async function runFileUpDownWorkload(ctx: WorkloadRunContext): Promise<ScenarioResult> {
  const n = ctx.scale === "fast" ? 2 : 5;
  const tStart = performance.now();

  const uploadBytes = new Uint8Array(128 * 1024);
  for (let i = 0; i < uploadBytes.byteLength; i++) uploadBytes[i] = (i * 29 + 7) & 0xff;
  const uploadSha256 = createHash("sha256").update(uploadBytes).digest("hex");

  const procsBefore = await ctx.adapter.listProcesses();
  const resBefore = sampleResources(procsBefore, true);
  const wireBefore = wireSnapshot(ctx.adapter);

  const uploadLatMs: number[] = [];
  const downloadLatMs: number[] = [];
  const totalLatMs: number[] = [];
  const expectedKeys: string[] = [];
  const errors: string[] = [];
  let cdpTx = 0;
  let cdpRx = 0;
  let supported = true;

  for (let i = 0; i < n; i++) {
    let session: SessionHandle | undefined;
    let cdp: SuiteCdpClient | undefined;
    try {
      const opened = await openAndConnect(ctx.adapter, ctx.fixture.origin, {
        idempotencyKey: `${ctx.runId}-files-${i}`,
      });
      session = opened.session;
      cdp = opened.cdp;

      if (!session.uploadFile || !session.listDownloads || !session.fetchDownload) {
        supported = false;
        break;
      }

      const sid = `${ctx.runId}-files-${i}`;
      const tIter = performance.now();
      await cdp.navigateAndWait(`${ctx.fixture.origin}/files?sid=${encodeURIComponent(sid)}`);

      // 1. Upload via session API -> attach via DOM.setFileInputFiles -> submit to fixture server.
      const tUp = performance.now();
      const receipt = await session.uploadFile(`sample-${i}.bin`, uploadBytes);
      const doc = await cdp.send<{ root?: { nodeId?: number } }>("DOM.getDocument", { depth: 2 });
      if (!doc.root?.nodeId) throw new Error("DOM.getDocument returned no root nodeId");
      const found = await cdp.send<{ nodeId?: number }>("DOM.querySelector", {
        nodeId: doc.root.nodeId,
        selector: "#file-input",
      });
      if (!found.nodeId) throw new Error("Missing #file-input nodeId");
      await cdp.send("DOM.setFileInputFiles", { nodeId: found.nodeId, files: [receipt.path] });
      await cdp.evaluate(`document.getElementById("upload-btn").click()`);

      const uploadResText = await cdp.evaluate<string>(
        `new Promise((resolve, reject) => {
          const el = document.getElementById("upload-result");
          const deadline = Date.now() + 10000;
          const poll = () => {
            if (el && el.textContent && el.textContent !== "pending") { resolve(el.textContent); return; }
            if (Date.now() > deadline) { reject(new Error("upload result timeout")); return; }
            setTimeout(poll, 20);
          };
          poll();
        })`,
        true,
      );
      const parsedUp = JSON.parse(uploadResText) as { ok?: boolean; sha256?: string; bytes?: number };
      if (!parsedUp.ok || parsedUp.sha256 !== uploadSha256 || parsedUp.bytes !== uploadBytes.byteLength) {
        throw new Error(`upload verification failed: ${uploadResText}`);
      }
      expectedKeys.push(`upload:${sid}:${uploadSha256}`);
      uploadLatMs.push(performance.now() - tUp);

      // 2. Download via CDP Browser.setDownloadBehavior -> click link -> list + fetch via session API.
      const tDown = performance.now();
      await cdp.send(
        "Browser.setDownloadBehavior",
        { behavior: "allowAndName", downloadPath: "/tmp/ignored", eventsEnabled: true },
        10_000,
        true,
      );
      await cdp.evaluate(`document.getElementById("download-link").click()`);

      let matchedFile: string | undefined;
      for (let attempt = 0; attempt < 80; attempt++) {
        const list = await session.listDownloads();
        const hit = list.find((d) => d.bytes === ctx.fixture.downloadPayload.byteLength);
        if (hit) {
          matchedFile = hit.filename;
          break;
        }
        await Bun.sleep(100);
      }
      if (!matchedFile) throw new Error("download never completed in session download list");
      const downloaded = await session.fetchDownload(matchedFile);
      const gotSha = createHash("sha256").update(downloaded).digest("hex");
      if (gotSha !== ctx.fixture.downloadSha256) {
        throw new Error(`download sha256 mismatch: ${gotSha} !== ${ctx.fixture.downloadSha256}`);
      }
      downloadLatMs.push(performance.now() - tDown);
      totalLatMs.push(performance.now() - tIter);
    } catch (err) {
      errors.push(`iter ${i}: ${errMsg(err)}`);
    } finally {
      if (cdp) {
        const st = cdp.getStats();
        cdpTx += st.txBytes;
        cdpRx += st.rxBytes;
      }
      await safeCloseSession(session, cdp);
    }
  }

  if (!supported) {
    return {
      id: "file_up_down",
      category: "workload",
      title: "File upload and download",
      status: "not_runnable",
      durationMs: r2(performance.now() - tStart),
      n: 0,
      summary: "Adapter does not expose uploadFile/listDownloads/fetchDownload",
      reason: "Adapter session API omits file transfer methods",
      metrics: {},
    };
  }

  const procsAfter = await ctx.adapter.listProcesses();
  const resAfter = sampleResources(procsAfter, true);
  const wireAfter = wireSnapshot(ctx.adapter);
  const audit = ctx.fixture.ledger.audit(expectedKeys);
  const upLat = summarizeLatencies(uploadLatMs);
  const downLat = summarizeLatencies(downloadLatMs);
  const totalBytesMoved =
    totalLatMs.length * (uploadBytes.byteLength + ctx.fixture.downloadPayload.byteLength);
  const durationMs = r2(performance.now() - tStart);

  return {
    id: "file_up_down",
    category: "workload",
    title: "File upload (128 KiB) and download (256 KiB)",
    status:
      errors.length === 0 && totalLatMs.length === n && audit.lost === 0 && audit.duplicated === 0
        ? "pass"
        : "fail",
    durationMs,
    n: totalLatMs.length,
    summary: `upload p50=${upLat.p50Ms}ms, download p50=${downLat.p50Ms}ms, sha256 verified ${totalLatMs.length}/${n}`,
    ...(errors.length > 0 ? { reason: errors.slice(0, 3).join("; ") } : {}),
    metrics: {
      latency: summarizeLatencies(totalLatMs),
      subLatencies: { upload: upLat, download: downLat },
      throughput: { value: r2(totalBytesMoved / MIB / Math.max(0.001, durationMs / 1000)), unit: "MiB/s" },
      peakRssMiB: r2(resAfter.totalRssBytes / MIB),
      cpuMs: {
        driverUserMs: r2(resAfter.cpuUserMs - resBefore.cpuUserMs),
        driverSysMs: r2(resAfter.cpuSysMs - resBefore.cpuSysMs),
        childCpuMs: r2(Math.max(0, resAfter.childCpuMs - resBefore.childCpuMs)),
      },
      wireBytes: makeWireMetrics(cdpTx, cdpRx, wireBefore, wireAfter, Math.max(1, totalLatMs.length)),
      effects: audit,
    },
    details: {
      uploadBytes: uploadBytes.byteLength,
      downloadBytes: ctx.fixture.downloadPayload.byteLength,
      errors,
    },
  };
}

export async function runProfileSaveRestoreWorkload(ctx: WorkloadRunContext): Promise<ScenarioResult> {
  const n = ctx.scale === "fast" ? 2 : 5;
  const tStart = performance.now();

  const procsBefore = await ctx.adapter.listProcesses();
  const resBefore = sampleResources(procsBefore, true);
  const wireBefore = wireSnapshot(ctx.adapter);

  const saveMs: number[] = [];
  const restoreMs: number[] = [];
  const totalMs: number[] = [];
  const errors: string[] = [];
  let cdpTx = 0;
  let cdpRx = 0;
  let supported = true;
  let expectedRestores = 0;
  let observedRestores = 0;

  for (let i = 0; i < n; i++) {
    const profileId = `prof-${ctx.runId.slice(0, 8)}-${i}`;
    const token = `tok_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    let s1: SessionHandle | undefined;
    let c1: SuiteCdpClient | undefined;
    let s2: SessionHandle | undefined;
    let c2: SuiteCdpClient | undefined;
    try {
      const tIter = performance.now();
      const first = await openAndConnect(ctx.adapter, ctx.fixture.origin, {
        idempotencyKey: `${ctx.runId}-prof-a-${i}`,
      });
      s1 = first.session;
      c1 = first.cdp;
      if (!s1.saveProfile) {
        supported = false;
        break;
      }

      await c1.navigateAndWait(`${ctx.fixture.origin}/profile/set?token=${token}`);
      const tSave = performance.now();
      await s1.saveProfile(profileId, [ctx.fixture.origin]);
      saveMs.push(performance.now() - tSave);

      const st1 = c1.getStats();
      cdpTx += st1.txBytes;
      cdpRx += st1.rxBytes;
      await safeCloseSession(s1, c1);
      s1 = undefined;
      c1 = undefined;

      expectedRestores += 1;
      const tRest = performance.now();
      const second = await openAndConnect(ctx.adapter, ctx.fixture.origin, {
        idempotencyKey: `${ctx.runId}-prof-b-${i}`,
        profileId,
        profileAllowedOrigins: [ctx.fixture.origin],
      });
      s2 = second.session;
      c2 = second.cdp;
      await c2.navigateAndWait(`${ctx.fixture.origin}/profile/check`);
      const state = await c2.evaluate<string>(`document.getElementById("profile-state")?.textContent || ""`);
      restoreMs.push(performance.now() - tRest);
      totalMs.push(performance.now() - tIter);

      const expectedState = `bj_prof=${token}|${token}`;
      if (state !== expectedState) {
        errors.push(`iter ${i}: expected "${expectedState}", got "${state}"`);
      } else {
        observedRestores += 1;
      }
    } catch (err) {
      errors.push(`iter ${i}: ${errMsg(err)}`);
    } finally {
      if (c1) {
        const st = c1.getStats();
        cdpTx += st.txBytes;
        cdpRx += st.rxBytes;
      }
      if (c2) {
        const st = c2.getStats();
        cdpTx += st.txBytes;
        cdpRx += st.rxBytes;
      }
      await safeCloseSession(s1, c1);
      await safeCloseSession(s2, c2);
    }
  }

  if (!supported) {
    return {
      id: "profile_save_restore",
      category: "workload",
      title: "Profile save and restore",
      status: "not_runnable",
      durationMs: r2(performance.now() - tStart),
      n: 0,
      summary: "Adapter does not expose saveProfile",
      reason: "Adapter session API omits saveProfile",
      metrics: {},
    };
  }

  const procsAfter = await ctx.adapter.listProcesses();
  const resAfter = sampleResources(procsAfter, true);
  const wireAfter = wireSnapshot(ctx.adapter);
  const saveLat = summarizeLatencies(saveMs);
  const restLat = summarizeLatencies(restoreMs);

  return {
    id: "profile_save_restore",
    category: "workload",
    title: "Profile save and restore (cookie + localStorage)",
    status: errors.length === 0 && observedRestores === n ? "pass" : "fail",
    durationMs: r2(performance.now() - tStart),
    n: observedRestores,
    summary: `save p50=${saveLat.p50Ms}ms, restore+verify p50=${restLat.p50Ms}ms, verified=${observedRestores}/${n}`,
    ...(errors.length > 0 ? { reason: errors.slice(0, 3).join("; ") } : {}),
    metrics: {
      latency: summarizeLatencies(totalMs),
      subLatencies: { save: saveLat, restoreAndVerify: restLat },
      peakRssMiB: r2(resAfter.totalRssBytes / MIB),
      cpuMs: {
        driverUserMs: r2(resAfter.cpuUserMs - resBefore.cpuUserMs),
        driverSysMs: r2(resAfter.cpuSysMs - resBefore.cpuSysMs),
        childCpuMs: r2(Math.max(0, resAfter.childCpuMs - resBefore.childCpuMs)),
      },
      wireBytes: makeWireMetrics(cdpTx, cdpRx, wireBefore, wireAfter, Math.max(1, observedRestores)),
      effects: {
        expected: expectedRestores,
        observed: observedRestores,
        lost: Math.max(0, expectedRestores - observedRestores),
        duplicated: 0,
      },
    },
    details: { errors },
  };
}

export const ALL_WORKLOADS: readonly {
  readonly id: string;
  readonly run: (ctx: WorkloadRunContext) => Promise<ScenarioResult>;
}[] = [
  { id: "cold_start", run: (ctx) => runSessionStartWorkload(ctx, "cold_start") },
  { id: "warm_start", run: (ctx) => runSessionStartWorkload(ctx, "warm_start") },
  { id: "cdp_rtt", run: runCdpRttWorkload },
  { id: "scripted_flow_20", run: runScriptedFlow20Workload },
  { id: "extraction_heavy", run: runExtractionHeavyWorkload },
  { id: "idle_density", run: runIdleDensityWorkload },
  { id: "burst_admission", run: runBurstAdmissionWorkload },
  { id: "long_lived_session", run: runLongLivedSessionWorkload },
  { id: "file_up_down", run: runFileUpDownWorkload },
  { id: "profile_save_restore", run: runProfileSaveRestoreWorkload },
];
