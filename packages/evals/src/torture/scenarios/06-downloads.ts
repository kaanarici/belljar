// SPDX-License-Identifier: Apache-2.0
import { existsSync } from "node:fs";
import { DOWNLOAD_CSV_CONTENT, DOWNLOAD_CSV_SHA256 } from "../../fixtures.ts";
import { assert, type TortureScenario } from "../context.ts";

export const downloadsScenario: TortureScenario = {
  id: 6,
  name: "File download capture & cleanup custody",
  async run(ctx) {
    let downloadDir: string | null = null;
    let downloadPath = "";
    await ctx.withSession(
      {
        principalId: "eval-download",
        egressPolicy: { allowLoopbackOrigins: [ctx.cluster.primaryOrigin] },
        enableDownloads: true,
      },
      async (session) => {
        downloadDir = session.downloadDirectory;
        assert(downloadDir && existsSync(downloadDir), "Download directory must be provisioned");
        await session.goto(`${ctx.cluster.primaryOrigin}/download`, { waitUntil: "load" });
        const snap = await session.snapshot();
        const dlLink = Object.values(snap.nodes).find((n) => n.role === "link");
        assert(dlLink, "Expected download link ref in snapshot");

        const dlPromise = session.waitForDownload(8_000);
        await session.run([{ op: "click", target: dlLink.ref }], { settle: false });
        const dl = await dlPromise;
        downloadPath = dl.filePath;

        assert(dl.state === "completed", `Expected completed download, got ${dl.state}`);
        assert(
          dl.suggestedFilename === "quarterly-report.csv",
          `Unexpected filename: ${dl.suggestedFilename}`,
        );
        assert(
          dl.sha256 === DOWNLOAD_CSV_SHA256,
          `SHA-256 mismatch: ${dl.sha256} !== ${DOWNLOAD_CSV_SHA256}`,
        );
        assert(
          dl.receivedBytes === Buffer.byteLength(DOWNLOAD_CSV_CONTENT),
          `Byte length mismatch: ${dl.receivedBytes}`,
        );
        assert(existsSync(downloadPath), "Downloaded file should exist before close()");
      },
    );

    // Cleanup custody: downloaded file AND temp download directory must be removed on close!
    assert(!existsSync(downloadPath), "Downloaded file leaked on disk after close()");
    assert(downloadDir && !existsSync(downloadDir), "Temp download directory leaked on disk after close()");
    return `file=quarterly-report.csv sha256=${DOWNLOAD_CSV_SHA256.slice(0, 12)} cleanedUp=true`;
  },
};
