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
        await session.run([{ op: "waitFor", text: "loaded:checkout-api:healthy", timeoutMs: 3_000 }]);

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

        // 3. Human-activity yield during active handoff (in-flight AND queued agent actions yield instead of fighting human)
        // Arm gate so #handoff-target-btn stays disabled until human mousemove arrives (2s safety fallback),
        // ensuring the in-flight click is deterministically waiting on actionability regardless of CPU speed.
        const armRes = await session.act({ op: "click", target: "#handoff-arm-btn" });
        assert(
          armRes.effect === "confirmed",
          `Expected handoff gate arm click to succeed, got ${JSON.stringify(armRes)}`,
        );

        const handoff = await session.openHandoffEndpoint({
          reason: "manual",
          ttlMs: 20_000,
        });
        const authHeaders = { authorization: `Bearer ${handoff.token}` };
        const initialHandoffSeq = handoff.humanInteractionSeq;
        const initialSessionSeq = session.humanInteractionSeq;
        assert(initialHandoffSeq === 0 && initialSessionSeq === 0, "Initial seq must be 0");

        // Launch in-flight agent click while #handoff-target-btn is gated; human mousemove unblocks the button
        // and advances humanInteractionSeq before the 32ms stability check completes, forcing deterministic yield.
        const inFlightAct = session.act({ op: "click", target: "#handoff-target-btn" });
        await new Promise((resolve) => setTimeout(resolve, 25));
        const humanInputRes = await fetch(handoff.inputUrl, {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify({ type: "move", x: 120, y: 120 }),
        });
        assert(humanInputRes.status === 200, `Human input failed: ${humanInputRes.status}`);
        const inputJson = (await humanInputRes.json()) as { ok: boolean; humanInteractionSeq: number };
        assert(
          inputJson.humanInteractionSeq === 1,
          `Expected humanInteractionSeq=1, got ${inputJson.humanInteractionSeq}`,
        );
        assert(
          handoff.humanInteractionSeq === 1 && session.humanInteractionSeq === 1,
          "Session humanInteractionSeq out of sync",
        );

        const inFlightResult = await inFlightAct;
        assert(
          inFlightResult.effect === "refused" && inFlightResult.evidence.reason === "human_activity_yield",
          `Expected in-flight agent action to yield with human_activity_yield, got ${JSON.stringify(inFlightResult)}`,
        );

        // Subsequent queued agent action during active handoff MUST also yield cleanly
        const queuedResult = await session.act({ op: "click", target: "#handoff-target-btn" });
        assert(
          queuedResult.effect === "refused" && queuedResult.evidence.reason === "human_activity_yield",
          `Expected queued agent action to yield with human_activity_yield, got ${JSON.stringify(queuedResult)}`,
        );

        const clicksDuringHandoff = await session.act({ op: "extract", selector: "#handoff-click-count" });
        assert(
          clicksDuringHandoff.value === "0",
          `Agent clicked button despite human yield! count=${String(clicksDuringHandoff.value)}`,
        );

        // Resume handoff -> human hands back control -> agent action succeeds cleanly!
        const resumeRes = await fetch(handoff.resumeUrl, {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: "{}",
        });
        assert(resumeRes.status === 200, `Handoff resume failed: ${resumeRes.status}`);
        await handoff.waitForResolution();
        assert(
          handoff.humanInteractionSeq === 1 && session.humanInteractionSeq === 1,
          `Expected session.humanInteractionSeq === 1 after resume without double-counting, got ${session.humanInteractionSeq}`,
        );

        const afterResume = await session.act({ op: "click", target: "#handoff-target-btn" });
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
