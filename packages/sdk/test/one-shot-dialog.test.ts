import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { ActionRefusalError, type BelljarBrowser, type BrowserSession, createBrowser } from "../src/index.ts";

const DANGER = `<!doctype html><html><head><title>Danger</title></head><body>
  <button id="d" type="button" onclick="if (confirm('Delete all 12 items?')) { fetch('/delete', { method: 'POST' }) }">Delete all</button>
  </body></html>`;

/** Every denial before the runtime runs an action must expire exactly the one-shot accept it found armed. */
describe("one-shot dialog consent never outlives a denied action (real Chrome)", () => {
  let server: http.Server;
  let origin: string;
  let browser: BelljarBrowser;
  let deletes = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.method === "POST") {
        deletes += 1;
        res.end("ok");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(DANGER);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 2 });
  });

  afterAll(async () => {
    await browser.close();
    await new Promise((r) => server.close(r));
  });

  const open = async (): Promise<BrowserSession> => {
    const session = await browser.open({ allow: [origin] });
    await session.goto(`${origin}/`);
    return session;
  };

  /** Clicks Delete and returns how its confirm() was answered. */
  const deleteAnswer = async (session: BrowserSession): Promise<string[] | undefined> => {
    const receipt = await session.act({ op: "click", target: "#d" });
    return receipt.dialogs?.map((d) => d.handledAction);
  };

  test("beforeAction deny or fault on act() and run() expires one-shot accept, not later policies", async () => {
    await using session = await open();
    let hold: Promise<void> | undefined;
    session.use({
      beforeAction: async (ctx) => {
        if (ctx.step.op === "extract") throw new Error("hook fault");
        if (ctx.step.op !== "eval") return;
        await hold;
        return ctx.deny("no eval");
      },
    });
    const refused = (pending: Promise<unknown>) => expect(pending).rejects.toBeInstanceOf(ActionRefusalError);
    const denials: Array<() => unknown> = [
      () => session.act({ op: "eval", fn: "() => 1" }),
      () => refused(session.act({ op: "eval", fn: "() => 1" }, { throwOnRefusal: true })),
      () => session.act({ op: "extract", selector: "body" }),
      () => session.run([{ op: "eval", fn: "() => 1" }]),
      () => refused(session.run([{ op: "extract", selector: "body" }], { throwOnRefusal: true })),
    ];
    for (const deny of denials) {
      await session.setDialogPolicy({ accept: true, once: true });
      await deny();
      expect(session.armedOneShotDialogGen()).toBeNull();
      expect(await deleteAnswer(session)).toEqual(["dismissed"]);
    }

    await session.setDialogPolicy({ accept: true });
    expect((await session.act({ op: "eval", fn: "() => 1" })).evidence.reason).toBe("hook_denied");
    expect(await deleteAnswer(session)).toEqual(["accepted"]);

    // A newer one-shot accept armed while the denied action's hook ran stays armed for the next action.
    await session.setDialogPolicy({ accept: true, once: true });
    const gate = Promise.withResolvers<void>();
    hold = gate.promise;
    const denied = session.act({ op: "eval", fn: "() => 1" });
    await session.setDialogPolicy({ accept: true, once: true });
    gate.resolve();
    expect((await denied).evidence.reason).toBe("hook_denied");
    expect(session.armedOneShotDialogGen()).not.toBeNull();
    expect(await deleteAnswer(session)).toEqual(["accepted"]);
    expect(await deleteAnswer(session)).toEqual(["dismissed"]);
    // Only the two accepted confirms may ever reach the server.
    for (let i = 0; i < 40 && deletes < 2; i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 200));
    expect(deletes).toBe(2);
  });

  test("an exclusive controller refusal expires one-shot accept", async () => {
    await using session = await open();
    const controller = await session.attach({ mode: "exclusive" });
    await session.setDialogPolicy({ accept: true, once: true });
    expect((await session.act({ op: "click", target: "#d" })).evidence.reason).toBe("controller_busy");
    await session.setDialogPolicy({ accept: true, once: true });
    expect((await session.run([{ op: "click", target: "#d" }])).evidence?.reason).toBe("controller_busy");
    expect(session.armedOneShotDialogGen()).toBeNull();
    await controller.release();
    const before = deletes;
    expect(await deleteAnswer(session)).toEqual(["dismissed"]);
    expect(deletes).toBe(before);
  });
});
