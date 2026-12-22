// SPDX-License-Identifier: Apache-2.0
// Chrome reserves an empty file under a download's final name before writing it. A listing taken in that
// moment must not show it. Real Chrome, listed in a tight loop while each download finishes.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createBrowser } from "@belljar/sdk";

const BODY = Buffer.alloc(200_000, "report ");
const SHA = createHash("sha256").update(BODY).digest("hex");
const DOWNLOADS = 15;

test.each([
  ["the default browser context", false],
  ["a context of its own", true],
])(
  "in %s, a download is listed only once it is whole and named",
  async (_, reusePrincipalSlot) => {
    const site = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(BODY, {
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": "attachment; filename=report.bin",
          },
        }),
    });
    const origin = `http://127.0.0.1:${site.port}`;
    const browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const session = await browser.open({ allow: [origin], enableDownloads: true, reusePrincipalSlot });
      const wrong: unknown[] = [];
      for (let wanted = 1; wanted <= DOWNLOADS; wanted++) {
        const navigation = session.goto(`${origin}/${wanted}`, { throwOnRefusal: false });
        const deadline = Date.now() + 10_000;
        for (let done = false; !done; ) {
          const listed = await session.listDownloads();
          const bad = listed.filter((d) => d.sha256 !== SHA || d.suggestedFilename !== "report.bin");
          wrong.push(...bad);
          done = listed.length === wanted && bad.length === 0;
          if (!done && Date.now() > deadline) throw new Error(`download ${wanted} never finished`);
          await new Promise((r) => setImmediate(r));
        }
        await navigation;
      }
      expect(wrong).toEqual([]);
    } finally {
      await browser.close();
      site.stop(true);
    }
  },
  180_000,
);
