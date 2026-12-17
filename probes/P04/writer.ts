// SPDX-License-Identifier: Apache-2.0
/**
 * P04 Worker Process: runs as an isolated OS child process (host-1 / host-2).
 * Reads NDJSON WorkerCommand lines from stdin and writes WorkerReply lines to stdout.
 */
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import {
  buildProfilePayload,
  checkIdentityMatch,
  computeIdentityDigest,
  decodeAndVerifySegment,
  encodeEncryptedSegment,
  PROFILE_PAYLOAD_BYTES,
  type ProfileHead,
  profileKey,
  type WorkerCommand,
  type WorkerMode,
  type WorkerReply,
} from "./profile.ts";

interface WorkerState {
  hostId: string;
  writerId: string;
  mode: WorkerMode;
  storeOrigin: string;
  publisherOrigin?: string;
  masterKey: Buffer;
  allowedOrigins: string[];
  payloadBytes: number;
  baseRandomBuffer: Buffer;
}

let state: WorkerState | null = null;

function reply(r: WorkerReply): void {
  process.stdout.write(`${JSON.stringify(r)}\n`);
}

async function waitUntil(startAtMs?: number): Promise<void> {
  if (!startAtMs) return;
  const delay = startAtMs - Date.now();
  if (delay > 3) {
    await new Promise<void>((resolve) => setTimeout(resolve, delay - 2));
  }
  while (Date.now() < startAtMs) {
    // Tight sub-2ms spin so both OS processes hit the network barrier simultaneously.
  }
}

async function fetchJson(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<{ status: number; ok: boolean; data: Record<string, unknown> }> {
  const { timeoutMs = 15_000, ...rest } = init;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...rest, signal: controller.signal });
    const text = await res.text();
    let data: Record<string, unknown> = {};
    if (text) {
      try {
        data = JSON.parse(text) as Record<string, unknown>;
      } catch {
        data = { raw: text };
      }
    }
    return { status: res.status, ok: res.ok, data };
  } finally {
    clearTimeout(timer);
  }
}

async function getHeadAltA(s: WorkerState, key: string, timeoutMs?: number): Promise<ProfileHead | null> {
  const res = await fetchJson(`${s.storeOrigin}/heads/${encodeURIComponent(key)}`, {
    method: "GET",
    timeoutMs,
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET head failed (${res.status}): ${JSON.stringify(res.data)}`);
  return (res.data.head as ProfileHead | undefined) ?? null;
}

async function getHeadAltB(s: WorkerState, key: string, timeoutMs?: number): Promise<ProfileHead | null> {
  const res = await fetchJson(`${s.publisherOrigin}/profiles/${encodeURIComponent(key)}/head`, {
    method: "GET",
    timeoutMs,
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET publisher head failed (${res.status}): ${JSON.stringify(res.data)}`);
  return (res.data.head as ProfileHead | undefined) ?? null;
}

async function handleCommand(cmd: WorkerCommand): Promise<WorkerReply> {
  if (cmd.op === "shutdown") {
    reply({ id: cmd.id, ok: true });
    process.exit(0);
  }

  if (cmd.op === "init") {
    const payloadBytes = cmd.payloadBytes || PROFILE_PAYLOAD_BYTES;
    const reuseBuf =
      state && state.payloadBytes === payloadBytes ? state.baseRandomBuffer : randomBytes(payloadBytes);
    state = {
      hostId: cmd.hostId,
      writerId: cmd.writerId,
      mode: cmd.mode,
      storeOrigin: cmd.storeOrigin,
      ...(cmd.publisherOrigin ? { publisherOrigin: cmd.publisherOrigin } : {}),
      masterKey: Buffer.from(cmd.masterKeyHex, "hex"),
      allowedOrigins: [...cmd.allowedOrigins],
      payloadBytes,
      baseRandomBuffer: reuseBuf,
    };
    return { id: cmd.id, ok: true };
  }

  if (!state) {
    return { id: cmd.id, ok: false, code: "NOT_INITIALIZED", error: "worker not initialized" };
  }

  const s = state;
  const tStart = performance.now();

  try {
    if (cmd.op === "acquire") {
      const pKey = cmd.storageKeyOverride ?? profileKey(cmd.identity.principalId, cmd.profileId);
      const leaseMs = cmd.leaseMs ?? 30_000;

      if (s.mode === "alt-b") {
        await waitUntil(cmd.startAtMs);
        const res = await fetchJson(`${s.publisherOrigin}/profiles/${encodeURIComponent(pKey)}/acquire`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            writerId: s.writerId,
            identity: cmd.identity,
            forceFence: Boolean(cmd.forceFence),
            leaseMs,
          }),
          timeoutMs: cmd.timeoutMs,
        });
        return {
          id: cmd.id,
          ok: res.ok,
          status: res.status,
          code: typeof res.data.code === "string" ? res.data.code : undefined,
          error: typeof res.data.error === "string" ? res.data.error : undefined,
          head: res.data.head as ProfileHead | undefined,
          timingMs: { totalMs: performance.now() - tStart, acquireMs: performance.now() - tStart },
        };
      }

      // Alt A (conditional PUT) or Negative Control (blind overwrite)
      const current = await getHeadAltA(s, pKey, cmd.timeoutMs);
      const now = Date.now();
      if (current && s.mode === "alt-a") {
        const idErr = checkIdentityMatch(current.identity, cmd.identity);
        if (idErr) {
          return { id: cmd.id, ok: false, status: 422, code: "IDENTITY_MISMATCH", error: idErr };
        }
        const leaseActive =
          current.activeWriterId !== null &&
          current.activeLeaseExpiresAtMs !== null &&
          current.activeLeaseExpiresAtMs > now;
        if (leaseActive && !cmd.forceFence) {
          return { id: cmd.id, ok: false, status: 409, code: "CONFLICT", head: current };
        }
      }

      const next: ProfileHead = current
        ? {
            ...current,
            headRev: current.headRev + 1,
            writerGen: current.writerGen + 1,
            activeWriterId: s.writerId,
            activeLeaseExpiresAtMs: now + leaseMs,
            updatedAtMs: now,
          }
        : {
            schema: "belljar.profile.head.v1",
            principalId: cmd.identity.principalId,
            profileId: cmd.identity.profileId,
            headRev: 1,
            committedRev: 0,
            writerGen: 1,
            activeWriterId: s.writerId,
            activeLeaseExpiresAtMs: now + leaseMs,
            committedBlobKey: null,
            committedPayloadSha256: null,
            committedSegmentSha256: null,
            committedWriterId: null,
            committedWriterGen: 0,
            identity: cmd.identity,
            identityDigest: computeIdentityDigest(cmd.identity),
            updatedAtMs: now,
          };

      await waitUntil(cmd.startAtMs);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (s.mode === "alt-a") {
        if (current) headers["if-match"] = `"rev-${current.headRev}"`;
        else headers["if-none-match"] = "*";
      }
      const res = await fetchJson(`${s.storeOrigin}/heads/${encodeURIComponent(pKey)}`, {
        method: "PUT",
        headers,
        body: JSON.stringify(next),
        timeoutMs: cmd.timeoutMs,
      });
      return {
        id: cmd.id,
        ok: res.ok,
        status: res.status,
        code: typeof res.data.code === "string" ? res.data.code : undefined,
        head: res.data.head as ProfileHead | undefined,
        timingMs: { totalMs: performance.now() - tStart, acquireMs: performance.now() - tStart },
      };
    }

    if (cmd.op === "fence") {
      const pKey = profileKey(cmd.identity.principalId, cmd.profileId);
      const leaseMs = cmd.leaseMs ?? 30_000;

      if (s.mode === "alt-b") {
        const res = await fetchJson(`${s.publisherOrigin}/profiles/${encodeURIComponent(pKey)}/fence`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            requesterId: s.writerId,
            identity: cmd.identity,
            reason: cmd.reason,
            leaseMs,
          }),
          timeoutMs: cmd.timeoutMs,
        });
        return {
          id: cmd.id,
          ok: res.ok,
          status: res.status,
          code: typeof res.data.code === "string" ? res.data.code : undefined,
          head: res.data.head as ProfileHead | undefined,
        };
      }

      const current = await getHeadAltA(s, pKey, cmd.timeoutMs);
      if (!current) return { id: cmd.id, ok: false, status: 404, code: "NOT_FOUND" };
      if (s.mode === "alt-a") {
        const idErr = checkIdentityMatch(current.identity, cmd.identity);
        if (idErr) return { id: cmd.id, ok: false, status: 422, code: "IDENTITY_MISMATCH", error: idErr };
      }
      const now = Date.now();
      const next: ProfileHead = {
        ...current,
        headRev: current.headRev + 1,
        writerGen: current.writerGen + 1,
        activeWriterId: s.writerId,
        activeLeaseExpiresAtMs: now + leaseMs,
        updatedAtMs: now,
      };
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (s.mode === "alt-a") headers["if-match"] = `"rev-${current.headRev}"`;
      const res = await fetchJson(`${s.storeOrigin}/heads/${encodeURIComponent(pKey)}`, {
        method: "PUT",
        headers,
        body: JSON.stringify(next),
        timeoutMs: cmd.timeoutMs,
      });
      return {
        id: cmd.id,
        ok: res.ok,
        status: res.status,
        code: typeof res.data.code === "string" ? res.data.code : undefined,
        head: res.data.head as ProfileHead | undefined,
      };
    }

    if (cmd.op === "prepare_and_upload") {
      const tEncStart = performance.now();
      const meta = {
        cookies: [
          {
            name: "bj_sid",
            value: `sid_${s.writerId}_r${cmd.raceId}_g${cmd.writerGen}`,
            domain: "app.example.test",
            path: "/",
          },
        ],
        origins: [
          {
            origin: "https://app.example.test",
            localStorage: {
              writer: s.writerId,
              race: String(cmd.raceId),
              rev: String(cmd.targetRevision),
            },
          },
        ],
        extensionState: {
          version: cmd.identity.extensionVersion,
          storageHash: `ext_${s.writerId}_${cmd.raceId}`,
        },
        writerId: s.writerId,
        raceId: cmd.raceId,
        savedAtMs: Date.now(),
      };
      const payload = buildProfilePayload(s.baseRandomBuffer, meta, s.payloadBytes);
      const encoded = encodeEncryptedSegment(s.masterKey, {
        payload,
        identity: cmd.identity,
        baseRevision: cmd.baseRevision,
        targetRevision: cmd.targetRevision,
        previousDigest: cmd.previousDigest,
        writerId: s.writerId,
        writerGen: cmd.writerGen,
        allowedOrigins: s.allowedOrigins,
      });
      const encryptMs = performance.now() - tEncStart;

      const blobKey = `${profileKey(cmd.identity.principalId, cmd.profileId)}_r${cmd.targetRevision}_g${cmd.writerGen}_${s.writerId}_${randomBytes(4).toString("hex")}`;
      const tUpStart = performance.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), cmd.timeoutMs ?? 20_000);
      let upOk = false;
      let upStatus = 0;
      try {
        const res = await fetch(`${s.storeOrigin}/blobs/${encodeURIComponent(blobKey)}`, {
          method: "PUT",
          headers: { "content-type": "application/octet-stream" },
          body: new Uint8Array(encoded.segmentBytes),
          signal: controller.signal,
        });
        upOk = res.ok;
        upStatus = res.status;
        await res.text();
      } finally {
        clearTimeout(timer);
      }
      const uploadMs = performance.now() - tUpStart;

      return {
        id: cmd.id,
        ok: upOk,
        status: upStatus,
        blobKey,
        segmentSha256: encoded.segmentSha256,
        payloadSha256: encoded.payloadSha256,
        payloadBytes: payload.byteLength,
        timingMs: {
          totalMs: performance.now() - tStart,
          encryptMs,
          uploadMs,
        },
      };
    }

    if (cmd.op === "commit") {
      const pKey = profileKey(cmd.identity.principalId, cmd.profileId);

      if (s.mode === "alt-b") {
        await waitUntil(cmd.startAtMs);
        const tComStart = performance.now();
        const res = await fetchJson(`${s.publisherOrigin}/profiles/${encodeURIComponent(pKey)}/commit`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            writerId: s.writerId,
            writerGen: cmd.writerGen,
            expectedHeadRev: cmd.expectedHeadRev,
            blobKey: cmd.blobKey,
            segmentSha256: cmd.segmentSha256,
            payloadSha256: cmd.payloadSha256,
            identity: cmd.identity,
            optimistic: Boolean(cmd.optimistic),
          }),
          timeoutMs: cmd.timeoutMs,
        });
        return {
          id: cmd.id,
          ok: res.ok,
          status: res.status,
          code: typeof res.data.code === "string" ? res.data.code : undefined,
          error: typeof res.data.error === "string" ? res.data.error : undefined,
          head: res.data.head as ProfileHead | undefined,
          timingMs: { totalMs: performance.now() - tStart, commitMs: performance.now() - tComStart },
        };
      }

      // Alt A or Negative Control
      const next: ProfileHead = {
        schema: "belljar.profile.head.v1",
        principalId: cmd.identity.principalId,
        profileId: cmd.identity.profileId,
        headRev: cmd.expectedHeadRev + 1,
        committedRev: cmd.targetRevision,
        writerGen: cmd.writerGen,
        // Synchronous release in the same atomic CAS!
        activeWriterId: null,
        activeLeaseExpiresAtMs: null,
        committedBlobKey: cmd.blobKey,
        committedPayloadSha256: cmd.payloadSha256,
        committedSegmentSha256: cmd.segmentSha256,
        committedWriterId: s.writerId,
        committedWriterGen: cmd.writerGen,
        identity: cmd.identity,
        identityDigest: computeIdentityDigest(cmd.identity),
        updatedAtMs: Date.now(),
      };

      await waitUntil(cmd.startAtMs);
      const tComStart = performance.now();
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (s.mode === "alt-a") {
        if (cmd.expectedHeadRev === 0) headers["if-none-match"] = "*";
        else headers["if-match"] = `"rev-${cmd.expectedHeadRev}"`;
      }
      const res = await fetchJson(`${s.storeOrigin}/heads/${encodeURIComponent(pKey)}`, {
        method: "PUT",
        headers,
        body: JSON.stringify(next),
        timeoutMs: cmd.timeoutMs,
      });
      return {
        id: cmd.id,
        ok: res.ok,
        status: res.status,
        code: typeof res.data.code === "string" ? res.data.code : undefined,
        head: res.data.head as ProfileHead | undefined,
        timingMs: { totalMs: performance.now() - tStart, commitMs: performance.now() - tComStart },
      };
    }

    if (cmd.op === "release") {
      const pKey = profileKey(cmd.identity.principalId, cmd.profileId);

      if (s.mode === "alt-b") {
        const res = await fetchJson(`${s.publisherOrigin}/profiles/${encodeURIComponent(pKey)}/release`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            writerId: s.writerId,
            writerGen: cmd.writerGen,
          }),
          timeoutMs: cmd.timeoutMs,
        });
        return {
          id: cmd.id,
          ok: res.ok,
          status: res.status,
          code: typeof res.data.code === "string" ? res.data.code : undefined,
          head: res.data.head as ProfileHead | undefined,
        };
      }

      // Alt A / Negative Control: delayed release sends conditional PUT with stale expectedHeadRev.
      const next: ProfileHead = {
        schema: "belljar.profile.head.v1",
        principalId: cmd.identity.principalId,
        profileId: cmd.identity.profileId,
        headRev: cmd.expectedHeadRev + 1,
        committedRev: 0,
        writerGen: cmd.writerGen,
        activeWriterId: null,
        activeLeaseExpiresAtMs: null,
        committedBlobKey: null,
        committedPayloadSha256: null,
        committedSegmentSha256: null,
        committedWriterId: null,
        committedWriterGen: 0,
        identity: cmd.identity,
        identityDigest: computeIdentityDigest(cmd.identity),
        updatedAtMs: Date.now(),
      };
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (s.mode === "alt-a") headers["if-match"] = `"rev-${cmd.expectedHeadRev}"`;
      const res = await fetchJson(`${s.storeOrigin}/heads/${encodeURIComponent(pKey)}`, {
        method: "PUT",
        headers,
        body: JSON.stringify(next),
        timeoutMs: cmd.timeoutMs,
      });
      return {
        id: cmd.id,
        ok: res.ok,
        status: res.status,
        code: typeof res.data.code === "string" ? res.data.code : undefined,
        head: res.data.head as ProfileHead | undefined,
      };
    }

    if (cmd.op === "uncontended_save") {
      const pKey = profileKey(cmd.identity.principalId, cmd.profileId);
      const current =
        s.mode === "alt-b"
          ? await getHeadAltB(s, pKey, cmd.timeoutMs)
          : await getHeadAltA(s, pKey, cmd.timeoutMs);

      if (current && s.mode === "alt-a") {
        const idErr = checkIdentityMatch(current.identity, cmd.identity);
        if (idErr) return { id: cmd.id, ok: false, status: 422, code: "IDENTITY_MISMATCH", error: idErr };
      }

      const baseRevision = current?.committedRev ?? 0;
      const targetRevision = baseRevision + 1;
      const expectedHeadRev = current?.headRev ?? 0;
      const nextWriterGen = (current?.writerGen ?? 0) + 1;
      const previousDigest = current?.committedPayloadSha256 ?? "genesis";

      const tEncStart = performance.now();
      const meta = {
        cookies: [
          {
            name: "bj_sid",
            value: `sid_${s.writerId}_r${cmd.raceId}_g${nextWriterGen}`,
            domain: "app.example.test",
            path: "/",
          },
        ],
        origins: [
          {
            origin: "https://app.example.test",
            localStorage: {
              writer: s.writerId,
              race: String(cmd.raceId),
              rev: String(targetRevision),
            },
          },
        ],
        extensionState: {
          version: cmd.identity.extensionVersion,
          storageHash: `ext_${s.writerId}_${cmd.raceId}`,
        },
        writerId: s.writerId,
        raceId: cmd.raceId,
        savedAtMs: Date.now(),
      };
      const payload = buildProfilePayload(s.baseRandomBuffer, meta, s.payloadBytes);
      const encoded = encodeEncryptedSegment(s.masterKey, {
        payload,
        identity: cmd.identity,
        baseRevision,
        targetRevision,
        previousDigest,
        writerId: s.writerId,
        writerGen: nextWriterGen,
        allowedOrigins: s.allowedOrigins,
      });
      const encryptMs = performance.now() - tEncStart;

      const blobKey = `${pKey}_r${targetRevision}_g${nextWriterGen}_${s.writerId}_${randomBytes(4).toString("hex")}`;
      const tUpStart = performance.now();
      const upRes = await fetch(`${s.storeOrigin}/blobs/${encodeURIComponent(blobKey)}`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body: new Uint8Array(encoded.segmentBytes),
      });
      if (!upRes.ok) {
        return { id: cmd.id, ok: false, status: upRes.status, code: "UPLOAD_FAILED" };
      }
      await upRes.text();
      const uploadMs = performance.now() - tUpStart;

      const tComStart = performance.now();
      if (s.mode === "alt-b") {
        const res = await fetchJson(`${s.publisherOrigin}/profiles/${encodeURIComponent(pKey)}/commit`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            writerId: s.writerId,
            writerGen: nextWriterGen,
            expectedHeadRev,
            blobKey,
            segmentSha256: encoded.segmentSha256,
            payloadSha256: encoded.payloadSha256,
            identity: cmd.identity,
            optimistic: true,
          }),
          timeoutMs: cmd.timeoutMs,
        });
        const commitMs = performance.now() - tComStart;
        return {
          id: cmd.id,
          ok: res.ok,
          status: res.status,
          code: typeof res.data.code === "string" ? res.data.code : undefined,
          head: res.data.head as ProfileHead | undefined,
          blobKey,
          segmentSha256: encoded.segmentSha256,
          payloadSha256: encoded.payloadSha256,
          payloadBytes: payload.byteLength,
          timingMs: {
            totalMs: performance.now() - tStart,
            encryptMs,
            uploadMs,
            commitMs,
          },
        };
      }

      const next: ProfileHead = {
        schema: "belljar.profile.head.v1",
        principalId: cmd.identity.principalId,
        profileId: cmd.identity.profileId,
        headRev: expectedHeadRev + 1,
        committedRev: targetRevision,
        writerGen: nextWriterGen,
        activeWriterId: null,
        activeLeaseExpiresAtMs: null,
        committedBlobKey: blobKey,
        committedPayloadSha256: encoded.payloadSha256,
        committedSegmentSha256: encoded.segmentSha256,
        committedWriterId: s.writerId,
        committedWriterGen: nextWriterGen,
        identity: cmd.identity,
        identityDigest: computeIdentityDigest(cmd.identity),
        updatedAtMs: Date.now(),
      };
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (s.mode === "alt-a") {
        if (expectedHeadRev === 0) headers["if-none-match"] = "*";
        else headers["if-match"] = `"rev-${expectedHeadRev}"`;
      }
      const res = await fetchJson(`${s.storeOrigin}/heads/${encodeURIComponent(pKey)}`, {
        method: "PUT",
        headers,
        body: JSON.stringify(next),
        timeoutMs: cmd.timeoutMs,
      });
      const commitMs = performance.now() - tComStart;
      return {
        id: cmd.id,
        ok: res.ok,
        status: res.status,
        code: typeof res.data.code === "string" ? res.data.code : undefined,
        head: res.data.head as ProfileHead | undefined,
        blobKey,
        segmentSha256: encoded.segmentSha256,
        payloadSha256: encoded.payloadSha256,
        payloadBytes: payload.byteLength,
        timingMs: {
          totalMs: performance.now() - tStart,
          encryptMs,
          uploadMs,
          commitMs,
        },
      };
    }

    if (cmd.op === "restore") {
      const pKey = cmd.storageKeyOverride ?? profileKey(cmd.identity.principalId, cmd.profileId);
      const head =
        s.mode === "alt-b"
          ? await getHeadAltB(s, pKey, cmd.timeoutMs)
          : await getHeadAltA(s, pKey, cmd.timeoutMs);

      if (!head?.committedBlobKey || !head.committedSegmentSha256 || !head.committedPayloadSha256) {
        return { id: cmd.id, ok: false, status: 404, code: "NOT_FOUND", error: "no committed profile head" };
      }

      const headIdErr = checkIdentityMatch(cmd.identity, head.identity);
      if (headIdErr) {
        return { id: cmd.id, ok: false, status: 422, code: "IDENTITY_MISMATCH", error: headIdErr };
      }

      const blobRes = await fetch(`${s.storeOrigin}/blobs/${encodeURIComponent(head.committedBlobKey)}`);
      if (!blobRes.ok) {
        return { id: cmd.id, ok: false, status: blobRes.status, code: "BLOB_FETCH_FAILED" };
      }
      const segBuf = Buffer.from(await blobRes.arrayBuffer());
      const decoded = decodeAndVerifySegment(s.masterKey, segBuf, {
        identity: cmd.identity,
        expectedSegmentSha256: head.committedSegmentSha256,
        expectedPayloadSha256: head.committedPayloadSha256,
        expectedRevision: head.committedRev,
        expectedWriterGen: head.committedWriterGen,
        allowedOrigins: s.allowedOrigins,
      });

      const restoreMs = performance.now() - tStart;
      return {
        id: cmd.id,
        ok: true,
        status: 200,
        head,
        identity: decoded.header.identity,
        payloadSha256: decoded.payloadSha256,
        payloadBytes: decoded.payloadBytes,
        metadata: decoded.metadata,
        timingMs: { totalMs: restoreMs, restoreMs },
      };
    }

    const exhaustive: never = cmd;
    return { id: (exhaustive as { id: number }).id, ok: false, code: "UNKNOWN_OP" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      id: cmd.id,
      ok: false,
      code: isAbort ? "NETWORK_TIMEOUT" : "ERROR",
      error: msg,
      timingMs: { totalMs: performance.now() - tStart },
    };
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let cmd: WorkerCommand;
  try {
    cmd = JSON.parse(line) as WorkerCommand;
  } catch {
    return;
  }
  void handleCommand(cmd).then((res) => reply(res));
});

rl.on("close", () => {
  process.exit(0);
});
