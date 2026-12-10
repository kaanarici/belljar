// SPDX-License-Identifier: Apache-2.0
import { assert, type TortureScenario } from "../context.ts";

export const rerenderReceiptsScenario: TortureScenario = {
  id: 14,
  name: "Re-render ref survival, stale/ambiguous refusal & evidence-backed receipts",
  async run(ctx) {
    return ctx.withSession(
      {
        principalId: "eval-rerender-receipts",
        egressPolicy: { allowLoopbackOrigins: [ctx.cluster.primaryOrigin] },
      },
      async (session) => {
        await session.goto(`${ctx.cluster.primaryOrigin}/rerender-reliability`, { waitUntil: "load" });
        const snap1 = await session.snapshot();
        assert(snap1.snapshotId === 1, `Expected monotonic snapshotId=1, got ${snap1.snapshotId}`);

        const emailNode = Object.values(snap1.nodes).find((n) => n.role === "textbox");
        const checkboxNode = Object.values(snap1.nodes).find((n) => n.role === "checkbox");
        const saveNode = Object.values(snap1.nodes).find(
          (n) => n.role === "button" && n.name === "Save Profile",
        );
        const rerenderNode = Object.values(snap1.nodes).find(
          (n) => n.role === "button" && n.name === "Force Re-render",
        );
        const dupNode = Object.values(snap1.nodes).find(
          (n) => n.role === "button" && n.name === "Spawn Duplicate Button",
        );
        const removeNode = Object.values(snap1.nodes).find(
          (n) => n.role === "button" && n.name === "Remove Save Button",
        );
        assert(
          emailNode && checkboxNode && saveNode && rerenderNode && dupNode && removeNode,
          "Missing expected interactive refs on /rerender-reliability",
        );
        assert(
          saveNode.signature === "button::Save Profile::0",
          `Unexpected structural signature: ${String(saveNode.signature)}`,
        );

        // 1. Phantom submit (HTML5 required field empty -> blocked client-side -> zero state change -> suspected_noop!)
        const phantomRes = await session.act({
          op: "click",
          target: saveNode.ref,
          snapshotId: snap1.snapshotId,
        });
        assert(
          phantomRes.effect === "suspected_noop",
          `Expected suspected_noop on client-validation-blocked submit, got ${phantomRes.effect} (${JSON.stringify(phantomRes.evidence)})`,
        );
        assert(phantomRes.evidence.domMutated === false, "Phantom submit must report domMutated=false");
        assert(phantomRes.evidence.urlChanged === false, "Phantom submit must report urlChanged=false");
        assert(
          session.isNetworkDomainEnabled === false,
          "CDP Network domain must be OFF when idle after action settle",
        );

        // 2. Fill email + flip checkbox -> confirmed with valueReadback & checkedFlipped evidence
        const fillRes = await session.act({
          op: "fill",
          target: emailNode.ref,
          value: "user@example.test",
          snapshotId: snap1.snapshotId,
        });
        assert(
          fillRes.effect === "confirmed" && fillRes.evidence.valueReadback === "user@example.test",
          `Expected confirmed fill with valueReadback, got ${JSON.stringify(fillRes)}`,
        );

        const checkRes = await session.act({
          op: "click",
          target: checkboxNode.ref,
          snapshotId: snap1.snapshotId,
        });
        assert(
          checkRes.effect === "confirmed" && checkRes.evidence.checkedFlipped === true,
          `Expected confirmed checkbox click with checkedFlipped=true, got ${JSON.stringify(checkRes)}`,
        );

        // 3. Trigger framework full subtree re-render (replaces <form> DOM nodes cleanly with same role/name)
        const rerenderRes = await session.act({
          op: "click",
          target: rerenderNode.ref,
          snapshotId: snap1.snapshotId,
        });
        assert(rerenderRes.effect === "confirmed", "Force Re-render click must be confirmed");

        // 4. Act on original saveNode.ref WITHOUT taking a new snapshot -> survives re-render via structural signature!
        const realSubmit = await session.act({
          op: "click",
          target: saveNode.ref,
          snapshotId: snap1.snapshotId,
        });
        assert(
          realSubmit.effect === "confirmed" && realSubmit.evidence.domMutated === true,
          `Expected confirmed real submit after re-render, got ${JSON.stringify(realSubmit)}`,
        );
        assert(
          realSubmit.rerenderSurvived === true,
          "Expected rerenderSurvived=true when clicking replaced DOM node via structural signature",
        );
        const statusExtract = await session.act({ op: "extract", selector: "#profile-status" });
        assert(
          statusExtract.value === "saved:user@example.test:agree=true:gen=2",
          `Unexpected saved profile status: ${String(statusExtract.value)}`,
        );

        // 5. Monotonic snapshotId + stale snapshotId refusal
        const snap2 = await session.snapshot({ diff: false });
        assert(
          snap2.snapshotId === snap1.snapshotId + 1,
          `Expected monotonic snapshotId ${snap1.snapshotId + 1}, got ${snap2.snapshotId}`,
        );
        const staleRefusal = await session.act({
          op: "click",
          target: saveNode.ref,
          snapshotId: snap1.snapshotId,
        });
        assert(
          staleRefusal.effect === "refused" && staleRefusal.evidence.reason === "stale_snapshot",
          `Expected refused(stale_snapshot), got ${JSON.stringify(staleRefusal)}`,
        );

        // 6. Ambiguous re-render count mismatch (1 Save Profile -> 2 Save Profile buttons) MUST refuse with ambiguous_ref
        const snap2Save = Object.values(snap2.nodes).find(
          (n) => n.role === "button" && n.name === "Save Profile",
        );
        const snap2Dup = Object.values(snap2.nodes).find(
          (n) => n.role === "button" && n.name === "Spawn Duplicate Button",
        );
        if (!snap2Save || !snap2Dup) {
          throw new Error("Expected Save Profile and Spawn Duplicate Button in snap2");
        }
        await session.act({ op: "click", target: snap2Dup.ref, snapshotId: snap2.snapshotId });
        const ambiguousRefusal = await session.act({
          op: "click",
          target: snap2Save.ref,
          snapshotId: snap2.snapshotId,
        });
        assert(
          ambiguousRefusal.effect === "refused" && ambiguousRefusal.evidence.reason === "ambiguous_ref",
          `Expected refused(ambiguous_ref) on count mismatch, got ${JSON.stringify(ambiguousRefusal)}`,
        );

        // 7. Completely detached node with 0 replacements MUST refuse with node_detached
        const snap3 = await session.snapshot({ diff: false });
        const snap3Save = Object.values(snap3.nodes).find(
          (n) => n.role === "button" && n.name === "Save Profile",
        );
        const snap3Remove = Object.values(snap3.nodes).find(
          (n) => n.role === "button" && n.name === "Remove Save Button",
        );
        if (!snap3Save || !snap3Remove) {
          throw new Error("Expected Save Profile and Remove Save Button in snap3");
        }
        await session.act({ op: "click", target: snap3Remove.ref, snapshotId: snap3.snapshotId });
        const detachedRefusal = await session.act({
          op: "click",
          target: snap3Save.ref,
          snapshotId: snap3.snapshotId,
        });
        assert(
          detachedRefusal.effect === "refused" && detachedRefusal.evidence.reason === "node_detached",
          `Expected refused(node_detached) when node removed, got ${JSON.stringify(detachedRefusal)}`,
        );

        return `snapIds=1..3 rerenderSurvived=true phantom=suspected_noop stale+ambiguous+detached=refused netIdleOff=true`;
      },
    );
  },
};
