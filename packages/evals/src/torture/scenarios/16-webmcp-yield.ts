// SPDX-License-Identifier: Apache-2.0
import type { BrowserSession } from "@belljar/sdk";
import { assert, type TortureScenario } from "../context.ts";

async function postHumanMove(view: { inputUrl: string; token: string }): Promise<Response> {
  return fetch(view.inputUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${view.token}`, "content-type": "application/json" },
    body: JSON.stringify({ type: "move", x: 120, y: 120 }),
  });
}

async function moveHuman(view: { inputUrl: string; token: string }): Promise<number> {
  const res = await postHumanMove(view);
  assert(res.ok, `Human input failed: ${res.status}`);
  return ((await res.json()) as { humanInteractionSeq: number }).humanInteractionSeq;
}

async function verifyLiveYieldAndHandoff(session: BrowserSession): Promise<void> {
  // Single-writer gate blocks concurrent live input mid-act; once idle, human input opens an opaque interval
  // that refuses automation until a reviewed resume, and stale expectedHumanInteractionSeq still yields.
  const armRes = await session.act({ op: "click", target: "#handoff-arm-btn" });
  assert(
    armRes.effect === "confirmed",
    `Expected handoff gate arm click to succeed, got ${JSON.stringify(armRes)}`,
  );

  const click = { op: "click", target: "#handoff-target-btn" } as const;
  const live = await session.openLiveView({ mode: "interactive", ttlMs: 20_000 });
  const start = session.humanInteractionSeq;
  assert(start === 0, "Unexpected input before live review");
  let inFlight: ReturnType<BrowserSession["act"]> | undefined;
  try {
    inFlight = session.act({ ...click, timeoutMs: 120 });
    await Bun.sleep(25);
    const contended = await postHumanMove(live);
    const contendedBody = (await contended.json()) as { reason?: string };
    assert(
      contended.status === 409 && contendedBody.reason === "controller_busy",
      `Expected 409 controller_busy while automation holds turn, got ${contended.status} ${JSON.stringify(contendedBody)}`,
    );
    const inFlightRes = await inFlight;
    assert(
      inFlightRes.effect === "refused" && inFlightRes.evidence.reason === "target_disabled",
      `Expected in-flight disabled target refusal, got ${JSON.stringify(inFlightRes)}`,
    );

    assert((await moveHuman(live)) === 1, "Live input was not recorded exactly once");
    const duringLive = await session.act(click);
    assert(
      duringLive.effect === "refused" && duringLive.evidence.reason === "controller_busy",
      `Expected controller_busy while person holds live interval, got ${JSON.stringify(duringLive)}`,
    );
  } finally {
    if (inFlight) await Promise.allSettled([inFlight]);
    await live.close();
  }

  // Closing the viewer revokes the token but never auto-resumes after human input.
  const afterClose = await session.act(click);
  assert(
    afterClose.effect === "refused" && afterClose.evidence.reason === "controller_busy",
    `Expected held person interval after live.close(), got ${JSON.stringify(afterClose)}`,
  );
  let unreviewedRefused = false;
  try {
    await session.handoff().resume();
  } catch (error) {
    unreviewedRefused = (error as { reason?: string }).reason === "controller_busy";
  }
  assert(unreviewedRefused, "Unreviewed resume must refuse a held live-view interval");

  await session.handoff().resume(undefined, { reviewed: true });
  const staleSeq = await session.act(click, { expectedHumanInteractionSeq: start });
  assert(
    staleSeq.effect === "refused" && staleSeq.evidence.reason === "human_activity_yield",
    `Expected human_activity_yield for stale seq, got ${JSON.stringify(staleSeq)}`,
  );

  const handoff = await session.openHandoffEndpoint({ reason: "manual", ttlMs: 20_000 });
  const authHeaders = { authorization: `Bearer ${handoff.token}` };
  assert(handoff.humanInteractionSeq === 0, "New handoff must start at zero");
  assert((await moveHuman(handoff)) === 1, "Expected one input during exclusive review");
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
}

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

        await verifyLiveYieldAndHandoff(session);

        return `formTools=${snap.webMcpTools.length} apiTools=${exportedTools.length} humanSeq=${session.humanInteractionSeq} yield+resume=ok`;
      },
    );
  },
};
