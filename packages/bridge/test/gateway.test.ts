// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WIRE_LIMITS, WS_CLOSE_CODES } from "@belljar/contracts";
import { type Answer, connect, withLease } from "./driver.ts";

const REFUSED = -32003;
const downloads = mkdtempSync(join(tmpdir(), "belljar-gateway-"));
let site: ReturnType<typeof Bun.serve>;
beforeAll(() => {
  const headers = { "content-type": "text/html" };
  site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: ({ url }) =>
      new Response(`<title>${new URL(url).pathname}</title><h1>Hello driver</h1>`, { headers }),
  });
});
afterAll(() => {
  site.stop(true);
  rmSync(downloads, { recursive: true, force: true });
});
const origin = () => `http://127.0.0.1:${site.port}`;
const codeOf = async (answer: Promise<Answer>) => (await answer).error?.code;
const evaluate = async (driver: Awaited<ReturnType<typeof connect>>, expression: string) => {
  const asked = { expression, returnByValue: true, awaitPromise: true };
  const { result } = await driver.ask("Runtime.evaluate", asked);
  return (result as { result: { value: unknown } } | undefined)?.result.value;
};

describe("raw CDP", () => {
  test("needs its token, drives the page, and an observer only watches", async () => {
    await withLease(
      async ({ endpoint, end }) => {
        const owner = await endpoint("owner", { allowedDownloadDir: downloads });
        const version = `${owner.httpUrl}/json/version`;
        const as = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
        expect((await fetch(version)).status).toBe(401);
        expect((await fetch(version, as("wrong"))).status).toBe(401);
        // Playwright asks with a slash at the end.
        const about = await (await fetch(`${version}/`, as(owner.token))).json();
        expect(about).toMatchObject({
          Browser: expect.stringContaining("Chrome/"),
          webSocketDebuggerUrl: owner.wsUrl,
        });
        expect(JSON.stringify(about)).not.toContain(owner.token);
        expect(await (await fetch(`${owner.httpUrl}/json/list`, as(owner.token))).json()).toHaveLength(1);
        await expect(connect(owner.wsUrl, "wrong")).rejects.toThrow(/refused/);

        const driver = await connect(owner.wsUrl, owner.token);
        await driver.ask("Target.setAutoAttach", { autoAttach: true, flatten: true });
        const { params } = await driver.event("Target.attachedToTarget");
        const page = String(params?.sessionId);
        await driver.ask("Page.enable", {}, page);
        await driver.ask("Page.navigate", { url: `${origin()}/first` }, page);
        await driver.event("Page.loadEventFired", ({ sessionId }) => sessionId === page);
        expect(await evaluate(driver, "document.querySelector('h1').textContent")).toBe("Hello driver");
        for (const [method, more] of [
          ["Runtime.enable", {}],
          ["SystemInfo.getInfo", {}],
          ["Browser.close", {}],
          ["Page.navigate", { url: "file:///etc/passwd" }],
        ] as const)
          expect(await codeOf(driver.ask(method, more)), method).toBe(REFUSED);
        expect(await codeOf(driver.ask("DOM.getDocument", {}, "another-lease"))).toBe(REFUSED);
        expect(await codeOf(driver.ask("Target.setAutoAttach", { autoAttach: true }, "another-lease"))).toBe(
          REFUSED,
        );

        const watching = await endpoint("observer");
        const observer = await connect(watching.wsUrl, watching.token);
        expect((await observer.ask("DOM.getDocument", { depth: 1 })).result?.root).toBeDefined();
        for (const method of ["Page.navigate", "Runtime.evaluate", "Network.setCookie"])
          expect(await codeOf(observer.ask(method, { url: origin(), expression: "1" })), method).toBe(
            REFUSED,
          );

        watching.gateway.close(WS_CLOSE_CODES.SCOPE_OR_REVOKED, "endpoint_closed");
        expect(await observer.closed).toBe(4403);
        await end();
        expect(await driver.closed).toBe(4410);
      },
      [origin()],
    );
  }, 30_000);

  test("a grant that ended gets nothing more, not even events", async () => {
    await withLease(async ({ control, endpoint }) => {
      let isEnded = false;
      const refusal = () => (isEnded ? { code: 4403, reason: "grant_revoked" } : undefined);
      const watching = await endpoint("observer", { refusal });
      const observer = await connect(watching.wsUrl, watching.token);
      await observer.ask("DOM.getDocument");
      isEnded = true;
      const told = observer.messages.length;
      await control.evaluateIsolated("window.location.hash = '#after'");
      expect(await observer.closed).toBe(4403);
      expect(observer.messages).toHaveLength(told);
    });
  }, 30_000);

  test("answers what is not a command, and keeps listening", async () => {
    await withLease(async ({ endpoint }) => {
      const owner = await endpoint("owner");
      const driver = await connect(owner.wsUrl, owner.token);
      for (const text of ["null", "[]", "7", '{"id":3}', "{broken"]) driver.raw(text);
      while (driver.messages.length < 5) await Bun.sleep(5);
      expect(driver.messages.map(({ id, error }) => [id, error?.code])).toEqual([
        [null, -32600],
        [null, -32600],
        [null, -32600],
        [3, -32600],
        [null, -32700],
      ]);
      expect((await driver.ask("DOM.getDocument")).result?.root).toBeDefined();
    });
  }, 30_000);

  test("holds a driver to its limits", async () => {
    await withLease(async ({ endpoint }) => {
      const owner = await endpoint("owner", { allowedDownloadDir: downloads });
      const driver = await connect(owner.wsUrl, owner.token);
      expect(
        (await driver.ask("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: "/etc" })).error,
      ).toBeUndefined();
      const slow = { expression: "new Promise((done) => setTimeout(done, 700))", awaitPromise: true };
      const flood = Array.from({ length: 6 * WIRE_LIMITS.MAX_CDP_IN_FLIGHT }, () =>
        driver.ask("Runtime.evaluate", slow),
      );
      const refusals = (await Promise.all(flood)).filter(({ error }) =>
        /Too many/.test(error?.message ?? ""),
      );
      expect(refusals.length).toBeGreaterThan(0);
      expect(refusals.length).toBeLessThan(flood.length);
      driver.raw("x".repeat(WIRE_LIMITS.MAX_CDP_FRAME_BYTES + 1));
      expect(await driver.closed).toBe(WS_CLOSE_CODES.BACKPRESSURE);
    });
  }, 40_000);

  test("shows only this lease's pages and never closes the last one", async () => {
    await withLease(
      async ({ control, endpoint }) => {
        const owner = await endpoint("owner", { allowRawRuntimeEnable: true });
        const driver = await connect(owner.wsUrl, owner.token);
        await driver.ask("Target.setDiscoverTargets", { discover: true });
        await driver.ask("Target.setAutoAttach", { autoAttach: true, flatten: true });
        const { result } = await driver.ask("Target.createTarget", { url: `${origin()}/second` });
        const targetId = String(result?.targetId);
        const isIt = ({ params }: { params?: Record<string, unknown> }) =>
          (params?.targetInfo as { targetId?: string } | undefined)?.targetId === targetId;
        await driver.event("Target.targetCreated", isIt);
        const attached = await driver.event("Target.attachedToTarget", isIt);
        expect((await control.listTabs()).find(({ active }) => active)?.targetId).toBe(targetId);
        const second = String(attached.params?.sessionId);
        const title = { expression: "document.title", returnByValue: true };
        const shown = async () => {
          const { result } = await driver.ask("Runtime.evaluate", title, second);
          return (result as { result: { value: string } }).result.value;
        };
        while ((await shown()) !== "/second") await Bun.sleep(20);

        const listed = async () =>
          ((await driver.ask("Target.getTargets")).result as { targetInfos: { targetId: string }[] })
            .targetInfos;
        const [first] = (await listed()).filter((target) => target.targetId !== targetId);
        if (!first) throw new Error("the first page is missing");
        await driver.ask("Target.activateTarget", { targetId: first.targetId });
        expect((await control.listTabs()).find(({ active }) => active)?.targetId).toBe(first.targetId);
        expect((await driver.ask("Target.closeTarget", { targetId })).result).toEqual({ success: true });
        await driver.event("Target.targetDestroyed", ({ params }) => params?.targetId === targetId);
        expect(await listed()).toHaveLength(1);
        expect(await codeOf(driver.ask("Target.closeTarget", { targetId: first.targetId }))).toBe(REFUSED);
        expect(await codeOf(driver.ask("Target.attachToTarget", { targetId: "another-lease" }))).toBe(
          REFUSED,
        );
        expect((await driver.ask("Runtime.enable")).error).toBeUndefined();
      },
      [origin()],
    );
  }, 40_000);

  test("a driver may cut the network off and restore it, beside a secret too", async () => {
    await withLease(
      async ({ control, endpoint }) => {
        const owner = await endpoint("owner");
        const driver = await connect(owner.wsUrl, owner.token);
        await control.navigate(origin());
        const all = { latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
        const offline = { ...all, offline: true };
        const state = `fetch("/").then(() => "sent", () => "failed").then((how) => how + " " + navigator.onLine)`;
        for (const hasSecret of [false, true]) {
          if (hasSecret) {
            // What Chrome refuses must not be asked again together with the rules of a secret.
            const refused = await driver.ask("Network.emulateNetworkConditions", { latency: "much" });
            expect(refused.error).toBeDefined();
            control.options.secretVault?.register("pw", "hunter2-secret", { allowedOrigins: [origin()] });
          }
          for (const [method, params] of [
            ["Network.emulateNetworkConditions", { ...all, offline: false }],
            ["Network.disable", {}],
          ] as const) {
            await driver.ask("Network.emulateNetworkConditions", offline);
            expect(await evaluate(driver, state)).toBe("failed false");
            await driver.ask(method, params);
            expect(await evaluate(driver, state), method).toBe("sent true");
          }
        }
        const matchedNetworkConditions = [{ ...offline, urlPattern: `${origin()}/no` }];
        await driver.ask("Network.emulateNetworkConditionsByRule", { matchedNetworkConditions });
        expect(await evaluate(driver, `fetch("/no").then(() => "sent", () => "failed")`)).toBe("failed");
        expect(await evaluate(driver, state)).toBe("sent true");
      },
      [origin()],
    );
  }, 30_000);

  test("a driver's pictures have no registered secret in them, of a page in the background either", async () => {
    await withLease(
      async ({ control, endpoint }) => {
        const owner = await endpoint("owner");
        const driver = await connect(owner.wsUrl, owner.token);
        await driver.ask("Target.setAutoAttach", { autoAttach: true, flatten: true });
        const url = `${origin()}/behind`;
        const { result } = await driver.ask("Target.createTarget", { url, background: true });
        const { params } = await driver.event(
          "Target.attachedToTarget",
          ({ params }) => (params?.targetInfo as { targetId?: string })?.targetId === result?.targetId,
        );
        const behind = String(params?.sessionId);
        await control.navigate(url);
        for (const sessionId of [undefined, behind]) {
          const title = { expression: "document.title", returnByValue: true };
          while (!JSON.stringify(await driver.ask("Runtime.evaluate", title, sessionId)).includes("/behind"))
            await Bun.sleep(20);
          const covered = await driver.ask("Page.captureScreenshot", {}, sessionId);
          const to = { sessionId: sessionId ?? control.sessionId, isForPerson: true };
          const { data } = await control.send<{ data: string }>("Page.captureScreenshot", {}, to);
          expect(covered.result?.data).toStartWith("iVBOR");
          expect(covered.result?.data).not.toBe(data);
          const jpeg = await driver.ask("Page.captureScreenshot", { format: "jpeg" }, sessionId);
          expect(jpeg.error).toMatchObject({ code: REFUSED, message: expect.stringMatching(/only a PNG/) });
        }
        const film = await driver.ask("Page.startScreencast", { format: "jpeg" });
        expect(film.error).toMatchObject({ code: REFUSED, message: expect.stringMatching(/PNG/) });
        // A person watching must not send the driver their pictures.
        const leave = await control.screencast.watch({ onFrame() {} });
        await control.navigate(`${origin()}/again`);
        await Bun.sleep(200);
        leave();
        expect(driver.messages.filter(({ method }) => method === "Page.screencastFrame")).toEqual([]);
      },
      [origin()],
      { greeting: "Hello driver" },
    );
  }, 40_000);
});
