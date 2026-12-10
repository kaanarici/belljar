// SPDX-License-Identifier: Apache-2.0
import type { ExportedApiSpec } from "@belljar/contracts";
import { replayApiEndpoint } from "@belljar/sdk";
import { SPA_CATALOG_DETAILS, SPA_CATALOG_ITEMS } from "../../fixtures.ts";
import { assert, type TortureScenario } from "../context.ts";

export const graduatedDeterminismScenario: TortureScenario = {
  id: 5,
  name: "Graduated Determinism SPA -> exportApiSpec -> HTTP replay",
  async run(ctx) {
    let exportedSpec: ExportedApiSpec | undefined;
    let uiRenderedDetail = "";
    await ctx.withSession(
      {
        principalId: "eval-graduated-determinism",
        egressPolicy: { allowLoopbackOrigins: [ctx.cluster.primaryOrigin] },
      },
      async (session) => {
        await session.goto(`${ctx.cluster.primaryOrigin}/spa`, { waitUntil: "load" });
        await session.run([
          { op: "waitFor", selector: 'button[data-item-id="101"]', timeoutMs: 3_000 },
          { op: "click", target: 'button[data-item-id="101"]' },
          { op: "waitFor", text: "us-east-1", timeoutMs: 3_000 },
          { op: "extract", selector: "#detail-panel" },
        ]);
        const detailExtract = await session.run([{ op: "extract", selector: "#detail-panel" }]);
        uiRenderedDetail = String(detailExtract.extracted?.step_0 ?? "");
        exportedSpec = await session.exportApiSpec();
      },
    );

    // Browser is now CLOSED! Replay exported endpoints via plain HTTP fetch with zero browser!
    assert(exportedSpec, "Expected exported API spec");
    const listEp = exportedSpec.endpoints.find(
      (ep) => ep.method === "GET" && ep.urlTemplate.endsWith("/api/catalog"),
    );
    const detailEp = exportedSpec.endpoints.find(
      (ep) => ep.method === "GET" && ep.urlTemplate.includes("/api/catalog/{catalogId}"),
    );
    assert(
      listEp,
      `Missing /api/catalog endpoint in exported spec: ${JSON.stringify(exportedSpec.endpoints)}`,
    );
    assert(detailEp, `Missing templated /api/catalog/{catalogId} endpoint in exported spec`);
    assert(
      listEp.authRequired === false && detailEp.authRequired === false,
      "Public catalog endpoints must have authRequired=false",
    );

    const egressPolicy = { allowLoopbackOrigins: [ctx.cluster.primaryOrigin] };
    const replayedList = await replayApiEndpoint<{
      category: string;
      count: number;
      items: typeof SPA_CATALOG_ITEMS;
    }>(listEp, { egressPolicy });
    const replayedDetail = await replayApiEndpoint<(typeof SPA_CATALOG_DETAILS)[101]>(detailEp, {
      params: { catalogId: "101" },
      egressPolicy,
    });
    const replayedDetail102 = await replayApiEndpoint<(typeof SPA_CATALOG_DETAILS)[102]>(detailEp, {
      params: { catalogId: "102" },
      egressPolicy,
    });

    assert(
      replayedList.ok && JSON.stringify(replayedList.body.items) === JSON.stringify(SPA_CATALOG_ITEMS),
      "Replayed catalog mismatch",
    );
    assert(
      replayedDetail.ok && JSON.stringify(replayedDetail.body) === JSON.stringify(SPA_CATALOG_DETAILS[101]),
      "Replayed detail 101 mismatch",
    );
    assert(
      replayedDetail102.ok &&
        JSON.stringify(replayedDetail102.body) === JSON.stringify(SPA_CATALOG_DETAILS[102]),
      "Replayed parameterized detail 102 mismatch",
    );
    assert(
      uiRenderedDetail.includes(replayedDetail.body.name),
      "UI detail does not match HTTP replayed detail",
    );
    return `endpoints=${exportedSpec.endpoints.length} replayMs=${replayedList.durationMs}/${replayedDetail.durationMs} deepEqual=true`;
  },
};
