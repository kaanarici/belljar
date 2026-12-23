// SPDX-License-Identifier: Apache-2.0
// A click whose button changes at once is answered early, but only when the page has nothing going that could still
// change the answer. What comes 50 or 150 ms later has to be in the receipt, and what comes later must not be lost.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ActReceipt } from "@belljar/contracts";
import { LocalLeaseProvider } from "@belljar/engine";
import { RuntimeSession } from "../src/session.ts";

/** What the page does late, and how it gets there. Every button says "Clicked" at once. */
const LATE = {
  text: `out.textContent = "late " + ms`,
  saved: `fetch("/api/save?" + ms, { method: "POST" })`,
  rejected: `fetch("/api/reject?" + ms, { method: "POST" })`,
  lost: `fetch("/api/lost?" + ms, { method: "POST" }).catch(() => {})`,
  dialog: `alert("late " + ms)`,
  tab: `window.open("/?tab=" + ms)`,
  apart: `window.open("/?tab=" + ms, "_blank", "noopener")`,
};
const VIA = {
  handler: `late()`,
  timer: `setTimeout(late, ms)`,
  "timer, slow once": `setTimeout(late, count > 1 ? 0 : ms)`,
  interval: `{ const id = setInterval(() => { clearInterval(id); late(); }, ms); }`,
  frames: `{ const end = performance.now() + ms; (function next() { performance.now() < end ? requestAnimationFrame(next) : late(); })(); }`,
  message: `{ const { port1, port2 } = new MessageChannel(); port1.onmessage = () => setTimeout(late, ms); port2.postMessage(0); }`,
  database: `{ const open = indexedDB.open("late"); open.onsuccess = () => setTimeout(late, ms); }`,
  "slow database": `{ const open = indexedDB.open("slow"); open.onsuccess = () => { const read = () => { open.result.transaction("x").objectStore("x").count().onsuccess = () => (performance.now() < end ? read() : late()); }; const end = performance.now() + ms; read(); }; }`,
  frame: `frames[0].setTimeout(late, ms)`,
  worker: `{ worker.onmessage = late; worker.postMessage(ms); }`,
  socket: `{ socket.onmessage = late; socket.send(ms); }`,
  animation: `out.animate([{ opacity: 0 }, { opacity: 1 }], ms).onfinish = late`,
};
const SETUP: Partial<Record<keyof typeof VIA, string>> = {
  "slow database": `indexedDB.open("slow").onupgradeneeded = ({ target }) => target.result.createObjectStore("x");`,
  worker: `const worker = new Worker(URL.createObjectURL(new Blob(["onmessage = ({ data }) => setTimeout(postMessage, data, 0)"])));`,
  socket: `const socket = new WebSocket("ws://" + location.host + "/socket");`,
};
const page = (what: keyof typeof LATE | "nothing", via: keyof typeof VIA, ms: number, isSilent: boolean) =>
  `<!doctype html><title>Late</title><button id="go">Go</button><label>Name <input id="name"></label><p id="out">-</p>
  ${via === "frame" ? "<iframe srcdoc='<p>inner'></iframe>" : ""}<script>
  const out = document.getElementById("out"); const ms = ${ms}; let count = 0;
  ${SETUP[via] ?? ""}
  const late = () => { ${what === "nothing" ? "" : LATE[what]} };
  const go = document.getElementById("go");
  go.addEventListener("click", () => { ${isSilent ? "" : `go.textContent = "Clicked " + ++count;`} ${what === "nothing" ? "" : VIA[via]} });
  document.getElementById("name").addEventListener("input", () => { ${what === "nothing" ? "" : VIA[via]} });
  </script>`;

describe("what a page does late", () => {
  let server: ReturnType<typeof Bun.serve>;
  let provider: LocalLeaseProvider;
  let session: RuntimeSession;
  let end: () => Promise<unknown>;

  beforeAll(async () => {
    server = Bun.serve<undefined>({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request, bun) {
        const { pathname, searchParams } = new URL(request.url);
        if (pathname === "/socket" && bun.upgrade(request, { data: undefined })) return undefined;
        if (pathname === "/api/save") return Response.json({ saved: true });
        if (pathname === "/api/reject") return Response.json({ saved: false }, { status: 500 });
        if (pathname === "/api/lost") {
          // The server hangs up in the middle of its answer.
          const cut = new ReadableStream({ start: (stream) => stream.error(new Error("cut on purpose")) });
          return new Response(cut, { headers: { "content-length": "4096" } });
        }
        const [what, via, ms] = ["what", "via", "ms"].map((name) => searchParams.get(name));
        const html = page(what as "text", via as "timer", Number(ms), searchParams.has("silent"));
        return new Response(html, { headers: { "content-type": "text/html" } });
      },
      websocket: {
        async message(socket, ms) {
          await Bun.sleep(Number(ms));
          socket.send("late");
        },
      },
    });
    provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    const lease = provider.acquire({
      principalId: "late",
      renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
      egressPolicy: { allowLoopbackOrigins: [server.url.origin] },
      deadlineMs: Date.now() + 120_000,
    });
    session = new RuntimeSession((await lease.ready).control);
    end = async () => {
      await session.close();
      await lease.end("completed");
    };
  }, 60_000);
  afterAll(async () => {
    await end?.();
    await provider?.close();
    await server?.stop(true);
  });

  async function open(what: keyof typeof LATE | "nothing", via: keyof typeof VIA, ms: number, more = "") {
    await session.goto(`${server.url.origin}/?what=${what}&via=${via}&ms=${ms}${more}`);
    // The frame, the worker and the socket are there by then.
    await Bun.sleep(via.startsWith("timer") ? 0 : 150);
  }
  const click = () => session.act({ op: "click", target: "#go" }, { returnSnapshot: "full" });
  const asked = (path: string) => session.receipts().filter(({ url }) => url.includes(path)).length;

  const inReceipt: Record<keyof typeof LATE, (receipt: ActReceipt, ms: number) => void> = {
    text: (receipt, ms) => {
      expect(receipt.effect).toBe("confirmed");
      expect(receipt.snapshot?.tree).toContain(`late ${ms}`);
    },
    saved: ({ effect, evidence }) => {
      expect(effect).toBe("confirmed");
      expect(evidence.requestMatched?.url).toContain("/api/save");
    },
    rejected: ({ effect, evidence }) => {
      expect(effect).toBe("partial");
      expect(evidence.serverRejected?.status).toBe(500);
    },
    lost: ({ ok, outcome, evidence }) => {
      expect([ok, outcome]).toEqual([false, "action_unknown_after_dispatch"]);
      expect(evidence.reason).toBe("lost_reply");
    },
    tab: ({ openedTab }) => expect(openedTab).toBeDefined(),
    apart: ({ openedTab }) => expect(openedTab).toBeDefined(),
    dialog: ({ dialogs }, ms) => expect(dialogs?.map(({ message }) => message)).toEqual([`late ${ms}`]),
  };

  // These two come first: a database or a request that never ended, left by another page, would hide what they check.
  test("a page with nothing left to do is not waited for, however often it is clicked", async () => {
    await open("nothing", "timer", 0);
    const settled: number[] = [];
    for (let i = 1; i <= 9; i++) {
      const receipt = await click();
      expect(receipt.effect).toBe("confirmed");
      expect(receipt.snapshot?.tree).toContain(`Clicked ${i}`);
      settled.push(receipt.settledMs ?? Number.NaN);
    }
    // Unanswered, the wait would be 180 ms each time.
    expect(settled.toSorted((a, b) => a - b)[4]).toBeLessThan(120);
  });

  test("after 400 ms nothing is lost, and the next click is judged by what it does itself", async () => {
    await open("saved", "timer, slow once", 400);
    const [before, answers] = [asked("/api/save?400"), session.apiExchanges().length];
    expect((await click()).evidence.requestMatched).toBeUndefined();
    await Bun.sleep(600);
    expect(asked("/api/save?400")).toBeGreaterThan(before);
    expect(session.apiExchanges().length).toBe(answers + 1);
    // The late request of one click is no habit of the page.
    const { effect, evidence } = await click();
    expect(effect).toBe("confirmed");
    expect(evidence.requestMatched?.status).toBe(200);

    await open("dialog", "timer", 400);
    const dialogs = session.dialogs().length;
    await click();
    await Bun.sleep(400);
    expect(session.dialogs().slice(dialogs)).toMatchObject([{ message: "late 400" }]);

    await open("text", "timer", 400);
    await click();
    await Bun.sleep(400);
    expect((await session.snapshot({ diff: false })).tree).toContain("late 400");
  });

  for (const ms of [50, 150])
    for (const what of Object.keys(LATE).filter(
      (name) => name !== "tab" && name !== "apart",
    ) as (keyof typeof LATE)[])
      test(`${what} after ${ms} ms is in the receipt`, async () => {
        await open(what, "timer", ms);
        inReceipt[what](await click(), ms);
      });

  for (const via of Object.keys(VIA).filter(
    (name) => !/^(?:timer|handler)/.test(name),
  ) as (keyof typeof VIA)[])
    test(`a page that gets there by ${via} is waited for`, async () => {
      for (const ms of [50, 110]) {
        await open("text", via, ms);
        inReceipt.text(await click(), ms);
      }
    });

  test("a tab that the page opens is in the receipt, at once or late", async () => {
    for (const ms of [0, 50, 150]) {
      await open("tab", "timer", ms);
      const { effect, openedTab } = await click();
      expect([ms, effect, openedTab?.url]).toEqual([ms, "confirmed", `${server.url.origin}/?tab=${ms}`]);
      await session.closeTab(openedTab?.targetId ?? "");
    }
    // Such a tab does not keep the page waiting until Chrome has told us of it.
    await open("apart", "handler", 7);
    const { effect, openedTab } = await click();
    expect([effect, openedTab?.url]).toEqual(["confirmed", `${server.url.origin}/?tab=7`]);
    await session.closeTab(openedTab?.targetId ?? "");
  });

  test("a click that shows nothing until 400 ms later is not called confirmed", async () => {
    for (const what of ["text", "rejected", "dialog"] as const) {
      await open(what, "timer", 400, "&silent");
      const { effect, outcome } = await click();
      expect([what, effect, outcome]).toEqual([what, "unverifiable", "action_unknown_after_dispatch"]);
      await Bun.sleep(300);
    }
  });

  test("a field that asks the server late loses nothing either", async () => {
    await open("saved", "timer", 150);
    const before = asked("/api/save?150");
    const receipt = await session.act({ op: "fill", target: "#name", value: "Kim" });
    expect(receipt).toMatchObject({ effect: "confirmed", evidence: { valueReadback: "Kim" } });
    await Bun.sleep(400);
    expect(asked("/api/save?150")).toBeGreaterThan(before);
  });
});
