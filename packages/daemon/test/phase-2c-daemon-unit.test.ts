// SPDX-License-Identifier: Apache-2.0
// Phase 2C daemon: engine slot CLI, capacity engine descriptor, engineLabel admission, and sticky profile
// fingerprints. A synthetic provider stands in for Chrome; lease custody, HTTP routes and the encrypted
// profile store run for real.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  type CapacityV1,
  type ControlAttachReply,
  type CreateReply,
  formatGenerationEtag,
  type LeaseStatus,
  type ProfileBundleData,
  type SessionSpec,
} from "@belljar/contracts";
import type { EngineSlotInfo } from "@belljar/contracts/stealth";
import { EncryptedProfileStore, generateProfileMasterKey } from "@belljar/runtime";
import { parseDaemonCliArgs, startDaemon } from "../src/index.ts";

const KEY = "belljar_sk_phase2c_tenant_0123456789abcd";
const CAP_KEY = "belljar_cap_phase2c_reader_0123456789abcd";
const DIGEST = `sha256:${"ef".repeat(32)}`;
const enc = encodeURIComponent;

describe("parseDaemonCliArgs engine slot flags", () => {
  test("parses --chrome-path, --chrome-digest, --engine-label, repeatable --chrome-arg, --engine-native-cross-os", () => {
    const parsed = parseDaemonCliArgs(
      [
        "--chrome-path",
        "/opt/patched/chrome",
        "--chrome-digest",
        DIGEST,
        "--engine-label",
        "patched-v1",
        "--chrome-arg=--enable-features=Foo",
        "--chrome-arg=--force-color-profile=srgb",
        "--engine-native-cross-os",
      ],
      {},
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config.engineSlot).toEqual({
      executablePath: "/opt/patched/chrome",
      expectedDigest: DIGEST,
      label: "patched-v1",
      extraArgs: ["--enable-features=Foo", "--force-color-profile=srgb"],
      capabilities: { nativeCrossOsPersona: true },
    });
  });

  test("reads env vars and omits the slot when nothing is configured", () => {
    const none = parseDaemonCliArgs([], {});
    expect(none.ok && none.config.engineSlot).toBeUndefined();
    const env = parseDaemonCliArgs([], {
      BELLJAR_CHROME_PATH: "/opt/c",
      BELLJAR_CHROME_DIGEST: DIGEST,
      BELLJAR_ENGINE_LABEL: "env-label",
      BELLJAR_ENGINE_NATIVE_CROSS_OS: "1",
    });
    expect(env.ok && env.config.engineSlot).toEqual({
      executablePath: "/opt/c",
      expectedDigest: DIGEST,
      label: "env-label",
      capabilities: { nativeCrossOsPersona: true },
    });
  });

  test("rejects bad labels, malformed digests and reserved --chrome-arg switches", () => {
    const bad = (argv: string[], env: Record<string, string> = {}) => {
      const parsed = parseDaemonCliArgs(argv, env);
      return parsed.ok ? "" : parsed.error;
    };
    expect(bad(["--engine-label", "bad label"])).toContain("--engine-label");
    expect(bad([], { BELLJAR_ENGINE_LABEL: "-x" })).toContain("--engine-label");
    expect(bad(["--chrome-digest", "sha256:abc"])).toContain("--chrome-digest");
    expect(bad(["--chrome-arg=--no-sandbox"])).toContain("--chrome-arg");
    expect(bad(["--chrome-arg=--load-extension=/tmp/x"])).toContain("--chrome-arg");
    expect(bad(["--backend", "firecracker", "--engine-label", "patched-v1"])).toContain("--backend local");
    expect(bad(["--backend", "firecracker", "--chrome-digest", DIGEST])).toContain("--backend local");
  });
});

const ENGINE: EngineSlotInfo = {
  kind: "custom_chromium",
  productName: "Chromium",
  version: "136.0.7103.0",
  major: 136,
  digest: DIGEST,
  label: "patched-v1",
};

function syntheticBackend(specs: SessionSpec[]) {
  const capacity = (): CapacityV1 => ({
    nodeId: "node-2c",
    bootId: "boot-2c",
    sampledAtMs: Date.now(),
    state: "accepting",
    engineDigest: DIGEST,
    isolation: "process_single_use",
    renderModes: ["headless-new"],
    warmSlots: 0,
    activeSlots: 0,
    maxActiveSlots: 8,
    freeMemoryMiB: 8192,
    freeCores: 8,
    coldCost: { memoryMiB: 1, cores: 0.01 },
    warmPromotionCost: { memoryMiB: 1, cores: 0.01 },
    engine: ENGINE,
  });
  return {
    capacity,
    status: () => undefined,
    stopRefill() {},
    async close() {},
    provider: {
      async acquire(spec: SessionSpec, requestId: string, deadlineMs: number) {
        specs.push(structuredClone(spec));
        const now = Date.now();
        const lease = { leaseId: randomUUID(), requestId, principalId: spec.principalId, acquiredAtMs: now };
        return { ok: true, ...lease, deadlineMs, generation: 1, state: "pending" };
      },
      async ready(pending: Record<string, unknown>) {
        return {
          lease: { ...pending, readyAtMs: Date.now() },
          receipt: { engineVersion: `Chrome/${ENGINE.version}` },
          controlToken: { token: randomUUID() },
        };
      },
      async openControl(lease: { leaseId: string; generation: number }) {
        return {
          leaseId: lease.leaseId,
          generation: lease.generation,
          role: "owner",
          capability: "full",
          bytesByResourceType: () => ({}),
          networkReceipts: () => [],
          async evaluateIsolated() {
            return {
              url: "https://app.example.test/",
              origin: "https://app.example.test",
              localStorage: { login: "x" },
              sessionStorage: {},
              documentCookie: "",
            };
          },
          async close() {},
        };
      },
      async end(leaseId: string, generation: number, reason: string) {
        const now = Date.now();
        return {
          leaseId,
          generation,
          reason,
          outcome: "ok",
          revokedAtMs: now,
          reapedAtMs: now,
          idempotentReplay: false,
        };
      },
    },
  };
}

const call = (origin: string, path: string, key: string, init: RequestInit = {}) =>
  fetch(`${origin}${path}`, { ...init, headers: { authorization: `Bearer ${key}`, ...init.headers } });

const createLease = (origin: string, body: Record<string, unknown>) =>
  call(origin, "/v1/leases?waitMs=2000", KEY, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": randomUUID() },
    body: JSON.stringify({ ttlMs: 60_000, ...body }),
  });

async function openLease(origin: string, body: Record<string, unknown>) {
  const res = await createLease(origin, body);
  expect(res.status).toBe(201);
  const created = (await res.json()) as CreateReply;
  let status: LeaseStatus = created.status;
  for (let i = 0; i < 15 && !(status.ready && status.owner); i++) {
    const poll = await call(origin, `/v1/leases/${enc(created.handle)}?waitMs=2000&include=owner`, KEY);
    status = (await poll.json()) as LeaseStatus;
  }
  if (!status.owner) throw new Error(`lease not ready: ${JSON.stringify(status)}`);
  const attach = await call(origin, `/v1/leases/${enc(created.handle)}/control`, status.owner.token, {
    method: "POST",
    headers: { "if-match": formatGenerationEtag(status.generation), "content-type": "application/json" },
    body: JSON.stringify({ op: "attach", capability: "full" }),
  });
  expect(attach.status).toBe(200);
  const grant = ((await attach.json()) as ControlAttachReply).grant.token;
  return { id: created.handle, grant };
}

async function saveProfile(
  origin: string,
  lease: { id: string; grant: string },
  profileId: string,
  extra: Record<string, unknown> = {},
) {
  const res = await call(origin, `/v1/leases/${enc(lease.id)}/profile/save`, lease.grant, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ profileId, allowedOrigins: ["https://app.example.test"], ...extra }),
  });
  return res;
}

describe("daemon engine slot + sticky profile fingerprints (no Chrome)", () => {
  const specs: SessionSpec[] = [];
  const saved: ProfileBundleData[] = [];
  const store = new EncryptedProfileStore({ masterKey: generateProfileMasterKey() });
  const realSave = store.saveAsync.bind(store);
  store.saveAsync = (params) => {
    saved.push(structuredClone(params.data));
    return realSave(params);
  };
  let daemon: ReturnType<typeof startDaemon>;

  beforeAll(() => {
    daemon = startDaemon({
      nodeId: "node-2c",
      hostname: "127.0.0.1",
      port: 0,
      customBackend: syntheticBackend(specs) as never,
      apiKeys: [{ keyId: "k", key: KEY, principalId: "tenant-2c", allowAnyLoopback: true }],
      capacityReaderKeys: [CAP_KEY],
      profileStore: store,
    });
  });
  afterAll(async () => {
    await daemon?.close();
  });

  test("GET /v1/capacity exposes the engine descriptor", async () => {
    const res = await call(daemon.origin, "/v1/capacity", CAP_KEY);
    expect(res.status).toBe(200);
    expect(((await res.json()) as CapacityV1).engine).toEqual(ENGINE);
  });

  test("POST /v1/leases with a mismatched engineLabel returns 400 engine_label_mismatch", async () => {
    const before = specs.length;
    const res = await createLease(daemon.origin, { engineLabel: "patched-v2" });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("engine_label_mismatch");
    expect(specs.length).toBe(before);
  });

  test("a saved sticky fingerprint restores renderProfile and humanize; explicit persona wins", async () => {
    const humanize = { speed: 1.5, seed: 7 };
    const first = await openLease(daemon.origin, {
      engineLabel: "patched-v1",
      persona: { preset: "windows-desktop", geo: "DE", seed: 42 },
      humanize,
    });
    const spec1 = specs.at(-1) as SessionSpec;
    expect(spec1.renderProfile.timeZone).toBe("Europe/Berlin");
    expect((await saveProfile(daemon.origin, first, "acct")).status).toBe(200);
    const fp1 = saved.at(-1)?.fingerprint;
    expect(fp1?.renderProfile).toEqual(spec1.renderProfile);
    expect(fp1?.humanize).toEqual(humanize);
    expect(fp1?.engineMajor).toBe(136);

    // includeFingerprint: false omits fingerprint; non-boolean returns 400
    expect(
      (await saveProfile(daemon.origin, first, "acct-no-fp", { includeFingerprint: false })).status,
    ).toBe(200);
    expect(saved.at(-1)?.fingerprint).toBeUndefined();
    const badInc = await saveProfile(daemon.origin, first, "acct-bad", { includeFingerprint: "nope" });
    expect(badInc.status).toBe(400);
    expect(JSON.stringify(await badInc.json())).toContain("invalid_includeFingerprint");

    const second = await openLease(daemon.origin, { profileId: "acct" });
    const spec2 = specs.at(-1) as SessionSpec;
    for (const field of ["viewport", "locale", "timeZone", "hardwareConcurrency", "platform"] as const) {
      expect(spec2.renderProfile[field]).toEqual(spec1.renderProfile[field]);
    }
    expect(spec2.renderProfile).toEqual(spec1.renderProfile);
    expect((await saveProfile(daemon.origin, second, "acct-copy")).status).toBe(200);
    expect(saved.at(-1)?.fingerprint?.humanize).toEqual(humanize);
    expect(saved.at(-1)?.fingerprint?.renderProfile).toEqual(spec1.renderProfile);

    // stealth: { humanize: false } keeps sticky renderProfile while disabling humanize
    const noHum = await openLease(daemon.origin, { profileId: "acct", stealth: { humanize: false } });
    expect(specs.at(-1)?.renderProfile).toEqual(spec1.renderProfile);
    expect((await saveProfile(daemon.origin, noHum, "acct-no-hum")).status).toBe(200);
    expect(saved.at(-1)?.fingerprint?.humanize).toBe(false);

    // stealth: false opts out of sticky fingerprint completely
    const noStealth = await openLease(daemon.origin, { profileId: "acct", stealth: false });
    expect(specs.at(-1)?.renderProfile.timeZone).not.toBe("Europe/Berlin");
    expect((await saveProfile(daemon.origin, noStealth, "acct-no-stealth")).status).toBe(200);
    expect(saved.at(-1)?.fingerprint?.humanize).toBeUndefined();

    await openLease(daemon.origin, { profileId: "acct", persona: { preset: "linux-desktop", geo: "US" } });
    const spec3 = specs.at(-1) as SessionSpec;
    expect(spec3.renderProfile.platform?.os).toBe("linux");
    expect(spec3.renderProfile.timeZone).not.toBe("Europe/Berlin");
  });
});
