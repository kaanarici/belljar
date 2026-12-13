// SPDX-License-Identifier: Apache-2.0
import { VIRTUAL_TOTAL_ITEMS } from "../../fixture-apps.ts";
import { assert, type TortureScenario } from "../context.ts";

export const virtualScrollScenario: TortureScenario = {
  id: 3,
  name: "Virtualized infinite scroll collection",
  async run(ctx) {
    return ctx.withSession(
      {
        principalId: "eval-virtual-scroll",
        egressPolicy: { allowLoopbackOrigins: [ctx.cluster.primaryOrigin] },
      },
      async (session) => {
        await session.goto(`${ctx.cluster.primaryOrigin}/virtual-list`, { waitUntil: "load" });
        await session.run([{ op: "waitFor", selector: ".vrow", timeoutMs: 3_000 }]);

        const collected = new Map<string, string>();
        let maxDomWindowSize = 0;
        let scrollTop = 0;

        for (let iter = 0; iter < 40; iter++) {
          const batch = await session.run(
            [
              { op: "scroll", target: "#viewport", y: scrollTop },
              { op: "waitFor", networkIdle: true, idleMs: 25, timeoutMs: 3_000 },
              {
                op: "eval",
                fn: `() => {
                  const rows = Array.from(document.querySelectorAll(".vrow")).map((el) => ({
                    id: el.dataset.itemId || "",
                    text: (el.textContent || "").trim(),
                  }));
                  const vp = document.querySelector("#viewport");
                  return {
                    rows,
                    loaded: Number(document.querySelector("#loaded-count")?.textContent || "0"),
                    scrollTop: vp.scrollTop,
                    scrollHeight: vp.scrollHeight,
                    clientHeight: vp.clientHeight,
                  };
                }`,
              },
            ],
            { settle: false },
          );
          assert(
            batch.outcome === "ok" && batch.steps.every((s) => s.ok),
            `Scroll batch failed: ${batch.detail ?? ""}`,
          );
          const data = batch.steps[2]?.value as {
            rows: Array<{ id: string; text: string }>;
            loaded: number;
            scrollTop: number;
            scrollHeight: number;
            clientHeight: number;
          };
          maxDomWindowSize = Math.max(maxDomWindowSize, data.rows.length);
          for (const row of data.rows) {
            if (row.id) collected.set(row.id, row.text);
          }

          if (collected.size >= VIRTUAL_TOTAL_ITEMS) break;
          const nextTop = scrollTop + 210;
          if (nextTop >= data.scrollHeight && data.loaded >= VIRTUAL_TOTAL_ITEMS) {
            scrollTop = Math.max(0, data.scrollHeight - data.clientHeight);
          } else {
            scrollTop = nextTop;
          }
        }

        assert(
          collected.size === VIRTUAL_TOTAL_ITEMS,
          `Expected ${VIRTUAL_TOTAL_ITEMS} unique virtual items, collected ${collected.size}`,
        );
        assert(maxDomWindowSize < 30, `List must be virtualized (saw ${maxDomWindowSize} DOM rows)`);
        assert(collected.has("item-001") && collected.has("item-120"), "Missing boundary virtual items");
        return `collected=${collected.size}/${VIRTUAL_TOTAL_ITEMS} maxDomRows=${maxDomWindowSize}`;
      },
    );
  },
};
