// SPDX-License-Identifier: Apache-2.0
import { assert, type TortureScenario } from "../context.ts";

export const diffOcclusionScenario: TortureScenario = {
  id: 15,
  name: "Myers diff perception (>=60% token cut), query projection & overlay occlusion",
  async run(ctx) {
    return ctx.withSession(
      {
        principalId: "eval-diff-occlusion",
        egressPolicy: { allowLoopbackOrigins: [ctx.cluster.primaryOrigin] },
      },
      async (session) => {
        await session.goto(`${ctx.cluster.primaryOrigin}/diff-and-overlay`, { waitUntil: "load" });
        const snapFull = await session.snapshot();
        assert(snapFull.diffMode === "full", `First snapshot must be full, got ${snapFull.diffMode}`);
        assert(
          snapFull.savedTokens === 0,
          `First full snapshot savedTokens must be 0, got ${snapFull.savedTokens}`,
        );
        assert(
          snapFull.estimatedTokens >= 200,
          `Expected rich dashboard tokens >= 200, got ${snapFull.estimatedTokens}`,
        );

        const upgradeNode = Object.values(snapFull.nodes).find(
          (n) => n.role === "button" && n.name === "Upgrade Plan",
        );
        const acceptNode = Object.values(snapFull.nodes).find(
          (n) => n.role === "button" && n.name === "Accept Cookies",
        );
        assert(upgradeNode && acceptNode, "Expected Upgrade Plan and Accept Cookies refs");

        // 1. Clicking occluded Upgrade Plan BEFORE dismissing cookie overlay MUST refuse with target_occluded!
        const occludedAttempt = await session.act({
          op: "click",
          target: upgradeNode.ref,
          snapshotId: snapFull.snapshotId,
        });
        assert(
          occludedAttempt.effect === "refused" && occludedAttempt.evidence.reason === "target_occluded",
          `Expected refused(target_occluded) behind cookie banner, got ${JSON.stringify(occludedAttempt)}`,
        );
        const statusBefore = await session.act({ op: "extract", selector: "#upgrade-status" });
        assert(
          statusBefore.value === "idle",
          `Occluded click mutated page state: ${String(statusBefore.value)}`,
        );

        // 2. Dismiss cookie overlay -> confirmed
        const dismissRes = await session.act({
          op: "click",
          target: acceptNode.ref,
          snapshotId: snapFull.snapshotId,
        });
        assert(
          dismissRes.effect === "confirmed" && dismissRes.evidence.domMutated === true,
          `Expected confirmed cookie dismissal, got ${JSON.stringify(dismissRes)}`,
        );

        // 3. Now click Upgrade Plan -> passes hit-test & confirms!
        const upgradeRes = await session.act({
          op: "click",
          target: upgradeNode.ref,
          snapshotId: snapFull.snapshotId,
        });
        assert(
          upgradeRes.effect === "confirmed" && upgradeRes.evidence.domMutated === true,
          `Expected confirmed Upgrade Plan click after dismissal, got ${JSON.stringify(upgradeRes)}`,
        );
        const statusAfter = await session.act({ op: "extract", selector: "#upgrade-status" });
        assert(statusAfter.value === "upgraded:1", `Unexpected upgrade status: ${String(statusAfter.value)}`);

        // 4. Incremental diff-mode snapshot -> Myers line diff with >= 60% token reduction!
        const snapDiff = await session.snapshot({ diff: true });
        assert(snapDiff.diffMode === "diff", `Expected diffMode="diff", got ${snapDiff.diffMode}`);
        assert(
          snapDiff.tree.includes("Pro ($79/mo)") || snapDiff.tree.includes("upgraded:1"),
          `Diff tree missing updated plan state: ${snapDiff.tree}`,
        );
        assert(
          snapDiff.tree.includes("- ") || snapDiff.tree.includes("~ ") || snapDiff.tree.includes("+ "),
          `Diff tree missing +/-/~ markers: ${snapDiff.tree}`,
        );
        const reductionPct = Number(
          (((snapFull.estimatedTokens - snapDiff.estimatedTokens) / snapFull.estimatedTokens) * 100).toFixed(
            1,
          ),
        );
        assert(
          reductionPct >= 60,
          `Expected >= 60% token reduction on incremental diff, got ${reductionPct}% (full=${snapFull.estimatedTokens}, diff=${snapDiff.estimatedTokens})`,
        );
        assert(snapDiff.savedTokens > 0, "Expected savedTokens > 0 in diff mode");

        // 5. resetDiff: true forces full snapshot cleanly
        const snapReset = await session.snapshot({ resetDiff: true });
        assert(
          snapReset.diffMode === "full" && snapReset.savedTokens === 0,
          "resetDiff must return full tree",
        );

        // 6. Query projection filters to matching lines + ancestors + bounded descendants with real token savings
        const snapQuery = await session.snapshot({ query: "Upgrade Plan", diff: false });
        assert(snapQuery.diffMode === "full", "Explicit diff:false query snapshot must report diffMode=full");
        assert(
          snapQuery.tree.includes("Upgrade Plan") && snapQuery.tree.includes("Pricing Controls"),
          `Query snapshot missing target or ancestor: ${snapQuery.tree}`,
        );
        assert(!snapQuery.tree.includes("worker-node-25"), "Query snapshot leaked unrelated fleet rows");
        assert(
          snapQuery.estimatedTokens < snapReset.estimatedTokens * 0.4 && snapQuery.savedTokens > 0,
          `Query projection did not materially reduce tokens (query=${snapQuery.estimatedTokens}, full=${snapReset.estimatedTokens})`,
        );

        return `fullTok=${snapFull.estimatedTokens} diffTok=${snapDiff.estimatedTokens} cut=${reductionPct}% queryTok=${snapQuery.estimatedTokens} occludedRefused=true`;
      },
    );
  },
};
