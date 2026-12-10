// SPDX-License-Identifier: Apache-2.0
import { assert, type TortureScenario } from "../context.ts";

export const reactFormScenario: TortureScenario = {
  id: 4,
  name: "Controlled React form + hydration race + XHR receipt",
  async run(ctx) {
    return ctx.withSession(
      {
        principalId: "eval-react-form",
        egressPolicy: { allowLoopbackOrigins: [ctx.cluster.primaryOrigin] },
      },
      async (session) => {
        // Navigate with domcontentloaded so form is STILL unhydrated/disabled when run() starts!
        await session.goto(`${ctx.cluster.primaryOrigin}/react-form`, { waitUntil: "domcontentloaded" });
        const batch = await session.run([
          { op: "fill", target: "#sku", value: "belljar-pro-1" },
          { op: "fill", target: "#qty", value: "4abc2" },
          { op: "select", target: "#tier", value: "express" },
          { op: "click", target: "#submit-order" },
          { op: "waitFor", text: "accepted:ord-7788", timeoutMs: 3_000 },
          { op: "extract", selector: "#order-result" },
        ]);
        assert(
          batch.outcome === "ok" && batch.steps.every((s) => s.ok),
          `Form batch failed: ${batch.detail ?? ""}`,
        );
        assert(
          batch.extracted?.step_5 === "accepted:ord-7788:BELLJAR-PRO-1:42:express",
          `Unexpected order result: ${String(batch.extracted?.step_5)}`,
        );

        const postExchange = session
          .apiExchanges()
          .find((ex) => ex.method === "POST" && ex.pathname === "/api/orders");
        assert(postExchange, "Expected POST /api/orders in captured API exchanges");
        assert(postExchange.status === 201, `Expected status 201, got ${postExchange.status}`);
        assert(postExchange.authRequired === true, "Expected authRequired=true for authenticated POST");
        const serialized = JSON.stringify(postExchange);
        assert(!serialized.includes("super-secret-order-token"), "Authorization token leaked into exchange!");
        assert(!serialized.includes("sk_live_secret_999"), "X-Api-Key leaked into exchange!");
        assert(!serialized.includes("inline-body-secret-should-redact"), "Request body secret leaked!");
        assert(!serialized.includes("do-not-leak-secret"), "Response body secret leaked!");
        return `order=ord-7788 status=201 authRequired=true secretsRedacted=4`;
      },
    );
  },
};
