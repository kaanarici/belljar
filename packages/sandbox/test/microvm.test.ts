// SPDX-License-Identifier: Apache-2.0
// Chrome in virtual machines, on a made-up Firecracker: what each is given, what it has to prove, and its end.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isProcessAlive, UnconfirmedProcessExitError } from "@belljar/contracts";
import { type LeaseSpec, resolvePersona } from "@belljar/engine";
import {
  FirecrackerLeaseProvider,
  type FirecrackerLeaseProviderOptions,
  GuestRebindError,
  ManifestVerificationError,
  NetnsPolicyIncompatibleError,
} from "../src/index.ts";
import { type Behavior, fakeFirecracker, fakeImage } from "./fake-vmm.ts";

const image = fakeImage();
afterAll(image.remove);
let site: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  site = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("hello") });
});
afterAll(() => site.stop(true));

const spec = (more: Partial<LeaseSpec> = {}): LeaseSpec => ({
  principalId: "p",
  renderProfile: { mode: "headless-new" },
  egressPolicy: { allowLoopbackOrigins: [site.url.origin] },
  deadlineMs: Date.now() + 20_000,
  ...more,
});
function provide(behavior: Behavior = {}, options: Partial<FirecrackerLeaseProviderOptions> = {}) {
  const { vms, spawnVmm } = fakeFirecracker(behavior);
  const { manifest, manifestPublicKeyPem } = image;
  const provider = new FirecrackerLeaseProvider({ manifest, manifestPublicKeyPem, spawnVmm, ...options });
  return { vms, provider };
}
const args = (vm: { bodies: Record<string, { boot_args?: string }> }) =>
  vm.bodies["PUT /boot-source"]?.boot_args;

describe("a machine", () => {
  test("is started from the signed image, and its Chrome reaches what its lease allows and nothing else", async () => {
    const { vms, provider } = provide({}, { vcpuCount: 4, memSizeMib: 1_024 });
    await using _ = provider;
    const lease = provider.acquire(spec());
    const { receipt, control } = await lease.ready;
    expect(receipt).toMatchObject({ isolationClass: "microvm_single_use", bootMode: "cold_spawn" });
    const [vm] = vms;
    if (!vm) throw new Error("no machine");
    expect(vm.calls).toEqual([
      "GET /version",
      "PUT /machine-config",
      "PUT /boot-source",
      "PUT /drives/root",
      "PUT /vsock",
      "PUT /actions",
    ]);
    const { kernelPath, rootfsPath } = image.payload;
    expect(vm.bodies["PUT /machine-config"]).toEqual({ vcpu_count: 4, mem_size_mib: 1_024, smt: false });
    expect(vm.bodies["PUT /boot-source"]?.kernel_image_path).toBe(kernelPath);
    expect(vm.bodies["PUT /drives/root"]).toMatchObject({ path_on_host: rootfsPath, is_read_only: true });
    expect(await vm.fetch(`${site.url}x`)).toEqual({ status: 200, body: "hello" });
    const refused = await vm.fetch("http://169.254.169.254/latest/meta-data/");
    expect(refused.status).toBe(403);
    expect(refused.body).toContain("ssrf_private_ip_blocked");
    vm.chrome.page = () => "from the page";
    expect(await control.evaluateIsolated("1")).toBe("from the page");

    await lease.end("completed");
    expect([vm.isAlive(), existsSync(vm.request.workDir), provider.machines]).toEqual([false, false, []]);
    await expect(vm.fetch(`${site.url}x`)).rejects.toThrow();
  });

  const strange: Record<string, Behavior> = {
    "a network card": { ready: { nicCount: 1 } },
    "a network card that came later": { bound: { nicCount: 1 } },
    "another protocol": { ready: { protocol: "belljar-guest-v0" } },
    "an error": { bound: { type: "ERROR", code: "NETNS_TAP_FAILED", message: "no eth0" } },
    "another lease": { bound: { leaseId: "someone-else" } },
    "an earlier generation": { bound: { generation: 1 } },
    "an answer to another question": { bound: { nonce: "old" } },
    "another image": { bound: { imageDigest: "other" } },
    "another Chrome": { bound: { engineDigest: "sha256:other" } },
    "no Chrome": { bound: { chromeReady: false } },
  };
  for (const [what, behavior] of Object.entries(strange))
    test(`that answers with ${what} is never lent out`, async () => {
      const { vms, provider } = provide(behavior);
      await using _ = provider;
      const lease = provider.acquire(spec());
      await expect(lease.ready).rejects.toThrow(GuestRebindError);
      await lease.gone;
      expect([vms[0]?.isAlive(), provider.machines]).toEqual([false, []]);
    });

  test("of another Firecracker than the image was made for is never lent out", async () => {
    const { provider } = provide({ version: "1.17.0" });
    await using _ = provider;
    await expect(provider.acquire(spec()).ready).rejects.toThrow(ManifestVerificationError);
  });

  test("starts Chrome the way the lease wants it to look", async () => {
    const { vms, provider } = provide();
    await using _ = provider;
    await provider.acquire(spec()).ready;
    const known = ["type", "protocol", "hostTimeMs", "entropyHex", "leaseId", "generation", "imageDigest"];
    const asked = Object.keys(vms[0]?.binding ?? {}).filter((field) => !known.includes(field));
    // The guest's own Chrome does for the rest, so one that waits need not be started again.
    expect(asked.sort()).toEqual(["nonce", "requireVmgenidReseed", "userAgent"]);
    expect(vms[0]?.binding?.userAgent).toContain("X11; Linux x86_64");

    const { renderProfile } = resolvePersona(
      { preset: "linux-desktop", geo: "DE", seed: 12 },
      { hostPlatform: "linux", hostArch: "x64" },
    );
    await provider.acquire(spec({ renderProfile: { ...renderProfile, enablePdfViewer: false } })).ready;
    expect(vms[1]?.binding).toMatchObject({
      userAgent: expect.stringContaining("Chrome/159.0.0.0"),
      chromeLocale: "de-DE",
      chromeAcceptLanguages: "de-DE,de,en-US,en",
      chromeTimeZone: "Europe/Berlin",
      chromeWindowPosition: expect.stringMatching(/^\d+,\d+$/),
      chromeScreenInfo: expect.stringMatching(/^\{\d+x\d+ .*workAreaTop=/),
      disablePdfViewer: true,
    });
    const methods = vms[1]?.chrome.asked.map(({ method }) => method);
    for (const setting of ["UserAgent", "Timezone", "Locale", "HardwareConcurrency"])
      expect(methods).toContain(`Emulation.set${setting}Override`);
  });

  test("is told to draw in software and on a real screen when the operator says so", async () => {
    const { vms, provider } = provide({}, { graphicsMode: "lavapipe", displayMode: "xvfb" });
    await using _ = provider;
    expect(provider.about.renderModes).toEqual(["xvfb"]);
    await provider.acquire(spec({ renderProfile: { mode: "xvfb" } })).ready;
    expect(args(vms[0] as never)).toEndWith("BELLJAR_GPU_LAVAPIPE=1 BELLJAR_XVFB=1");
  });

  test("whose link breaks during an action leaves its outcome unknown", async () => {
    const { vms, provider } = provide();
    await using _ = provider;
    const { control } = await provider.acquire(spec()).ready;
    vms[0]?.chrome.hold("Page.navigate");
    const going = control.navigate(site.url.href);
    await vms[0]?.chrome.heldBack("Page.navigate");
    vms[0]?.hangUp();
    expect((await going).receipt.outcome).toBe("action_unknown_after_dispatch");
  });
});

describe("its end", () => {
  test("is not believed until its process is gone", async () => {
    const { vms, provider } = provide({ survives: 1 }, { maxConcurrent: 1 });
    await using _ = provider;
    const lease = provider.acquire(spec());
    await lease.ready;
    await expect(lease.end("completed")).rejects.toThrow(UnconfirmedProcessExitError);
    const [vm] = vms;
    expect(existsSync(vm?.request.workDir ?? "")).toBe(true);
    // It has no way out any more, though it lives.
    await expect(vm?.fetch(site.url.href)).rejects.toThrow();
    expect(() => provider.acquire(spec())).toThrow("max_active_slots_reached");
    expect((await lease.end("completed")).reapedPid).toBe(vm?.pid);
    expect(existsSync(vm?.request.workDir ?? "")).toBe(false);
  });

  test("can come while it starts", async () => {
    const gate = Promise.withResolvers<void>();
    const { vms, provider } = provide({ beforeStart: () => gate.promise });
    await using _ = provider;
    const lease = provider.acquire(spec());
    lease.ready.catch(() => {});
    while (!vms[0]?.calls.includes("PUT /actions")) await Bun.sleep(5);
    const ended = lease.end("client_ended");
    gate.resolve();
    expect((await ended).reapedPid).toBe(vms[0]?.pid);
    await expect(lease.ready).rejects.toThrow();
  });

  test("comes to a Firecracker that never answers, when the lease's time is up", async () => {
    const dir = dirname(image.payload.kernelPath);
    const [binary, pidFile] = [join(dir, "hangs"), join(dir, "pid")];
    writeFileSync(binary, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`);
    chmodSync(binary, 0o755);
    const { provider } = provide({}, { spawnVmm: undefined, firecrackerBinaryPath: binary });
    await using _ = provider;
    const lease = provider.acquire(spec({ deadlineMs: Date.now() + 500 }));
    await expect(lease.ready).rejects.toThrow();
    expect((await lease.gone).reason).toBe("deadline_expired");
    expect(isProcessAlive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
  });
});

describe("machines that wait", () => {
  const warm = { bootStrategy: "warm_vm_pool", warmChrome: true, warmVmPoolSize: 1 } as const;

  test("have a Chrome with a tab open, and no way out until they are lent", async () => {
    const { vms, provider } = provide({}, warm);
    await using _ = provider;
    await provider.warmup();
    const [vm] = vms;
    expect(args(vm as never)).toEndWith("BELLJAR_WARM_CHROME=1");
    await expect(vm?.fetch(site.url.href)).rejects.toThrow();
    const { receipt } = await provider.acquire(spec()).ready;
    expect(receipt.bootMode).toBe("warm_pool");
    expect((await vm?.fetch(site.url.href))?.status).toBe(200);
    expect(vm?.chrome.of("Target.createTarget")).toEqual([]);
    expect(vm?.chrome.of("Page.enable").map(({ sessionId }) => sessionId)).toEqual(["sess-waiting"]);
  });

  test("get a new tab where the open one is broken", async () => {
    const { vms, provider } = provide({ isTabBroken: true }, warm);
    await using _ = provider;
    await provider.warmup();
    await provider.acquire(spec()).ready;
    expect(vms[0]?.chrome.of("Page.enable").map(({ sessionId }) => sessionId)).toEqual(["sess-new"]);
  });

  test("are replaced a moment after a lease took one, not while it begins", async () => {
    const { vms, provider } = provide({}, warm);
    await using _ = provider;
    await provider.warmup();
    await provider.acquire(spec()).ready;
    await Bun.sleep(40);
    expect(vms).toHaveLength(1);
    while (provider.capacity().warmSlots < 1) await Bun.sleep(5);
    expect(vms).toHaveLength(2);
  });
});

describe("copies of one frozen machine", () => {
  const copies = { bootStrategy: "base_snapshot", warmChrome: true, warmVmPoolSize: 2 } as const;

  test("come up however many wait for the machine they are copies of", async () => {
    const { provider } = provide({}, { ...copies, warmVmPoolSize: 0, maxConcurrent: 64, admission: false });
    await using _ = provider;
    // More than may start at once, so that they hold every turn there is.
    const leases = Array.from({ length: 40 }, () => provider.acquire(spec()));
    await Promise.all(leases.map(({ ready }) => ready));
    expect(provider.capacity()).toMatchObject({ activeSlots: 40, startingSlots: 0 });
  });

  test("each start their own Chrome, with random numbers of their own", async () => {
    const { vms, provider } = provide({}, copies);
    await using _ = provider;
    await provider.warmup();
    const [template, ...others] = vms;
    expect(args(template as never)).toEndWith("belljar.snapshot_capable=1");
    expect(template?.calls.slice(-3)).toEqual(["GET /version", "PATCH /vm", "PUT /snapshot/create"]);
    expect(template?.bodies["PUT /snapshot/create"]?.sync_snapshot_files).toBe(false);
    expect(template?.isAlive()).toBe(false);
    expect(others).toHaveLength(2);
    for (const { calls, prewarm } of others) {
      expect(calls).toEqual(["GET /version", "PUT /snapshot/load"]);
      expect(prewarm?.userAgent).toContain("Chrome/159");
    }
    const seeds = others.map(({ prewarm }) => prewarm?.entropyHex);
    expect(new Set(seeds).size).toBe(2);

    const lease = provider.acquire(spec());
    expect((await lease.ready).receipt.bootMode).toBe("warm_pool");
    expect(others[0]?.binding).toMatchObject({ requireVmgenidReseed: true });
    await lease.end("completed");
  });

  for (const [when, behavior] of Object.entries({
    "before its Chrome starts": { prewarmed: { crngReseeded: false } },
    "or cannot show that it happened": { prewarmed: { vmgenidForkCount: 0 } },
  }))
    test(`that did not renew them are taken down, ${when}`, async () => {
      const { vms, provider } = provide(behavior, copies);
      await using _ = provider;
      await expect(provider.warmup(1)).rejects.toThrow("vmgenid_reseed_required");
      expect([provider.capacity().warmSlots, vms.some((vm) => vm.isAlive())]).toEqual([0, false]);
    });

  test("that did not renew them when they were lent are never used", async () => {
    const { provider } = provide({ bound: { crngReseeded: false } }, { ...copies, warmVmPoolSize: 0 });
    await using _ = provider;
    await expect(provider.acquire(spec()).ready).rejects.toThrow("vmgenid_reseed_required");
  });

  test("are not made of a machine whose Chrome has started", async () => {
    const { vms, provider } = provide({ ready: { chromePrewarmed: true } }, copies);
    await using _ = provider;
    await expect(provider.warmup()).rejects.toThrow("has started a Chrome already");
    expect([vms.length, vms[0]?.isAlive()]).toEqual([1, false]);
  });
});

describe("a provider", () => {
  test("starts only with an image that is what was signed", () => {
    const { manifest, payload } = image;
    const areFilesChecked = { verifyManifestFilesOnDisk: true };
    expect(provide({}, areFilesChecked).provider.about.engineDigest).toBe(payload.chromeDigest);
    const forged = { ...manifest, payload: { ...payload, chromeDigest: "sha256:mine" } };
    const refused = (options: Partial<FirecrackerLeaseProviderOptions>, why: string) =>
      expect(() => provide({}, options)).toThrow(why);
    refused({ manifest: forged }, "invalid Ed25519 signature");
    const others = fakeImage();
    refused({ manifestPublicKeyPem: others.manifestPublicKeyPem }, "invalid Ed25519 signature");
    writeFileSync(others.payload.rootfsPath, "something else");
    refused({ ...others, ...areFilesChecked }, "rootfs sha256 mismatch");
    others.remove();
  });

  test("looks again before each machine, as the files may have been changed since", async () => {
    const own = fakeImage();
    const { vms, provider } = provide({}, { ...own, verifyManifestFilesOnDisk: true });
    await using _ = provider;
    await provider.acquire(spec()).ready;
    writeFileSync(own.payload.kernelPath, "another kernel");
    await expect(provider.acquire(spec()).ready).rejects.toThrow("kernel sha256 mismatch");
    expect(vms).toHaveLength(1);
    own.remove();
  });

  test("refuses what no machine of it could do, before one is started", async () => {
    expect(() => provide({}, { memSizeMib: 512 })).toThrow(RangeError);
    expect(() => provide({}, { bootStrategy: "base_snapshot", egressTransport: "netns_tap" })).toThrow(
      RangeError,
    );
    const { vms, provider } = provide();
    await using _ = provider;
    expect(() => provider.acquire(spec({ stagedExtensionDirs: ["/tmp/x"] }))).toThrow(
      "extensions_unsupported_on_firecracker",
    );
    expect([vms.length, provider.capacity().activeSlots]).toEqual([0, 0]);
  });

  test("counts all that machines were given, as they may come to need it", async () => {
    const host = {
      read: () => ({ cores: 8, memoryMiB: 10_000, availableMiB: 10_000, cpuPressure: 0 }),
      memoryOf: (pids: readonly number[]) => new Map(pids.map((pid) => [pid, 500])),
    };
    const admission = { host };
    const { provider } = provide(
      {},
      { memSizeMib: 2_048, bootStrategy: "warm_vm_pool", warmVmPoolSize: 1, admission },
    );
    await using _ = provider;
    await provider.warmup();
    const growthMiB = () => provider.capacity().memory?.growthMiB;
    expect(growthMiB()).toBe(2_048);
    provider.stopRefill();
    await provider.acquire(spec()).ready;
    expect(growthMiB()).toBe(2_048);
    expect(provider.capacity().memory?.perSessionMiB).toBe(2_048);
  });
});

test("machines with network cards run in a namespace of their own, and never get another way out", async () => {
  const commands: string[] = [];
  const failing = new Set<string>();
  const host = {
    async run(command: readonly string[]) {
      const line = command.join(" ");
      commands.push(line);
      if ([...failing].some((part) => line.includes(part))) throw new Error(`failed: ${line}`);
      return line.startsWith("sysctl -n") ? "1\n" : "";
    },
    start: () => ({ pid: 1, isAlive: () => true, kill: async () => true }),
    nameServer: { hostname: "127.0.0.1", port: 0 },
  };
  const { vms, provider } = provide({}, { egressTransport: "netns_tap", host });
  await using _ = provider;
  expect(() => provider.acquire(spec())).toThrow(NetnsPolicyIncompatibleError);
  expect(vms).toEqual([]);
  // Two daemons would give out the same addresses.
  expect(() => provide({}, { egressTransport: "netns_tap", host })).toThrow("Another Belljar daemon");

  const lease = provider.acquire(spec({ egressPolicy: { allowPublicInternet: true } }));
  await lease.ready;
  const [vm] = vms;
  expect(vm?.request.netns).toBe("belljar-vm-0");
  expect(vm?.bodies["PUT /network-interfaces/eth0"]).toEqual({
    iface_id: "eth0",
    host_dev_name: "ptap0",
    guest_mac: "02:50:45:4c:00:00",
  });
  expect(args(vm as never)).toEndWith(
    "belljar.netns_tap=1 belljar.guest_ip=10.200.0.2 belljar.gw_ip=10.200.0.1 belljar.mtu=1280",
  );
  expect(readdirSync(vm?.request.workDir ?? "").filter((name) => name.endsWith("_5002"))).toEqual([]);

  // Something of the network stays: the machine counts as there, and its addresses are not used again.
  failing.add("netns del");
  await expect(lease.end("completed")).rejects.toThrow("Failed to tear down netns belljar-vm-0");
  expect(vm?.isAlive()).toBe(false);
  expect(provider.capacity().activeSlots).toBe(1);
  failing.clear();
  await lease.end("completed");
  expect(provider.capacity().activeSlots).toBe(0);
  expect(commands.filter((line) => line.startsWith("ip netns del"))).toHaveLength(2);
});
