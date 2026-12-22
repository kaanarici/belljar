#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { localArtifacts } from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { LocalLeaseProvider } from "@belljar/engine";

interface HostConfig {
  readonly nodeId: string;
  readonly bootId: string;
  readonly port: number;
  readonly warmPoolSize: number;
  readonly maxConcurrent: number;
  readonly allowOrigins: readonly string[];
  readonly apiKey: string;
  readonly capacityKey: string;
  readonly routerServiceToken: string;
  readonly journalDbPath: string;
  readonly profileDir: string;
  readonly profileMasterKeyHex: string;
}

const rawCfg = process.env.BELLJAR_SUITE_HOST_CONFIG;
if (!rawCfg) {
  console.error("Missing BELLJAR_SUITE_HOST_CONFIG");
  process.exitCode = 1;
} else {
  const cfg = JSON.parse(rawCfg) as HostConfig;
  const provider = new LocalLeaseProvider({
    warmPoolSize: cfg.warmPoolSize,
    maxConcurrent: cfg.maxConcurrent,
    handleSignals: false,
  });
  const allowed = { allowPublicInternet: false, allowLoopbackOrigins: [...cfg.allowOrigins] };
  const daemon = startDaemon({
    nodeId: cfg.nodeId,
    port: cfg.port,
    backend: {
      provider,
      status: (leaseId) => provider.getLeaseStatus(leaseId),
      capacity: () => provider.getCapacity(cfg.nodeId, cfg.bootId),
      admissionSnapshot: () => provider.getAdmissionSnapshot(),
      stopRefill: () => provider.stopRefill(),
      close: () => provider.close(),
    },
    apiKeys: [{ keyId: "suite-direct", key: cfg.apiKey, principalId: "suite-tenant", ...allowed }],
    routerServiceTokens: [{ token: cfg.routerServiceToken, ...allowed }],
    capacityReaderKeys: [cfg.capacityKey],
    journalDb: cfg.journalDbPath,
    artifacts: localArtifacts(cfg.profileDir),
    encryptionKey: Buffer.from(cfg.profileMasterKeyHex, "hex"),
  });

  const adminServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/admin/pids") {
        return Response.json({
          pid: process.pid,
          nodeId: cfg.nodeId,
          bootId: daemon.bootId,
          browserPids: provider.liveTrackedPids,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  let shuttingDown = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    adminServer.stop(true);
    try {
      await daemon.close();
    } finally {
      resolveDone();
    }
  };

  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());

  const parsedOrigin = new URL(daemon.origin);
  console.log(
    JSON.stringify({
      event: "host_ready",
      nodeId: cfg.nodeId,
      bootId: daemon.bootId,
      port: Number(parsedOrigin.port),
      origin: daemon.origin,
      adminPort: adminServer.port,
      pid: process.pid,
    }),
  );

  await done;
}
