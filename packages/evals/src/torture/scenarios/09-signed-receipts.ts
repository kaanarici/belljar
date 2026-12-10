// SPDX-License-Identifier: Apache-2.0
import { generateReceiptSigningKeyPair, ReceiptCleanCertificationError, verifyReceipt } from "@belljar/sdk";
import { SPA_CATALOG_ITEMS } from "../../fixtures.ts";
import { assert, type TortureScenario } from "../context.ts";

export const signedReceiptsScenario: TortureScenario = {
  id: 9,
  name: "Signed Ed25519 receipt & 200-HTML/401-API red control",
  async run(ctx) {
    const keys = generateReceiptSigningKeyPair();

    // Part A: Clean catalog extraction -> extract actual DOM/network records before signing!
    await ctx.withSession(
      {
        principalId: "eval-receipt-clean",
        egressPolicy: { allowLoopbackOrigins: [ctx.cluster.primaryOrigin] },
      },
      async (cleanSession) => {
        await cleanSession.goto(`${ctx.cluster.primaryOrigin}/spa`, { waitUntil: "load" });
        await cleanSession.run([{ op: "waitFor", selector: ".catalog-card", timeoutMs: 3_000 }]);

        const domExtract = await cleanSession.act({
          op: "eval",
          fn: `Array.from(document.querySelectorAll(".catalog-card")).map((card) => {
            const btn = card.querySelector("button[data-item-id]");
            const nameText = (card.querySelector(".item-name")?.textContent || "").trim();
            const priceText = (card.querySelector(".item-price")?.textContent || "").replace(/[^0-9.]/g, "");
            return {
              id: Number(btn?.getAttribute("data-item-id") || 0),
              name: nameText,
              priceUsd: Number(priceText),
            };
          })`,
        });
        const extractedDomRows = Array.isArray(domExtract.value)
          ? (domExtract.value as Array<{ id: number; name: string; priceUsd: number }>)
          : [];
        assert(
          extractedDomRows.length === SPA_CATALOG_ITEMS.length,
          `Expected ${SPA_CATALOG_ITEMS.length} DOM catalog cards, got ${extractedDomRows.length}`,
        );

        const catalogApiExchange = cleanSession
          .apiExchanges()
          .find((ex) => ex.pathname === "/api/catalog" && ex.status === 200);
        const apiItems = (
          catalogApiExchange?.responseBody as
            | {
                items?: Array<{
                  id: number;
                  name: string;
                  category: string;
                  priceUsd: number;
                  available: boolean;
                }>;
              }
            | undefined
        )?.items;
        assert(
          Array.isArray(apiItems) && apiItems.length === extractedDomRows.length,
          "Expected captured /api/catalog exchange matching rendered DOM cards",
        );

        const extractedRecords = extractedDomRows.map((domRow) => {
          const apiRow = apiItems.find((item) => item.id === domRow.id);
          assert(apiRow, `DOM item id=${domRow.id} missing from captured /api/catalog response`);
          assert(
            apiRow.name === domRow.name && apiRow.priceUsd === domRow.priceUsd,
            `DOM vs network mismatch for item ${domRow.id}`,
          );
          return {
            id: domRow.id,
            name: domRow.name,
            category: apiRow.category,
            priceUsd: domRow.priceUsd,
            available: apiRow.available,
          };
        });

        for (const expected of SPA_CATALOG_ITEMS) {
          const actual = extractedRecords.find((r) => r.id === expected.id);
          assert(
            actual &&
              actual.name === expected.name &&
              actual.priceUsd === expected.priceUsd &&
              actual.category === expected.category &&
              actual.available === expected.available,
            `Extracted catalog record mismatch for id=${expected.id}`,
          );
        }

        const cleanReceipt = await cleanSession.issueSignedReceipt({
          records: extractedRecords,
          privateKeyPem: keys.privateKeyPem,
          keyId: "eval-key-1",
          requireClean: true,
        });
        assert(
          cleanReceipt.payload.outcome === "ok" && cleanReceipt.payload.certifiedClean === true,
          "Expected clean ok receipt",
        );
        assert(
          cleanReceipt.payload.records.length === extractedRecords.length,
          "Expected all extracted records in receipt",
        );
        const verifyClean = verifyReceipt(cleanReceipt, keys.publicKeyPem);
        assert(verifyClean.valid, `Offline receipt verification failed: ${verifyClean.errors.join("; ")}`);

        const tampered = structuredClone(cleanReceipt);
        const firstRec = tampered.payload.records[0];
        if (!firstRec) throw new Error("Expected at least one receipt record to tamper");
        (firstRec.data as { priceUsd: number }).priceUsd = 9999;
        assert(
          !verifyReceipt(tampered, keys.publicKeyPem).valid,
          "Tampered receipt MUST fail offline verification",
        );
      },
    );

    // Part B: red control, a 200 HTML shell whose backing JSON API returns 401!
    await ctx.withSession(
      {
        principalId: "eval-receipt-red",
        egressPolicy: { allowLoopbackOrigins: [ctx.cluster.primaryOrigin] },
      },
      async (redSession) => {
        const nav = await redSession.goto(`${ctx.cluster.primaryOrigin}/red-control`, { waitUntil: "load" });
        assert(nav.status === 200, `Red control HTML shell should return 200, got ${nav.status}`);
        await redSession.run([{ op: "waitFor", text: "loaded:0", timeoutMs: 3_000 }]);

        let refusedClean = false;
        try {
          await redSession.issueSignedReceipt({
            records: [],
            privateKeyPem: keys.privateKeyPem,
            requireClean: true,
          });
        } catch (err) {
          refusedClean = err instanceof ReceiptCleanCertificationError;
        }
        assert(refusedClean, "200-HTML/401-API red control MUST refuse requireClean=true certification");

        const honestNegative = await redSession.issueSignedReceipt({
          records: [],
          privateKeyPem: keys.privateKeyPem,
        });
        assert(
          honestNegative.payload.outcome === "not_authorized",
          `Expected not_authorized on 200-HTML/401-API trap, got ${honestNegative.payload.outcome}`,
        );
        assert(
          honestNegative.payload.certifiedClean === false,
          "certifiedClean must be false on 401 API trap",
        );
        assert(
          honestNegative.payload.backingFailures.some((f) => f.status === 401),
          "backingFailures must record the 401 API call",
        );
        const verifyNeg = verifyReceipt(honestNegative, keys.publicKeyPem);
        assert(
          verifyNeg.valid,
          `Signed negative receipt must verify offline: ${verifyNeg.errors.join("; ")}`,
        );
      },
    );

    return "ed25519-verified tamper-rejected red-control=not_authorized";
  },
};
