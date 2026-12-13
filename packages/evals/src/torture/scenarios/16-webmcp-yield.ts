// SPDX-License-Identifier: Apache-2.0
import { assert, type TortureScenario } from "../context.ts";

export const webMcpYieldScenario: TortureScenario = {
  id: 16,
  name: "Passive WebMCP discovery, ApiSpec tool export & human-activity yield",
  async run(ctx) {
    return ctx.withSession(
      {
        principalId: "eval-webmcp-yield",
        egressPolicy: { allowLoopbackOrigins: [ctx.cluster.primaryOrigin] },
      },
      async (session) => {
        await session.goto(`${ctx.cluster.primaryOrigin}/webmcp-and-handoff`, { waitUntil: "load" });
        const loaded = await session.run([
          { op: "waitFor", text: "loaded:checkout-api:healthy", timeoutMs: 3_000 },
        ]);
        assert(loaded.ok, "Checkout API did not load");

        // 1. Passive WebMCP discovery on snapshot() with zero main-world globals injected
        const snap = await session.snapshot();
        const formTool = snap.webMcpTools.find((t) => t.name === "create_deployment");
        assert(formTool, `Missing declarative WebMCP form tool: ${JSON.stringify(snap.webMcpTools)}`);
        assert(formTool.source === "declarative_form", `Unexpected tool source: ${formTool.source}`);
        assert(
          formTool.description.includes("Deploy a service revision"),
          `Unexpected tool description: ${formTool.description}`,
        );
        assert(
          formTool.inputSchema.properties?.service?.type === "string" &&
            formTool.inputSchema.properties?.replicas?.type === "number" &&
            formTool.inputSchema.properties?.canary?.type === "boolean" &&
            formTool.inputSchema.properties?.region?.enum?.includes("us-east-1") &&
            formTool.inputSchema.properties?.region?.enum?.includes("eu-west-1"),
          `Unexpected WebMCP form inputSchema: ${JSON.stringify(formTool.inputSchema)}`,
        );
        assert(
          formTool.inputSchema.required?.includes("service") &&
            formTool.inputSchema.required?.includes("replicas"),
          `Missing required fields in WebMCP form schema: ${JSON.stringify(formTool.inputSchema.required)}`,
        );
        assert(
          !("csrf_internal" in (formTool.inputSchema.properties ?? {})),
          "Hidden CSRF input should not be exposed as a WebMCP parameter",
        );

        // 2. Graduated-determinism ApiSpec -> toWebMcpTools() unified schema projection
        const apiSpec = await session.exportApiSpec();
        assert(typeof apiSpec.toWebMcpTools === "function", "ExportedApiSpec must expose toWebMcpTools()");
        const exportedTools = apiSpec.toWebMcpTools();
        const deployGetTool = exportedTools.find((t) =>
          t.action?.includes("/api/deployments/{deploymentId}"),
        );
        assert(deployGetTool, `Missing exported API WebMCP tool: ${JSON.stringify(exportedTools)}`);
        assert(deployGetTool.source === "exported_api", `Unexpected source: ${deployGetTool.source}`);
        assert(deployGetTool.readOnlyHint === true, "GET endpoint must set readOnlyHint=true");
        assert(
          deployGetTool.inputSchema.properties?.deploymentId?.type === "string" &&
            deployGetTool.inputSchema.required?.includes("deploymentId") &&
            deployGetTool.inputSchema.properties?.env?.type === "string",
          `Unexpected exported API inputSchema: ${JSON.stringify(deployGetTool.inputSchema)}`,
        );

        // A live viewer can interrupt an agent mid-action. Exclusive review instead blocks entry.
        const armRes = await session.act({ op: "click", target: "#handoff-arm-btn" });
        assert(
          armRes.effect === "confirmed",
          `Expected handoff gate arm click to succeed, got ${JSON.stringify(armRes)}`,
        );

        const click = { op: "click", target: "#handoff-target-btn" } as const;
        const live = await session.openLiveView({ mode: "interactive", ttlMs: 20_000 });
        const move = async (view: { inputUrl: string; token: string }) => {
          const res = await fetch(view.inputUrl, {
            method: "POST",
            headers: { authorization: `Bearer ${view.token}`, "content-type": "application/json" },
            body: JSON.stringify({ type: "move", x: 120, y: 120 }),
          });
          assert(res.ok, `Human input failed: ${res.status}`);
          return ((await res.json()) as { humanInteractionSeq: number }).humanInteractionSeq;
        };
        const start = session.humanInteractionSeq;
        assert(start === 0, "Unexpected input before live review");
        try {
          const inFlight = session.act(click);
          const queued = session.act(click, { expectedHumanInteractionSeq: start });
          await Bun.sleep(25);
          assert((await move(live)) === 1, "Live input was not recorded exactly once");
          for (const result of await Promise.all([inFlight, queued])) {
            assert(
              result.effect === "refused" && result.evidence.reason === "human_activity_yield",
              `Expected human_activity_yield, got ${JSON.stringify(result)}`,
            );
          }
        } finally {
          await live.close();
        }

        const handoff = await session.openHandoffEndpoint({ reason: "manual", ttlMs: 20_000 });
        const authHeaders = { authorization: `Bearer ${handoff.token}` };
        assert(handoff.humanInteractionSeq === 0, "New handoff must start at zero");
        assert((await move(handoff)) === 1, "Expected one input during exclusive review");
        const blocked = await session.act(click);
        assert(
          blocked.effect === "refused" && blocked.evidence.reason === "controller_busy",
          "Agent ran during exclusive review",
        );
        const before = await session.snapshot({ readOnly: true });
        assert(before.tree.includes('text "0"'), "Click count changed during review");

        // Resume handoff -> human hands back control -> agent action succeeds cleanly!
        const resumeRes = await fetch(handoff.resumeUrl, {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: "{}",
        });
        assert(resumeRes.status === 200, `Handoff resume failed: ${resumeRes.status}`);
        await handoff.waitForResolution();
        assert(
          Number(handoff.humanInteractionSeq) === 1 && session.humanInteractionSeq === start + 2,
          `Expected session.humanInteractionSeq === 2 after resume without double-counting, got ${session.humanInteractionSeq}`,
        );

        const count = await session.act({ op: "extract", selector: "#handoff-click-count" });
        assert(count.value === "0", "Agent click escaped the review boundary");
        const afterResume = await session.act(click);
        assert(
          afterResume.effect === "confirmed" && afterResume.evidence.domMutated === true,
          `Expected agent action to succeed after handoff resume, got ${JSON.stringify(afterResume)}`,
        );
        const clicksAfterResume = await session.act({ op: "extract", selector: "#handoff-click-count" });
        assert(
          clicksAfterResume.value === "1",
          `Expected click count 1 after resume, got ${String(clicksAfterResume.value)}`,
        );

        return `formTools=${snap.webMcpTools.length} apiTools=${exportedTools.length} humanSeq=${session.humanInteractionSeq} yield+resume=ok`;
      },
    );
  },
};
