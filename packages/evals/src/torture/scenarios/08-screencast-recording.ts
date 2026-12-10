// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, type TortureScenario } from "../context.ts";

export const screencastRecordingScenario: TortureScenario = {
  id: 8,
  name: "Full-headless screencast recording & cleanup custody",
  async run(ctx) {
    let tempRecDir: string | null = null;
    const exportDir = mkdtempSync(join(tmpdir(), "belljar-rec-export-"));
    let frameCount = 0;
    let totalBytes = 0;

    try {
      await ctx.withSession(
        {
          principalId: "eval-screencast",
          egressPolicy: { allowLoopbackOrigins: [ctx.cluster.primaryOrigin] },
        },
        async (session) => {
          await session.startRecording({
            quality: 65,
            maxWidth: 640,
            maxHeight: 360,
            maxFrames: 12,
            maxBytes: 2 * 1024 * 1024,
          });
          tempRecDir = session.recordingDirectory;
          assert(tempRecDir && existsSync(tempRecDir), "Temp recording directory must be provisioned");

          await session.goto(`${ctx.cluster.primaryOrigin}/screencast-motion`, { waitUntil: "load" });
          await session.run([
            { op: "click", target: "#step-frame" },
            { op: "click", target: "#step-frame" },
          ]);
          await new Promise((resolve) => setTimeout(resolve, 220));

          const manifest = await session.stopRecording();
          frameCount = manifest.frameCount;
          totalBytes = manifest.totalBytes;
          assert(
            manifest.headless === true && manifest.format === "jpeg",
            "Expected headless JPEG screencast",
          );
          assert(manifest.frameCount >= 1, `Expected >=1 screencast frame, got ${manifest.frameCount}`);
          assert(manifest.frameCount <= 12, `Frame cap exceeded: ${manifest.frameCount}`);
          assert(manifest.totalBytes <= 2 * 1024 * 1024, `Byte cap exceeded: ${manifest.totalBytes}`);

          const firstFrame = manifest.frames[0];
          if (!firstFrame) throw new Error("Expected at least one screencast frame");
          assert(existsSync(firstFrame.filePath), "First frame JPEG must exist before close");
          const bytes = readFileSync(firstFrame.filePath);
          assert(
            bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
            "Frame must be valid JPEG",
          );
          const computedSha = createHash("sha256").update(bytes).digest("hex");
          assert(computedSha === firstFrame.sha256, "Frame SHA-256 mismatch");

          const exported = session.exportRecording(exportDir);
          assert(
            exported.exportedDir === exportDir && existsSync(join(exportDir, "recording.json")),
            "Exported recording manifest missing",
          );
        },
      );

      // Cleanup custody: temp recording dir MUST be deleted on lease close, while explicit export remains!
      assert(tempRecDir && !existsSync(tempRecDir), "Temp recording directory leaked on disk after close()");
      assert(existsSync(join(exportDir, "recording.json")), "Explicit export must survive lease close");
    } finally {
      rmSync(exportDir, { recursive: true, force: true });
    }

    return `headless=true frames=${frameCount} bytes=${totalBytes} tempCleaned=true`;
  },
};
