// SPDX-License-Identifier: Apache-2.0
// Real Firecracker machines with a real Chrome in each. Needs Linux, root, /dev/kvm, `firecracker` and an image:
// `sudo env "PATH=$PATH" BELLJAR_KVM_IMAGE=<--out-dir of build-rootfs.sh> bun test packages/sandbox/test/kvm.test.ts`.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LeaseSpec, QuietBrowserControl } from "@belljar/engine";
import { FirecrackerLeaseProvider, type FirecrackerLeaseProviderOptions } from "../src/index.ts";
import { sh, startInternet } from "./fake-internet.ts";

const image = process.env.BELLJAR_KVM_IMAGE ?? "";
const LIMIT_MS = 120_000;
let dir = "";
let internet: Awaited<ReturnType<typeof startInternet>>;
let site: ReturnType<typeof Bun.serve>;
beforeAll(async () => {
  if (!image) return;
  dir = mkdtempSync(join(tmpdir(), "belljar-kvm-"));
  internet = await startInternet(dir);
  const page = `<h1></h1><script>document.querySelector("h1").textContent = "sum " + (40 + 2)</script>`;
  const headers = { "content-type": "text/html" };
  site = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(page, { headers }) });
}, LIMIT_MS);
afterAll(async () => {
  await site?.stop(true);
  await internet?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const optionsOf = (
  options: Partial<FirecrackerLeaseProviderOptions> = {},
): FirecrackerLeaseProviderOptions => ({
  manifest: JSON.parse(readFileSync(join(image, "cohort-manifest.json"), "utf8")),
  manifestPublicKeyPem: readFileSync(join(image, "cohort-signing-key.pub.pem"), "utf8"),
  verifyManifestFilesOnDisk: true,
  memSizeMib: 1_024,
  ...options,
});
const machines = (options?: Partial<FirecrackerLeaseProviderOptions>) =>
  new FirecrackerLeaseProvider(optionsOf(options));
const spec = (more: Partial<LeaseSpec> = {}): LeaseSpec => ({
  principalId: "kvm",
  renderProfile: { mode: "headless-new" },
  egressPolicy: { allowLoopbackOrigins: [site.url.origin] },
  deadlineMs: Date.now() + LIMIT_MS,
  ...more,
});
const heading = async (control: QuietBrowserControl) => {
  await control.navigate(site.url.href);
  return control.queryText("h1");
};
const left = async () =>
  (await sh("pgrep -a firecracker || true; ip netns list; ip -o link show; nft list tables"))
    .split("\n")
    .filter((line) => /firecracker|belljar|pvh/.test(line));

test.if(image !== "")(
  "a machine reaches what its lease allows, looks as asked, and leaves nothing behind",
  async () => {
    await using provider = machines();
    const renderProfile = { mode: "headless-new", timeZone: "Asia/Tokyo", locale: "de-DE" } as const;
    const lease = provider.acquire(spec({ renderProfile }));
    const { receipt, control } = await lease.ready;
    expect(receipt).toMatchObject({ bootMode: "cold_spawn", isolationClass: "microvm_single_use" });
    expect(await heading(control)).toBe("sum 42");
    const look = "[Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.language].join()";
    expect(await control.evaluateIsolated(look)).toBe("Asia/Tokyo,de-DE");
    const metadata = await control.navigate("http://169.254.169.254/latest/meta-data");
    expect(metadata.receipt.outcome).toBe("egress_refused");
    expect(await left()).not.toEqual([]);
    await lease.end("completed");
    expect(await left()).toEqual([]);
  },
  LIMIT_MS,
);

test.if(image !== "")(
  "machines that wait with their Chrome started are lent out much faster",
  async () => {
    await using provider = machines({ bootStrategy: "warm_vm_pool", warmChrome: true, warmVmPoolSize: 1 });
    await provider.warmup();
    const lease = provider.acquire(spec());
    const { receipt, control } = await lease.ready;
    expect(receipt.bootMode).toBe("warm_pool");
    expect(receipt.phases.totalReadyMs).toBeLessThan(1_000);
    expect(await heading(control)).toBe("sum 42");
  },
  LIMIT_MS,
);

test.if(image !== "")(
  "copies of one machine work, and do not share their random numbers",
  async () => {
    await using provider = machines({ bootStrategy: "base_snapshot", warmVmPoolSize: 0 });
    const leases = [provider.acquire(spec()), provider.acquire(spec())];
    const drawn = await Promise.all(
      leases.map(async ({ ready }) => {
        const { control } = await ready;
        expect(await heading(control)).toBe("sum 42");
        return control.evaluateIsolated("crypto.getRandomValues(new Uint32Array(8)).join()");
      }),
    );
    expect(new Set(drawn).size).toBe(2);
  },
  LIMIT_MS,
);

test.if(image !== "")(
  "a machine with a network card of its own reaches the internet by name, and nothing private",
  async () => {
    const { upstreamDns } = internet;
    await using provider = machines({ egressTransport: "netns_tap", netnsTap: { upstreamDns } });
    const lease = provider.acquire(spec({ egressPolicy: { allowPublicInternet: true } }));
    const { control } = await lease.ready;
    // Asked from inside: this host knows no `site.test`, and `navigate` looks a name up here first.
    const ask = (url: string) =>
      control.evaluateIsolated<string>(
        `fetch("${url}", { signal: AbortSignal.timeout(3000) }).then((it) => it.text(), () => "failed")`,
      );
    expect(await ask("http://site.test/")).toBe("site for 1.2.3.1");
    for (const url of ["http://inside.test/", "http://10.201.0.1/", "http://169.254.169.254/"])
      expect([url, await ask(url)]).toEqual([url, "failed"]);
    await lease.end("completed");
    expect(await left()).toEqual([]);
  },
  LIMIT_MS,
);

test.if(image !== "").each(["vsock_connect", "netns_tap"] as const)(
  "a daemon that is killed takes its machines with it, and the next one starts clean (%s)",
  async (egressTransport) => {
    const firecrackers = () =>
      sh("pgrep -x firecracker || true").then((pids) => pids.split("\n").filter(Boolean));
    // Somebody else's daemon, which has nothing to do with it.
    await using neighbour = machines();
    const { control } = await neighbour.acquire(spec()).ready;
    const others = await left();
    const theirs = await firecrackers();

    const egressPolicy = egressTransport === "netns_tap" ? { allowPublicInternet: true } : {};
    const script = `const { FirecrackerLeaseProvider } = await import(${JSON.stringify(join(import.meta.dir, "../src/index.ts"))});
      const provider = new FirecrackerLeaseProvider(${JSON.stringify(optionsOf({ egressTransport }))});
      await provider.acquire(${JSON.stringify(spec({ egressPolicy }))}).ready;
      console.log("up");
      setInterval(() => {}, 1000);`;
    const daemon = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
    await daemon.stdout.getReader().read();
    expect((await firecrackers()).length).toBe(theirs.length + 1);
    daemon.kill("SIGKILL");
    await daemon.exited;
    for (let i = 0; i < 60 && (await firecrackers()).length > theirs.length; i++) await Bun.sleep(50);
    expect(await firecrackers()).toEqual(theirs);

    await using next = machines({ egressTransport });
    const lease = next.acquire(spec({ egressPolicy }));
    await lease.ready;
    await lease.end("completed");
    expect(await left()).toEqual(others);
    expect(await heading(control)).toBe("sum 42");
  },
  LIMIT_MS,
);
