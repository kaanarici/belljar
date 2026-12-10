// SPDX-License-Identifier: Apache-2.0
import { assert, type TortureScenario } from "../context.ts";

export const nestedIframeScenario: TortureScenario = {
  id: 2,
  name: "Nested iframe read & click",
  async run(ctx) {
    return ctx.withSession(
      {
        principalId: "eval-iframe",
        egressPolicy: { allowLoopbackOrigins: [ctx.cluster.primaryOrigin] },
      },
      async (session) => {
        await session.goto(`${ctx.cluster.primaryOrigin}/iframe`, { waitUntil: "load" });
        const snap = await session.snapshot();
        assert(
          snap.tree.includes("grandchild-payload-42"),
          "Snapshot must read text inside grandchild iframe",
        );
        const frameBtn = Object.values(snap.nodes).find(
          (n) => n.role === "button" && (n.framePath?.length ?? 0) >= 2,
        );
        assert(frameBtn, "Expected clickable button ref inside 2-level nested iframe");

        const batch = await session.run([
          { op: "click", target: frameBtn.ref },
          { op: "waitFor", text: "acked:42", timeoutMs: 3_000 },
          {
            op: "extract",
            schema: {
              parentAck: { selector: "#parent-ack" },
              grandchildState: { selector: "#grandchild-state" },
            },
          },
        ]);
        assert(
          batch.outcome === "ok" && batch.steps.every((s) => s.ok),
          `Batch failed: ${batch.detail ?? ""}`,
        );
        const extracted = batch.extracted?.step_2 as Record<string, string> | undefined;
        assert(extracted?.parentAck === "acked:42", `Unexpected parentAck: ${extracted?.parentAck}`);
        assert(
          extracted?.grandchildState === "acknowledged",
          `Unexpected grandchildState: ${extracted?.grandchildState}`,
        );
        return `frameDepth=${frameBtn.framePath?.length} ref=${frameBtn.ref} ack=acked:42`;
      },
    );
  },
};
