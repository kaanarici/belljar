// Arm A/B: the batch interpreter runs in the host; every frame op is one
// Runtime.evaluate over the CDP pipe into a per-frame isolated world.
import { runBatch } from "./batch.js";
import type { Pipe } from "./pipe.ts";

type Frame = { key: string; url: string; main: boolean };

export async function abArm(pipe: Pipe, pageSid: string, helperSrc: string) {
  const oopif = new Map<string, string>(); // frameId -> iframe target session
  const ctx = new Map<string, Promise<number>>();
  let cache: Frame[] | null = null;
  pipe.on((e) => {
    const m = e.method;
    if (m === "Target.attachedToTarget" && e.params.targetInfo.type === "iframe") {
      oopif.set(e.params.targetInfo.targetId, e.params.sessionId);
      void pipe.send("Page.enable", {}, e.params.sessionId);
      cache = null;
    } else if (m === "Target.detachedFromTarget") {
      for (const [k, s] of oopif) if (s === e.params.sessionId) (oopif.delete(k), ctx.delete(k));
      cache = null;
    } else if (m === "Page.frameNavigated") {
      if (!e.params.frame.parentId && e.sessionId === pageSid) ctx.clear();
      ctx.delete(e.params.frame.id);
      cache = null;
    } else if (m === "Page.frameAttached" || m === "Page.frameDetached") cache = null;
  });
  await pipe.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, pageSid);

  const sid = (key: string) => oopif.get(key) ?? pageSid;
  function context(key: string) {
    let p = ctx.get(key);
    if (!p) {
      p = (async () => {
        const w = await pipe.send("Page.createIsolatedWorld", { frameId: key, worldName: "bj" }, sid(key));
        await pipe.evaluate(helperSrc, sid(key), w.executionContextId);
        return w.executionContextId as number;
      })();
      ctx.set(key, p);
      p.catch(() => ctx.delete(key));
    }
    return p;
  }

  const t = {
    async frames(): Promise<Frame[]> {
      if (cache) return cache;
      const out: Frame[] = [];
      // A page's frame tree omits out-of-process iframes; walk each iframe target too.
      const sids = [pageSid, ...oopif.values()];
      const trees = await Promise.all(sids.map((s) => pipe.send("Page.getFrameTree", {}, s).catch(() => null)));
      const walk = (n: any, root: boolean) => {
        out.push({ key: n.frame.id, url: n.frame.url + (n.frame.urlFragment ?? ""), main: root });
        for (const c of n.childFrames ?? []) walk(c, false);
      };
      trees.forEach((t, i) => t && walk(t.frameTree, i === 0));
      cache = out;
      return out;
    },
    async call(key: string, ops: unknown[]) {
      const expr = `__bj.run(${JSON.stringify(ops)})`;
      for (let attempt = 0; ; attempt++) {
        try {
          return await pipe.evaluate(expr, sid(key), await context(key));
        } catch (err) {
          if (attempt >= 1 || !/context|frame/i.test(String(err))) throw err;
          ctx.delete(key);
        }
      }
    },
    armNav(key: string) {
      let committed = false;
      return pipe.waitFor((e) => {
        if (e.method === "Page.frameNavigated" && e.params.frame.id === key) committed = true;
        return committed && e.method === "Page.frameStoppedLoading" && e.params.frameId === key;
      });
    },
  };
  return { run: (batch: unknown[]) => runBatch(batch, t) };
}
