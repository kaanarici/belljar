// SPDX-License-Identifier: Apache-2.0
// A browser that was started before anybody asked for it is as new as any other, and leaves with its session.
import { expect, test } from "bun:test";
import { isProcessAlive } from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { LocalLeaseProvider } from "@belljar/engine";
import { createBrowser } from "@belljar/sdk";

test("sessions that keep coming each get a browser of their own, started before they came", async () => {
  await using site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
      new Response(
        `<title>${request.headers.get("cookie") ?? "no cookie"}</title><script>
          document.title += " " + (localStorage.visits ?? "no storage"); localStorage.visits = "been here";
        </script>`,
        { headers: { "content-type": "text/html", "set-cookie": "who=visitor; Max-Age=3600" } },
      ),
  });
  const backend = new LocalLeaseProvider({
    warmPoolSize: "demand",
    // A machine that has room, whatever else this one is doing.
    admission: {
      host: {
        read: () => ({ cores: 8, memoryMiB: 32_000, availableMiB: 30_000, cpuPressure: 0 }),
        memoryOf: () => new Map(),
      },
    },
  });
  const key = "ahead-of-demand-0123456789abcdef";
  const daemon = startDaemon({
    backend,
    apiKeys: [{ keyId: "k", key, principalId: "p", allowAnyLoopback: true }],
  });
  const browser = createBrowser({ endpoint: daemon.origin, apiKey: key });
  const ended = new Set<number>();
  const modes: string[] = [];
  try {
    for (let i = 0; i < 5; i++) {
      const session = await browser.open({ allow: [site.url.origin] });
      modes.push(session.readiness.bootMode);
      await session.goto(site.url.href);
      // Nobody was here before, and nobody else is.
      expect((await session.snapshot()).title).toBe("no cookie no storage");
      await session.goto(site.url.href);
      expect((await session.snapshot({ diff: false })).title).toBe("who=visitor been here");
      const running = backend.liveTrackedPids;
      await session.close();
      const gone = running.filter((pid) => !isProcessAlive(pid));
      expect(gone).toHaveLength(1);
      for (const pid of gone) ended.add(pid);
      for (let waited = 0; i > 0 && waited < 10_000 && !backend.capacity().warmSlots; waited += 20)
        await Bun.sleep(20);
    }
    expect(modes).toEqual(["cold_spawn", "cold_spawn", "warm_pool", "warm_pool", "warm_pool"]);
    // None served twice.
    expect(ended.size).toBe(modes.length);
  } finally {
    await browser.close();
    const left = backend.liveTrackedPids;
    await daemon.close();
    expect(left.filter(isProcessAlive)).toEqual([]);
  }
}, 90_000);
