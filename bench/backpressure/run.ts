#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// Slice 07 (I07) black-box verification harness against a compiled `belljar` binary (daemon + router).
// Usage: NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost bun bench/backpressure/run.ts <bin> <out-json>
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { RawSlowWsClient, SuiteCdpClient } from "../arch-suite/src/cdp-client.ts";

const MIB = 1024 * 1024;
const r2 = (n: number) => Math.round(n * 100) / 100;

interface FootprintSample {
  curMiB: number;
  peakMiB: number;
}

function sampleFootprint(pid: number): FootprintSample {
  const out = execFileSync("footprint", ["-p", String(pid), "-f", "bytes"], {
    encoding: "utf8",
    timeout: 5_000,
  });
  const cur = out.match(/phys_footprint:\s*(\d+)/)?.[1];
  const peak = out.match(/phys_footprint_peak:\s*(\d+)/)?.[1];
  return {
    curMiB: cur ? r2(Number(cur) / MIB) : -1,
    peakMiB: peak ? r2(Number(peak) / MIB) : -1,
  };
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return r2(sorted[idx] ?? 0);
}

async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitReady(url: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {}
    await Bun.sleep(50);
  }
  throw new Error(`Service not ready at ${url}`);
}

async function stopProc(proc: Bun.Subprocess | undefined): Promise<void> {
  if (!proc) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  const done = await Promise.race([proc.exited.then(() => true), Bun.sleep(4_000).then(() => false)]);
  if (!done) {
    try {
      proc.kill("SIGKILL");
    } catch {}
    await Promise.race([proc.exited, Bun.sleep(2_000)]);
  }
}

function parseWsMetrics(text: string): { active: number; total: number; closes1013: number } {
  const get = (re: RegExp) => {
    const m = text.match(re);
    return m?.[1] ? Number.parseInt(m[1], 10) : 0;
  };
  return {
    active: get(/belljar_(?:daemon|router)_ws_connections_active\s+(\d+)/),
    total: get(/belljar_(?:daemon|router)_ws_connections_total\s+(\d+)/),
    closes1013: get(/belljar_(?:daemon|router)_ws_closes_total\{code="1013"\}\s+(\d+)/),
  };
}

function startFixture() {
  let watchVersion = 1;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/idle") {
        return new Response("<!doctype html><html><body><h1>Idle</h1></body></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (url.pathname === "/animate") {
        return new Response(
          `<!doctype html><html><body style="margin:0;background:#111;color:#fff;overflow:hidden">
          <canvas id="c" width="1280" height="720"></canvas>
          <script>
            const ctx = document.getElementById('c').getContext('2d');
            let n = 0;
            setInterval(() => {
              n++;
              for (let y = 0; y < 720; y += 24) {
                for (let x = 0; x < 1280; x += 32) {
                  const h = ((x * 7 + y * 13 + n * 41) & 255);
                  ctx.fillStyle = 'rgb(' + h + ',' + ((h * 3) & 255) + ',' + ((255 - h) & 255) + ')';
                  ctx.fillRect(x, y, 32, 24);
                }
              }
              ctx.fillStyle = '#fff';
              ctx.font = 'bold 56px monospace';
              ctx.fillText('FRAME ' + n, 40, 120);
            }, 35);
          </script></body></html>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (url.pathname === "/watch") {
        const v = url.searchParams.get("v") ?? String(watchVersion);
        return new Response(
          `<!doctype html><html><body>
            <main>
              <h1>Watch Counter ${v}</h1>
              <button id="item-btn">item-marker-${v}</button>
              <p>other-1 other-2 other-3 other-4 other-5 other-6 other-7 other-8</p>
            </main>
          </body></html>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      return new Response("ok");
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    setWatchVersion(v: number) {
      watchVersion = v;
    },
    close: () => server.stop(true),
  };
}

interface LeaseCtx {
  origin: string;
  apiKey: string;
  leaseId: string;
  generation: number;
  sessionToken: string;
}

async function openLease(
  origin: string,
  apiKey: string,
  fixtureOrigin: string,
  idemKey: string,
): Promise<LeaseCtx> {
  const crRes = await fetch(`${origin}/v1/leases?waitMs=1000`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "idempotency-key": idemKey,
      "content-type": "application/json",
    },
    body: JSON.stringify({ egress: { allowLoopbackOrigins: [fixtureOrigin] }, ttlMs: 120_000 }),
  });
  const cr = (await crRes.json()) as {
    handle: string;
    status: { generation: number; owner?: { token: string }; ready?: unknown };
  };
  if (!crRes.ok) throw new Error(`create lease failed (${crRes.status}): ${JSON.stringify(cr)}`);
  const leaseId = cr.handle;
  let status = cr.status;
  for (let i = 0; i < 60 && !status.ready; i++) {
    await Bun.sleep(100);
    const stRes = await fetch(`${origin}/v1/leases/${encodeURIComponent(leaseId)}?waitMs=500&include=owner`, {
      headers: { authorization: `Bearer ${apiKey}` },
    });
    status = (await stRes.json()) as typeof status;
  }
  const ownerTok = status.owner?.token;
  if (!ownerTok) throw new Error(`missing owner bootstrap token for ${leaseId}`);
  const attRes = await fetch(`${origin}/v1/leases/${encodeURIComponent(leaseId)}/control`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ownerTok}`,
      "if-match": `"g${status.generation}"`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ op: "attach", capability: "full" }),
  });
  const att = (await attRes.json()) as { grant: { token: string } };
  if (!attRes.ok) throw new Error(`attach failed (${attRes.status}): ${JSON.stringify(att)}`);
  return { origin, apiKey, leaseId, generation: status.generation, sessionToken: att.grant.token };
}

async function closeLease(ctx: LeaseCtx): Promise<{ status: number; elapsedMs: number }> {
  const t0 = performance.now();
  const res = await fetch(`${ctx.origin}/v1/leases/${encodeURIComponent(ctx.leaseId)}?reason=client_ended`, {
    method: "DELETE",
    headers: {
      authorization: `Bearer ${ctx.apiKey}`,
      "if-match": `"g${ctx.generation}"`,
    },
  });
  await res.text();
  return { status: res.status, elapsedMs: r2(performance.now() - t0) };
}

async function issueCdp(ctx: LeaseCtx): Promise<{ wsUrl: string; token: string }> {
  const res = await fetch(`${ctx.origin}/v1/leases/${encodeURIComponent(ctx.leaseId)}/control`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ctx.sessionToken}`,
      "if-match": `"g${ctx.generation}"`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ op: "issue", scope: "cdp_owner", compatibility: "playwright" }),
  });
  const body = (await res.json()) as { grant: { token: string } };
  if (!res.ok) throw new Error(`issue cdp failed (${res.status}): ${JSON.stringify(body)}`);
  const wsOrigin = ctx.origin.replace(/^http/, "ws");
  return {
    wsUrl: `${wsOrigin}/v1/leases/${encodeURIComponent(ctx.leaseId)}/cdp/ws`,
    token: body.grant.token,
  };
}

async function callOp(
  ctx: LeaseCtx,
  op: string,
  args: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; rawBytes: number; value: unknown; elapsedMs: number }> {
  const t0 = performance.now();
  const res = await fetch(`${ctx.origin}/v1/leases/${encodeURIComponent(ctx.leaseId)}/ops`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ctx.sessionToken}`,
      "if-match": `"g${ctx.generation}"`,
      "content-type": "application/json",
      "x-belljar-catalog-version": "1.1",
      ...extraHeaders,
    },
    body: JSON.stringify({ op, args }),
  });
  const text = await res.text();
  const elapsedMs = r2(performance.now() - t0);
  if (!res.ok) throw new Error(`callOp(${op}) failed (${res.status}): ${text}`);
  const parsed = JSON.parse(text) as { value?: unknown };
  return { status: res.status, rawBytes: Buffer.byteLength(text, "utf8"), value: parsed.value, elapsedMs };
}

async function runWsBurstCheck(
  label: string,
  origin: string,
  apiKey: string,
  fixtureOrigin: string,
  serverPids: readonly { name: string; pid: number }[],
) {
  const slowLease = await openLease(
    origin,
    apiKey,
    fixtureOrigin,
    `${label}-slow-${randomBytes(4).toString("hex")}`,
  );
  const canaryLease = await openLease(
    origin,
    apiKey,
    fixtureOrigin,
    `${label}-canary-${randomBytes(4).toString("hex")}`,
  );
  const slowCdpCreds = await issueCdp(slowLease);
  const canaryCdpCreds = await issueCdp(canaryLease);
  const canaryCdp = await SuiteCdpClient.connect(canaryCdpCreds.wsUrl, {
    authorization: `Bearer ${canaryCdpCreds.token}`,
  });
  let slowRaw: RawSlowWsClient | undefined;
  try {
    await canaryCdp.attachPrimaryPage();
    await canaryCdp.navigateAndWait(`${fixtureOrigin}/idle`);
    // Warm up canary
    for (let i = 0; i < 10; i++) await canaryCdp.evaluate<number>("1 + 1");

    const idleMs: number[] = [];
    for (let i = 0; i < 100; i++) {
      const t0 = performance.now();
      await canaryCdp.evaluate<number>(`${i} + 1`);
      idleMs.push(performance.now() - t0);
      await Bun.sleep(10);
    }

    const metricsBefore = parseWsMetrics(await (await fetch(`${origin}/metrics`)).text());
    const fpBefore = Object.fromEntries(serverPids.map((s) => [s.name, sampleFootprint(s.pid)]));

    slowRaw = await RawSlowWsClient.connect(slowCdpCreds.wsUrl, {
      authorization: `Bearer ${slowCdpCreds.token}`,
    });
    // Wait briefly so routed upstream WS opens before pausing (forces real outbound backpressure, not preopen).
    await Bun.sleep(80);
    slowRaw.pauseReading();
    const tPressure = performance.now();
    for (let i = 1; i <= 160; i++) {
      if (
        !slowRaw.sendText(
          JSON.stringify({
            id: i,
            method: "Runtime.evaluate",
            params: { expression: `"B".repeat(256 * 1024)`, returnByValue: true },
          }),
        )
      ) {
        break;
      }
    }

    const duringMs: number[] = [];
    let canaryErrors = 0;
    let shedDetectedAtMs: number | null = null;
    // Poll /metrics asynchronously on a separate timer so idle vs during canary loops stay 100% matched.
    const shedPoller = (async () => {
      const deadline = performance.now() + 2_000;
      while (performance.now() < deadline && shedDetectedAtMs === null) {
        await Bun.sleep(25);
        const m = parseWsMetrics(await (await fetch(`${origin}/metrics`)).text());
        if (m.closes1013 > metricsBefore.closes1013) {
          shedDetectedAtMs = r2(performance.now() - tPressure);
          break;
        }
      }
    })();
    for (let i = 0; i < 100; i++) {
      const t0 = performance.now();
      try {
        const v = await canaryCdp.evaluate<number>(`${i} + 10`, false, 5_000);
        if (v !== i + 10) canaryErrors += 1;
        duringMs.push(performance.now() - t0);
      } catch {
        canaryErrors += 1;
      }
      await Bun.sleep(10);
    }
    await shedPoller;

    const metricsAfter = parseWsMetrics(await (await fetch(`${origin}/metrics`)).text());
    const fpAfter = Object.fromEntries(serverPids.map((s) => [s.name, sampleFootprint(s.pid)]));
    const serverShed = metricsAfter.closes1013 > metricsBefore.closes1013;

    // Confirm TCP EOF when stalled client resumes reading.
    slowRaw.resumeReading();
    await Bun.sleep(250);
    const clientObservedClose = slowRaw.isClosed;

    const idleP50 = percentile(idleMs, 50);
    const idleP99 = percentile(idleMs, 99);
    const duringP50 = percentile(duringMs, 50);
    const duringP99 = percentile(duringMs, 99);
    const p99Ratio = idleP99 > 0 ? r2(duringP99 / idleP99) : 0;

    const addedPeakMiB = Object.fromEntries(
      serverPids.map((s) => [s.name, r2((fpAfter[s.name]?.peakMiB ?? 0) - (fpBefore[s.name]?.peakMiB ?? 0))]),
    );
    const maxAddedPeakMiB = Math.max(...Object.values(addedPeakMiB));
    const pass =
      serverShed && clientObservedClose && maxAddedPeakMiB <= 32 && canaryErrors === 0 && p99Ratio <= 1.1;

    return {
      pass,
      serverShed,
      shedDetectedAtMs,
      clientObservedClose,
      closes1013Delta: metricsAfter.closes1013 - metricsBefore.closes1013,
      idleP50,
      idleP99,
      duringP50,
      duringP99,
      p99Ratio,
      canaryErrors,
      fpBefore,
      fpAfter,
      addedPeakMiB,
      maxAddedPeakMiB,
    };
  } finally {
    slowRaw?.destroy();
    canaryCdp.close();
    await closeLease(slowLease);
    await closeLease(canaryLease);
  }
}

async function runSubCapStallAgeCheck(label: string, origin: string, apiKey: string, fixtureOrigin: string) {
  const lease = await openLease(origin, apiKey, fixtureOrigin, `${label}-${randomBytes(4).toString("hex")}`);
  const cdpCreds = await issueCdp(lease);
  let slowRaw: RawSlowWsClient | undefined;
  try {
    const metricsBefore = parseWsMetrics(await (await fetch(`${origin}/metrics`)).text());
    slowRaw = await RawSlowWsClient.connect(cdpCreds.wsUrl, {
      authorization: `Bearer ${cdpCreds.token}`,
    });
    await Bun.sleep(80);
    slowRaw.pauseReading();
    const t0 = performance.now();
    // Send 10 x 256 KiB = 2.5 MiB: exceeds macOS loopback kernel buffer (~1.5 MiB) into userspace
    // backpressure while staying strictly below parent's 4 MiB router / 8 MiB daemon byte caps.
    for (let i = 1; i <= 10; i++) {
      slowRaw.sendText(
        JSON.stringify({
          id: i,
          method: "Runtime.evaluate",
          params: { expression: `"S".repeat(256 * 1024)`, returnByValue: true },
        }),
      );
    }

    let shedAtMs: number | null = null;
    for (let step = 0; step < 30; step++) {
      await Bun.sleep(100);
      const m = parseWsMetrics(await (await fetch(`${origin}/metrics`)).text());
      if (m.closes1013 > metricsBefore.closes1013 && m.active === 0) {
        shedAtMs = r2(performance.now() - t0);
        break;
      }
    }
    const metricsAfter = parseWsMetrics(await (await fetch(`${origin}/metrics`)).text());
    slowRaw.resumeReading();
    await Bun.sleep(200);
    const clientObservedClose = slowRaw.isClosed;
    const serverShed = metricsAfter.closes1013 > metricsBefore.closes1013 && metricsAfter.active === 0;
    const pass = serverShed && clientObservedClose && shedAtMs !== null && shedAtMs <= 2_500;
    return { pass, serverShed, shedAtMs, clientObservedClose, metricsAfter };
  } finally {
    slowRaw?.destroy();
    await closeLease(lease);
  }
}

async function runLiveViewAndStopCheck(
  label: string,
  targetOrigin: string,
  apiKey: string,
  fixtureOrigin: string,
  serverPids: readonly { name: string; pid: number }[],
) {
  const lease = await openLease(
    targetOrigin,
    apiKey,
    fixtureOrigin,
    `${label}-${randomBytes(4).toString("hex")}`,
  );
  await callOp(lease, "goto", { url: `${fixtureOrigin}/animate` }, { "x-belljar-state": "none" });
  const issueRes = await fetch(`${targetOrigin}/v1/leases/${encodeURIComponent(lease.leaseId)}/control`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${lease.sessionToken}`,
      "if-match": `"g${lease.generation}"`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ op: "issue", scope: "live_view", mode: "watch" }),
  });
  const issued = (await issueRes.json()) as { grant: { token: string } };
  const liveToken = issued.grant.token;
  const streamUrl = new URL(`${targetOrigin}/v1/leases/${encodeURIComponent(lease.leaseId)}/live/stream`);

  const fpBefore = Object.fromEntries(serverPids.map((s) => [s.name, sampleFootprint(s.pid)]));

  // Healthy SSE viewer
  const healthyAc = new AbortController();
  let healthyBytes = 0;
  let healthyFrames = 0;
  let healthyError: string | null = null;
  const healthyDone = (async () => {
    try {
      const res = await fetch(streamUrl.toString(), {
        headers: { authorization: `Bearer ${liveToken}` },
        signal: healthyAc.signal,
      });
      const reader = res.body?.getReader();
      const dec = new TextDecoder();
      if (!reader) return;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          healthyBytes += value.byteLength;
          const chunk = dec.decode(value, { stream: true });
          healthyFrames += (chunk.match(/event: frame/g) ?? []).length;
        }
      }
    } catch (err) {
      if (!healthyAc.signal.aborted) healthyError = String(err);
    }
  })();

  // Stalled raw TCP SSE viewer
  const stalledSock = createConnection({ host: streamUrl.hostname, port: Number(streamUrl.port) });
  let stalledClosed = false;
  stalledSock.on("close", () => {
    stalledClosed = true;
  });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("stalled SSE header timeout")), 5_000);
    let hdr = "";
    const onData = (c: Buffer) => {
      hdr += c.toString("latin1");
      if (hdr.includes("\r\n\r\n")) {
        clearTimeout(t);
        stalledSock.off("data", onData);
        stalledSock.pause();
        resolve();
      }
    };
    stalledSock.on("data", onData);
    stalledSock.once("connect", () => {
      stalledSock.write(
        `GET ${streamUrl.pathname} HTTP/1.1\r\nHost: ${streamUrl.host}\r\nAuthorization: Bearer ${liveToken}\r\n\r\n`,
      );
    });
  });

  // Wait up to 4s past 1.5s stall cutoff while textured ~70-100 KiB frames fill loopback + trigger shedding
  await Bun.sleep(4_000);

  // Test stop isolation while live stream is active
  const stopReply = await callOp(lease, "handoffStop", {}, { "x-belljar-state": "none" });
  const fpAfter = Object.fromEntries(serverPids.map((s) => [s.name, sampleFootprint(s.pid)]));

  // Resume stalledSock to observe server-side close (EOF)
  stalledSock.on("data", () => {});
  stalledSock.resume();
  await Bun.sleep(300);
  const stalledShed = stalledClosed;
  stalledSock.destroy();

  healthyAc.abort();
  await healthyDone;

  const delMain = await closeLease(lease);

  const addedPeakMiB = Object.fromEntries(
    serverPids.map((s) => [s.name, r2((fpAfter[s.name]?.peakMiB ?? 0) - (fpBefore[s.name]?.peakMiB ?? 0))]),
  );
  const maxAddedPeakMiB = Math.max(...Object.values(addedPeakMiB));
  const pass =
    stalledShed &&
    healthyFrames > 0 &&
    healthyError === null &&
    stopReply.status === 200 &&
    stopReply.elapsedMs < 500 &&
    delMain.status === 200 &&
    maxAddedPeakMiB <= 32;

  return {
    pass,
    stalledShed,
    healthyFrames,
    healthyBytes,
    healthyError,
    handoffStopStatus: stopReply.status,
    handoffStopMs: stopReply.elapsedMs,
    deleteMs: delMain.elapsedMs,
    addedPeakMiB,
    maxAddedPeakMiB,
  };
}

async function runWatchCursorResetCheck(
  label: string,
  origin: string,
  apiKey: string,
  fixtureOrigin: string,
) {
  const lease = await openLease(origin, apiKey, fixtureOrigin, `${label}-${randomBytes(4).toString("hex")}`);
  try {
    let cursor = 0;
    for (let v = 1; v <= 6; v++) {
      await callOp(lease, "goto", { url: `${fixtureOrigin}/watch?v=${v}` }, { "x-belljar-state": "none" });
      const w = await callOp(lease, "watch", {
        query: "item-marker",
        after: cursor,
        waitMs: 0,
        debounceMs: 0,
      });
      const val = w.value as { cursor: number; events: unknown[] };
      cursor = val.cursor;
    }
    // Evict "item-marker" stream from the 8-stream LRU.
    for (let i = 1; i <= 8; i++) {
      await callOp(lease, "watch", { query: `other-${i}`, after: 0, waitMs: 0, debounceMs: 0 });
    }
    // Navigate to v=7 and poll with old cursor 6.
    await callOp(lease, "goto", { url: `${fixtureOrigin}/watch?v=7` }, { "x-belljar-state": "none" });
    const resetRes = await callOp(lease, "watch", {
      query: "item-marker",
      after: cursor,
      waitMs: 0,
      debounceMs: 0,
    });
    const resetVal = resetRes.value as {
      cursor: number;
      events: Array<{ kind: string; seq: number; tree?: string }>;
      droppedBefore: number;
      reset?: boolean;
      resetReason?: string;
    };

    // Follow up with v=8 from the reset cursor to prove recovery.
    await callOp(lease, "goto", { url: `${fixtureOrigin}/watch?v=8` }, { "x-belljar-state": "none" });
    const nextRes = await callOp(lease, "watch", {
      query: "item-marker",
      after: resetVal.cursor,
      waitMs: 0,
      debounceMs: 0,
    });
    const nextVal = nextRes.value as {
      cursor: number;
      events: Array<{ kind: string; seq: number }>;
      reset?: boolean;
    };

    const pass =
      cursor === 6 &&
      resetVal.reset === true &&
      resetVal.resetReason === "stream_evicted" &&
      // Recreated streams continue numbering, so the reset cursor is past every pre-eviction cursor.
      resetVal.cursor > cursor &&
      resetVal.events.length === 1 &&
      resetVal.events[0]?.kind === "initial" &&
      Boolean(resetVal.events[0]?.tree?.includes("item-marker-7")) &&
      nextVal.reset === undefined &&
      nextVal.cursor === resetVal.cursor + 1 &&
      nextVal.events[0]?.kind === "diff";

    return {
      pass,
      oldCursor: cursor,
      resetReply: {
        cursor: resetVal.cursor,
        eventCount: resetVal.events.length,
        firstKind: resetVal.events[0]?.kind ?? null,
        hasNewMarker: Boolean(resetVal.events[0]?.tree?.includes("item-marker-7")),
        droppedBefore: resetVal.droppedBefore,
        reset: resetVal.reset ?? false,
        resetReason: resetVal.resetReason ?? null,
      },
      postResetReply: {
        cursor: nextVal.cursor,
        eventCount: nextVal.events.length,
        firstKind: nextVal.events[0]?.kind ?? null,
        reset: nextVal.reset ?? false,
      },
    };
  } finally {
    await closeLease(lease);
  }
}

async function runFixedResult500OpsCheck(origin: string, apiKey: string, fixtureOrigin: string) {
  const lease = await openLease(origin, apiKey, fixtureOrigin, `ops500-${randomBytes(4).toString("hex")}`);
  try {
    await callOp(lease, "goto", { url: `${fixtureOrigin}/watch?v=1` }, { "x-belljar-state": "none" });
    const first = await callOp(lease, "watch", { after: 0, waitMs: 0, debounceMs: 0 });
    const cursor = (first.value as { cursor: number }).cursor;
    const op1 = await callOp(lease, "watch", { after: cursor, waitMs: 0, debounceMs: 0 });
    for (let i = 0; i < 500; i++) {
      await callOp(lease, "watch", { after: cursor, waitMs: 0, debounceMs: 0 });
    }
    const op501 = await callOp(lease, "watch", { after: cursor, waitMs: 0, debounceMs: 0 });
    const growthPct = op1.rawBytes > 0 ? r2(((op501.rawBytes - op1.rawBytes) / op1.rawBytes) * 100) : 0;
    return {
      pass: growthPct <= 5,
      op1Bytes: op1.rawBytes,
      op501Bytes: op501.rawBytes,
      growthPct,
    };
  } finally {
    await closeLease(lease);
  }
}

async function main(): Promise<void> {
  const [binPath, outPath] = process.argv.slice(2);
  if (!binPath || !outPath) {
    console.error("Usage: bun bench/backpressure/run.ts <binary-path> <out-json>");
    process.exit(1);
  }

  const scratch = mkdtempSync(join(tmpdir(), "belljar-i07-"));
  const homeDir = join(scratch, "home");
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const fixture = startFixture();
  const apiKey = `belljar_sk_i07_${randomBytes(12).toString("hex")}`;
  const capKey = `belljar_cap_i07_${randomBytes(12).toString("hex")}`;
  const routeSecret = randomBytes(32).toString("hex");
  const daemonPort = await freePort();
  const routerPort = await freePort();

  const writeSecret = (name: string, val: string) => {
    const p = join(scratch, name);
    writeFileSync(p, val, { mode: 0o600 });
    chmodSync(p, 0o600);
    return p;
  };
  const daemonApiKeyFile = writeSecret("daemon-api.key", apiKey);
  const routerApiKeysFile = writeSecret("router-api.keys", `local-user:k1:${apiKey}`);
  const capKeyFile = writeSecret("cap.key", capKey);
  const routeSecretFile = writeSecret("route.key", routeSecret);

  const daemonEnv: Record<string, string> = {
    ...process.env,
    HOME: homeDir,
    TMPDIR: scratch,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  };
  let daemonProc: Bun.Subprocess | undefined;
  let routerProc: Bun.Subprocess | undefined;
  const loadStart = loadavg().map(r2);

  try {
    daemonProc = Bun.spawn(
      [
        binPath,
        "daemon",
        "--host",
        "127.0.0.1",
        "--port",
        String(daemonPort),
        "--node-id",
        "i07-node-a",
        "--api-key-file",
        daemonApiKeyFile,
        "--capacity-key-file",
        capKeyFile,
        "--allow-loopback-egress",
        "--warm-pool",
        "0",
        "--max-concurrent",
        "6",
        "--journal-db",
        join(scratch, "daemon-journal.sqlite"),
      ],
      { env: daemonEnv, stdout: "ignore", stderr: "inherit" },
    );
    const daemonOrigin = `http://127.0.0.1:${daemonPort}`;
    await waitReady(`${daemonOrigin}/readyz`);

    routerProc = Bun.spawn(
      [
        binPath,
        "router",
        "--host",
        "127.0.0.1",
        "--port",
        String(routerPort),
        "--nodes",
        `i07-node-a=${daemonOrigin}`,
        "--api-keys-file",
        routerApiKeysFile,
        "--capacity-key-file",
        capKeyFile,
        "--route-secret-file",
        routeSecretFile,
        "--intents-db",
        join(scratch, "router-intents.sqlite"),
      ],
      { env: daemonEnv, stdout: "ignore", stderr: "inherit" },
    );
    const routerOrigin = `http://127.0.0.1:${routerPort}`;
    await waitReady(`${routerOrigin}/readyz`);

    const daemonPid = daemonProc.pid;
    const routerPid = routerProc.pid;

    console.error("[I07] 1/8 direct_ws_burst_backpressure...");
    const directWsBurst = await runWsBurstCheck("direct-burst", daemonOrigin, apiKey, fixture.origin, [
      { name: "daemon", pid: daemonPid },
    ]);
    console.error("[I07] 2/8 routed_ws_burst_backpressure...");
    const routedWsBurst = await runWsBurstCheck("routed-burst", routerOrigin, apiKey, fixture.origin, [
      { name: "router", pid: routerPid },
      { name: "daemon", pid: daemonPid },
    ]);
    console.error("[I07] 3/8 direct_ws_subcap_stall_age...");
    const directSubCapAge = await runSubCapStallAgeCheck("direct-age", daemonOrigin, apiKey, fixture.origin);
    console.error("[I07] 4/8 routed_ws_subcap_stall_age...");
    const routedSubCapAge = await runSubCapStallAgeCheck("routed-age", routerOrigin, apiKey, fixture.origin);
    console.error("[I07] 5/8 direct_live_view_stall_and_stop...");
    const directLiveAndStop = await runLiveViewAndStopCheck(
      "direct-live",
      daemonOrigin,
      apiKey,
      fixture.origin,
      [{ name: "daemon", pid: daemonPid }],
    );
    console.error("[I07] 6/8 routed_live_view_stall_and_stop...");
    const routedLiveAndStop = await runLiveViewAndStopCheck(
      "routed-live",
      routerOrigin,
      apiKey,
      fixture.origin,
      [
        { name: "router", pid: routerPid },
        { name: "daemon", pid: daemonPid },
      ],
    );
    console.error("[I07] 7/8 watch_cursor_eviction_reset (direct + routed)...");
    const directWatchReset = await runWatchCursorResetCheck(
      "direct-watch",
      daemonOrigin,
      apiKey,
      fixture.origin,
    );
    const routedWatchReset = await runWatchCursorResetCheck(
      "routed-watch",
      routerOrigin,
      apiKey,
      fixture.origin,
    );
    console.error("[I07] 8/8 fixed_result_500_ops...");
    const ops500 = await runFixedResult500OpsCheck(daemonOrigin, apiKey, fixture.origin);

    const loadEnd = loadavg().map(r2);
    const report = {
      binPath,
      loadStart,
      loadEnd,
      checks: {
        directWsBurst,
        routedWsBurst,
        directSubCapAge,
        routedSubCapAge,
        directLiveAndStop,
        routedLiveAndStop,
        directWatchReset,
        routedWatchReset,
        ops500,
      },
      allPassed:
        directWsBurst.pass &&
        routedWsBurst.pass &&
        directSubCapAge.pass &&
        routedSubCapAge.pass &&
        directLiveAndStop.pass &&
        routedLiveAndStop.pass &&
        directWatchReset.pass &&
        routedWatchReset.pass &&
        ops500.pass,
    };
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await stopProc(routerProc);
    await stopProc(daemonProc);
    fixture.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}

await main();
