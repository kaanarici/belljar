// SPDX-License-Identifier: Apache-2.0
import { assert, type TortureScenario } from "../context.ts";

export const shadowDomScenario: TortureScenario = {
  id: 1,
  name: "Nested Shadow DOM & Web Components",
  async run(ctx) {
    return ctx.withSession(
      {
        principalId: "eval-shadow",
        egressPolicy: { allowLoopbackOrigins: [ctx.cluster.primaryOrigin] },
      },
      async (session) => {
        await session.goto(`${ctx.cluster.primaryOrigin}/shadow`, { waitUntil: "load" });
        const snap = await session.snapshot();
        const inputNode = Object.values(snap.nodes).find(
          (n) => n.role === "textbox" && (n.shadowDepth ?? 0) >= 2,
        );
        const buttonNode = Object.values(snap.nodes).find(
          (n) => n.role === "button" && (n.shadowDepth ?? 0) >= 2,
        );
        assert(inputNode, "Expected textbox ref inside nested open Shadow DOM (depth >= 2)");
        assert(buttonNode, "Expected button ref inside nested open Shadow DOM (depth >= 2)");

        const batch = await session.run([
          { op: "fill", target: inputNode.ref, value: "shadow-ok-7" },
          { op: "click", target: buttonNode.ref },
          {
            op: "extract",
            schema: {
              shadowStatus: { selector: "#shadow-status" },
              outerSummary: { selector: "#outer-summary" },
              hostLog: { selector: "#host-log" },
            },
          },
        ]);
        assert(
          batch.outcome === "ok" && batch.steps.every((s) => s.ok),
          `Batch failed: ${batch.detail ?? ""}`,
        );
        const extracted = batch.extracted?.step_2 as Record<string, string> | undefined;
        assert(
          extracted?.shadowStatus === "confirmed:shadow-ok-7",
          `Unexpected shadowStatus: ${extracted?.shadowStatus}`,
        );
        assert(
          extracted?.outerSummary === "count:1:shadow-ok-7",
          `Unexpected outerSummary: ${extracted?.outerSummary}`,
        );
        assert(
          extracted?.hostLog === "host-received:shadow-ok-7",
          `Unexpected hostLog: ${extracted?.hostLog}`,
        );
        return `depth=${inputNode.shadowDepth} refs=${inputNode.ref},${buttonNode.ref} snapshotMs=${snap.snapshotMs}`;
      },
    );
  },
};
