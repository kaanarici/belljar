// Arm C host side: load the pinned extension and send each batch to its
// service worker as one Runtime.evaluate over the pipe.
import type { Pipe } from "./pipe.ts";

export async function cArm(pipe: Pipe, extDir: string) {
  const { id } = await pipe.send("Extensions.loadUnpacked", { path: extDir });
  let sw: string | undefined;
  for (let i = 0; i < 200 && !sw; i++) {
    const { targetInfos } = await pipe.send("Target.getTargets");
    const t = targetInfos.find((x: any) => x.type === "service_worker" && x.url.startsWith(`chrome-extension://${id}/`));
    if (t) sw = (await pipe.send("Target.attachToTarget", { targetId: t.targetId, flatten: true })).sessionId;
    else await Bun.sleep(25);
  }
  if (!sw) throw new Error("extension worker not found");
  for (let i = 0; i < 200; i++) {
    if (await pipe.evaluate("typeof globalThis.__bjRun === 'function'", sw)) break;
    await Bun.sleep(25);
  }
  let ib = 0;
  return {
    get ib() {
      return ib;
    },
    async run(batch: unknown[]) {
      const r = await pipe.evaluate(`__bjRun(${JSON.stringify(batch)})`, sw!);
      ib = r.ib;
      return r.res;
    },
  };
}
