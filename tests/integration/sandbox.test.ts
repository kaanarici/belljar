// SPDX-License-Identifier: Apache-2.0
// Sessions of a daemon that runs its browsers in virtual machines, on a made-up Firecracker.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { localArtifacts } from "@belljar/contracts";
import { FirecrackerLeaseProvider } from "@belljar/sandbox";
import { Daemon, refusal } from "../../packages/daemon/test/harness.ts";
import { type Behavior, fakeFirecracker, fakeImage } from "../../packages/sandbox/test/fake-vmm.ts";

const image = fakeImage();
let site: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  site = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("hello") });
});
afterAll(() => {
  site.stop(true);
  image.remove();
});

function machines(behavior: Behavior = {}, options: object = {}) {
  const { vms, spawnVmm } = fakeFirecracker(behavior);
  return { vms, backend: new FirecrackerLeaseProvider({ ...image, spawnVmm, ...options }) };
}

describe("a daemon with virtual machines", () => {
  test("gives a session a machine, says what it cannot do there, and takes it down", async () => {
    const { vms, backend } = machines();
    await using daemon = new Daemon({
      backend,
      artifacts: localArtifacts(`${image.payload.kernelPath}-files`),
    });
    const capacity = await daemon.ask("/v1/capacity", "GET", { token: "capacity-key" });
    expect(capacity.body).toMatchObject({ isolation: "microvm_single_use", renderModes: ["headless-new"] });
    expect(refusal(await daemon.create(undefined, { extensionIds: ["x"] }))).toEqual([
      400,
      "bad_request",
      "extensions_unsupported_on_firecracker",
    ]);
    expect(vms).toEqual([]);

    const session = await daemon.open({ egress: { allowLoopbackOrigins: [site.url.origin] } });
    const [vm] = vms;
    if (!vm) throw new Error("no machine");
    expect((await session.status()).body.ready.receipt.isolationClass).toBe("microvm_single_use");
    vm.chrome.page = () => "text of h1";
    expect((await session.op("controlQueryText", { selector: "h1" })).body.value).toBe("text of h1");
    expect((await vm.fetch(site.url.href)).status).toBe(200);
    expect((await vm.fetch("http://10.0.0.1/")).status).toBe(403);
    // Nothing there would keep a secret from leaving, and its proxy is the operator's.
    const secret = { name: "pw", value: "correct horse battery", allowedOrigins: ["https://x.example"] };
    expect(refusal(await session.ask("/secrets", "POST", { body: secret }))[2]).toBe("tripwire_unavailable");
    expect(refusal(await session.ask("/proxy", "POST", { body: { proxy: null } }))).toEqual([
      501,
      "bad_request",
      "proxy_rotation_unsupported",
    ]);
    expect((await session.end("?sync=1")).body).toMatchObject({ ok: true, reaping: false });
    expect([vm.isAlive(), existsSync(vm.request.workDir)]).toEqual([false, false]);
  });

  test("with network cards refuses rules only HTTP can keep, and the key may be used again", async () => {
    const host = {
      run: async () => "",
      start: () => ({ pid: 1, isAlive: () => true, kill: async () => true }),
      nameServer: { hostname: "127.0.0.1", port: 0 },
    };
    const { backend } = machines({}, { egressTransport: "netns_tap", host });
    await using daemon = new Daemon({ backend });
    expect(refusal(await daemon.create("x", { egress: { allowedOrigins: ["https://a.example"] } }))).toEqual([
      400,
      "bad_request",
      "allowed_origins_requires_vsock_or_opt_in",
    ]);
    expect((await daemon.create("x", { egress: { allowPublicInternet: true } })).status).toBe(201);
  });

  test("reports a machine that is not what was signed as a session that did not start", async () => {
    const { vms, backend } = machines({ bound: { engineDigest: "sha256:other" } });
    await using daemon = new Daemon({ backend });
    const { body } = await daemon.create();
    expect(body.status).toMatchObject({ state: "reaped", failureCode: "readiness_failed" });
    expect(vms[0]?.isAlive()).toBe(false);
  });
});
