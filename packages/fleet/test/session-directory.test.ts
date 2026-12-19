// SPDX-License-Identifier: Apache-2.0

import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { type CreateReply, formatGenerationEtag, type ListLeasesReplyV1 } from "@belljar/contracts";
import { createFleetRouterServer, type FleetRouterServer } from "../src/router.ts";

const root = mkdtempSync(resolve(tmpdir(), "bj-dir-"));
const a = crypto.randomUUID();
const b = crypto.randomUUID();
const capacityKey = crypto.randomUUID();
const service = crypto.randomUUID();
const keys = [a, b].map((key, i) => ({ key, principalId: `tenant-${i}`, keyId: `key-${i}` }));

// Run both real HTTP daemons in a separate process. Only the host backend is synthetic.
const childCode = `
const { startDaemon } = await import(process.argv[1]);
const { keys, capacityKey, service,root } = JSON.parse(process.argv[2]);
const nodes = ["east","west"].map(nodeId => {
  const bootId = "boot-"+nodeId;
  const provider = {
    acquire: async ({principalId, deadlineMs},requestId) => ({
      ok:true, leaseId:crypto.randomUUID(), principalId, deadlineMs,requestId, generation:1,
      acquiredAtMs:Date.now(),state:"allocated"
    }),
    ready: async lease => ({
      lease:{...lease,state:"ready",readyAtMs:Date.now()},receipt:{leaseId:lease.leaseId,generation:1},
      controlToken:{token:crypto.randomUUID()}
    }),
    openControl: async lease => ({...lease,role:"owner",capability:"full",bytesByResourceType:()=>({}),close:async()=>{}}),
    end: async (leaseId,generation,reason)=>({leaseId,generation,reason,outcome:"ok",
      revokedAtMs:Date.now(),reapedAtMs:Date.now(),idempotentReplay:false})
  };
  const capacity = () => ({nodeId,bootId,sampledAtMs:Date.now(),state:"accepting",
    engineDigest:"test",isolation:"process_single_use",renderModes:["headless-new"],
    warmSlots:0,activeSlots:0,maxActiveSlots:60,freeMemoryMiB:65536,freeCores:128,
    coldCost:{memoryMiB:256,cores:1},warmPromotionCost:{memoryMiB:64,cores:0.5}});
  const {origin} = startDaemon({nodeId,bootId,journalDbPath:root+"/"+nodeId,hostname:"127.0.0.1",port:0,
    customBackend:{provider,capacity,status:()=>undefined,stopRefill(){},async close(){}},
    apiKeys:keys,capacityReaderKeys:[capacityKey],routerServiceTokens:[{token:service}]});
  return {nodeId,origin,capacityKey};
});
console.log(JSON.stringify(nodes));`;

let child: Bun.Subprocess;
let server: FleetRouterServer;
let targets: string[];

beforeAll(async () => {
  const db = new Database(resolve(root, "east"), { create: true });
  db.exec(
    "CREATE TABLE lease_index (lease_id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,credential_id TEXT NOT NULL,boot_id TEXT NOT NULL,state TEXT NOT NULL,retirement_json TEXT,updated_at_ms INTEGER NOT NULL)",
  );
  db.exec("INSERT INTO lease_index VALUES ('old','tenant-0','key-0','previous','active',NULL,0)");
  db.close();
  const proc = Bun.spawn(
    [
      process.execPath,
      "-e",
      childCode,
      resolve(import.meta.dir, "../../daemon/src/index.ts"),
      JSON.stringify({ keys, capacityKey, service, root }),
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
  child = proc;
  const { value } = await proc.stdout.getReader().read();
  const nodes = JSON.parse(new TextDecoder().decode(value)) as {
    nodeId: string;
    origin: string;
    capacityKey: string;
  }[];
  server = createFleetRouterServer({
    nodes,
    authTokens: keys,
    nodeServiceToken: service,
    routeSecret: crypto.randomUUID(),
    intentsDbPath: ":memory:",
  });
  await server.router.pool.pollAllNow();
  targets = [server.origin, ...nodes.map((n) => n.origin)];
});
afterAll(async () => {
  try {
    await server?.close();
  } finally {
    child?.kill();
    await child?.exited;
    rmSync(root, { recursive: true, force: true });
  }
});

function request(
  origin: string,
  key: string,
  suffix = "",
  labels?: unknown,
  idempotencyKey: string = crypto.randomUUID(),
) {
  return fetch(`${origin}/v1/leases${suffix}`, {
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      "idempotency-key": idempotencyKey,
    },
    ...(labels !== undefined ? { method: "POST", body: JSON.stringify({ ttlMs: 120000, labels }) } : {}),
  });
}

test("reject bad labels and malformed queries at both ingress points", async () => {
  for (const target of targets) {
    expect((await request(target, "invalid")).status).toBe(401);
    for (const labels of [
      null,
      [],
      42,
      "abc",
      { "": "" },
      { Upper: "x" },
      { "-bad": "x" },
      { ["a".repeat(64)]: "" },
      { x: 42 },
      { x: "bad\n" },
      { x: "\u007f" },
      { x: "\u0080" },
      { x: "a".repeat(129) },
      Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`x${i}`, ""])),
    ]) {
      const res = await request(target, a, "", labels);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("invalid_labels:");
    }
    for (const q of ["", "broken", ":bad", "Bad:val", "x=%0A", `x:${"a".repeat(129)}`]) {
      const res = await request(target, a, `?label=${q}`);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("invalid_labels:");
    }
  }
});

async function list(origin: string, key: string, query = "") {
  const res = await request(origin, key, query);
  expect(res.status).toBe(200);
  const { leases } = (await res.json()) as ListLeasesReplyV1;
  return leases;
}

test("unlabeled creates and retries stay compatible, label changes conflict", async () => {
  const legacy = await fetch(`${server.origin}/v1/leases`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${a}`,
      "content-type": "application/json",
      "idempotency-key": crypto.randomUUID(),
    },
    body: JSON.stringify({ ttlMs: 120000 }),
  });
  expect(legacy.status).toBe(201);
  const first = (await legacy.json()) as CreateReply;
  expect(first.status.labels).toBeUndefined();
  expect(await list(server.origin, a)).toMatchObject([{ handle: first.handle, labels: {} }]);
  const idempotency = crypto.randomUUID();
  const labels = Object.fromEntries(
    Array.from({ length: 16 }, (_, i) => [String(i).padStart(63, "a"), i ? "" : "x".repeat(128)]),
  );
  const create = await request(server.origin, a, "", labels, idempotency);
  expect(create.status).toBe(201);
  const second = (await create.json()) as CreateReply;
  const retry = await request(server.origin, a, "", labels, idempotency);
  expect(retry.status).toBe(201);
  expect(((await retry.json()) as CreateReply).handle).toBe(second.handle);
  expect((await request(server.origin, a, "", { changed: "yes" }, idempotency)).status).toBe(409);
  expect(await list(server.origin, a, `?label=${"1".padStart(63, "a")}:`)).toMatchObject([
    { handle: second.handle, labels },
  ]);
  for (const { handle, status } of [first, second]) {
    const end = await fetch(`${server.origin}/v1/leases/${handle}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${a}`, "if-match": formatGenerationEtag(status.generation) },
    });
    expect(end.status).toBe(200);
  }
});

test("fresh remote clients attach by handle and raw id without widening a read grant", async () => {
  const code = `
 const {createBrowser}=await import(process.argv[1]);
 const options=JSON.parse(process.argv[2]);
 const labels={job:"sdk",sep:"a=b:c",empty:""};
 const session=await createBrowser(options).open({allow:[],labels,capability:"read"});
 const [row]=await createBrowser(options).listSessions({labels});
 const missing=await createBrowser(options).listSessions({label:"job:missing"});
 if(missing.length) throw new Error("ignored singular label filter");
 if(!row || row.leaseId!==session.lease.leaseId || row.handle===row.leaseId) throw new Error("wrong routed identity");
 for(const id of [row.handle,row.leaseId]) {
   const client=createBrowser(options);
   const attached=await client.provider.attachSession(id);
   if(attached.lease.leaseId!==row.leaseId || attached.control.capability!=="read") throw new Error("wrong attachment");
 }
 await session.close();
 `;
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      code,
      resolve(import.meta.dir, "../../sdk/src/index.ts"),
      JSON.stringify({ endpoint: server.origin, apiKey: a }),
    ],
    { stderr: "inherit" },
  );
  const timeout = setTimeout(() => child.kill("SIGKILL"), 8000);
  try {
    expect(await child.exited).toBe(0);
  } finally {
    clearTimeout(timeout);
  }
}, 10000);

test("forwarded API keys cannot expose a different principal when node mappings disagree", async () => {
  const origin = targets[1];
  if (!origin) throw new Error("missing east daemon");
  const created = await request(origin, a, "", { scope: "private" });
  expect(created.status).toBe(201);
  const { handle, status } = (await created.json()) as CreateReply;
  const router = createFleetRouterServer({
    nodes: [{ nodeId: "east", origin, capacityKey }],
    authTokens: [{ key: a, keyId: "key-0", principalId: "different-tenant" }],
    routeSecret: crypto.randomUUID(),
    intentsDbPath: ":memory:",
  });
  try {
    await router.router.pool.pollAllNow();
    expect(await list(origin, a, "?label=scope:private")).toHaveLength(1);
    // The node answers for another principal: the router refuses by name and exposes no rows.
    const refused = await request(router.origin, a, "?label=scope:private");
    const body = (await refused.json()) as {
      leases?: unknown;
      missingNodes?: string[];
      error?: { reason?: string };
    };
    expect([refused.status, body.error?.reason, body.missingNodes, body.leases]).toEqual([
      503,
      "directory_incomplete",
      ["east"],
      undefined,
    ]);
  } finally {
    await router.close();
    const end = await fetch(`${origin}/v1/leases/${handle}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${a}`, "if-match": formatGenerationEtag(status.generation) },
    });
    expect(end.status).toBe(200);
  }
});

test("100 mixed concurrent creates across two nodes use tenant-scoped AND filters and routable handles", async () => {
  const rows = await Promise.all(
    Array.from({ length: 100 }, async (_, i) => {
      const key = i % 4 < 2 ? a : b;
      const labels = {
        job: i % 3 ? "report" : "search",
        batch: String(i % 5),
        private: key === a ? "a" : "b",
        id: String(i),
      };
      const res = await request(server.origin, key, "", labels);
      expect(res.status).toBe(201);
      const { acquired, handle, status } = (await res.json()) as CreateReply;
      expect(status.labels).toEqual(labels);
      return {
        key,
        summary: {
          leaseId: acquired.leaseId,
          handle,
          labels,
          state: "active" as const,
          generation: status.generation,
          createdAtMs: acquired.acquiredAtMs,
          expiresAtMs: acquired.deadlineMs,
        },
      };
    }),
  );
  expect(new Set(rows.map((r) => server.router.owner(r.summary.handle)?.nodeId))).toEqual(
    new Set(["east", "west"]),
  );
  for (const node of ["east", "west"]) {
    const db = new Database(resolve(root, node), { readonly: true });
    try {
      const lookup = db.query<{ labels_json: string }, [string]>(
        "SELECT labels_json FROM lease_index WHERE lease_id=?",
      );
      if (node === "east") expect(lookup.get("old")?.labels_json).toBe("{}");
      for (const { summary } of rows) {
        if (server.router.owner(summary.handle)?.nodeId === node)
          expect(JSON.parse(lookup.get(summary.leaseId)?.labels_json ?? "null")).toEqual(summary.labels);
      }
    } finally {
      db.close();
    }
  }
  for (const key of [a, b]) {
    const own = rows
      .filter((r) => r.key === key)
      .map((r) => r.summary)
      .sort((x, y) => x.leaseId.localeCompare(y.leaseId));
    expect(own).toHaveLength(50);
    expect(await list(server.origin, key)).toEqual(own);
    expect(await list(server.origin, key, "?label=job:report")).toEqual(
      own.filter((r) => r.labels.job === "report"),
    );
    expect(await list(server.origin, key, "?label=job=report&label=batch:2")).toEqual(
      own.filter((r) => r.labels.job === "report" && r.labels.batch === "2"),
    );
    expect(await list(server.origin, key, "?label=job=report&label=job:search")).toEqual([]);
    for (const target of targets)
      expect(await list(target, key, `?label=private:${key === a ? "b" : "a"}`)).toEqual([]);
    const first = own[0];
    if (!first) throw new Error("empty directory");
    const path = `/${first.handle}?include=owner`;
    expect((await request(server.origin, key === a ? b : a, path)).status).toBe(404);
    const status = await request(server.origin, key, path);
    expect(status.status).toBe(200);
    expect(await status.json()).toHaveProperty("owner.token");
    const ended = await fetch(`${server.origin}/v1/leases/${first.handle}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${key}`, "if-match": formatGenerationEtag(first.generation) },
    });
    expect(ended.status).toBe(200);
    expect(await list(server.origin, key)).toEqual(own.slice(1));
  }
}, 15000);

test("R6 P2-3: unhealthy or breaker-open nodes are still listed, and an unreachable node fails closed by name", async () => {
  const { hashScopedToken } = await import("@belljar/contracts");
  const { listDirectory } = await import("../src/lease-directory.ts");
  const nodeIds = ["east", "west"];
  const origins = Object.fromEntries(nodeIds.map((n, i) => [n, new URL(`http://127.0.0.${i + 2}:9`)]));
  const lease = (id: string) => ({
    leaseId: id,
    state: "active",
    generation: 1,
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 60_000,
    labels: { job: "42" },
  });
  let westDown = false;
  let westPrincipal = "tenant-0";
  const fetchFn = (async (input: string | URL | Request) => {
    const node = new URL(String(input)).hostname === "127.0.0.2" ? "east" : "west";
    if (node === "west" && westDown) throw new TypeError("connect ECONNREFUSED");
    const nodeRequestId = crypto.randomUUID();
    const principal = node === "west" ? westPrincipal : "tenant-0";
    return new Response(JSON.stringify({ leases: [lease(`lease-${node}`)] }), {
      headers: {
        "content-type": "application/json",
        "x-belljar-boot-id": `boot-${node}`,
        "x-request-id": nodeRequestId,
        "x-belljar-directory-scope": hashScopedToken(JSON.stringify([nodeRequestId, principal])),
      },
    });
  }) as typeof fetch;
  // West is unhealthy with an open breaker, so the old graduated-read subset held only east.
  const router = {
    graduatedReadTargets: () => [{ nodeId: "east", origin: origins.east as URL }],
    directoryTargets: () => ({
      targets: nodeIds.map((nodeId) => ({ nodeId, origin: origins[nodeId] as URL })),
      missing: [],
    }),
    directoryHandle: (node: string, _boot: string, id: string) => `${node}:${id}`,
    buildDaemonAuthHeaders: () => ({}),
  };
  const auth = () => ({ principalId: "tenant-0", keyId: "key-0" }) as never;
  const list = () =>
    listDirectory(
      router,
      new Request("http://router/v1/leases?label=job%3D42", { headers: { authorization: "Bearer k" } }),
      new URL("http://router/v1/leases?label=job%3D42"),
      "req-1",
      auth,
      fetchFn,
    );
  const ok = await list();
  expect(ok.status).toBe(200);
  const { leases } = (await ok.json()) as ListLeasesReplyV1;
  expect(leases.map((l) => l.leaseId).sort()).toEqual(["lease-east", "lease-west"]);

  westDown = true;
  const down = await list();
  expect(down.status).toBe(503);
  const body = (await down.json()) as { missingNodes?: string[]; error?: { reason?: string } };
  expect(body.error?.reason).toBe("directory_incomplete");
  expect(body.missingNodes).toEqual(["west"]);

  // West maps the key to another principal: refused by name, not answered as a silent subset of east only.
  westDown = false;
  westPrincipal = "tenant-other";
  const mismatch = await list();
  expect(mismatch.status).toBe(503);
  const mismatchBody = (await mismatch.json()) as { missingNodes?: string[]; error?: { reason?: string } };
  expect([mismatchBody.error?.reason, mismatchBody.missingNodes]).toEqual(["directory_incomplete", ["west"]]);
  westPrincipal = "tenant-0";

  const unaddressable = await listDirectory(
    {
      ...router,
      directoryTargets: () => ({
        targets: [{ nodeId: "east", origin: origins.east as URL }],
        missing: ["west"],
      }),
    },
    new Request("http://router/v1/leases", { headers: { authorization: "Bearer k" } }),
    new URL("http://router/v1/leases"),
    "req-2",
    auth,
    fetchFn,
  );
  expect(unaddressable.status).toBe(503);
  expect(((await unaddressable.json()) as { missingNodes?: string[] }).missingNodes).toEqual(["west"]);
});
