// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { BrowseRequest } from "../src/browse-args.ts";
import { runRecordingCommand } from "../src/browse-recording.ts";
import type { BrowseSessionCursor } from "../src/browse-state.ts";

const META = {
  recordingId: "r1",
  codec: "h264",
  startOffsetMs: 0,
  endOffsetMs: 40,
  durationMs: 40,
  frameCount: 1,
};
let headers: Record<string, string> = {};
let server: ReturnType<typeof Bun.serve>;
const dir = mkdtempSync(join(tmpdir(), "belljar-cli-rec-"));

beforeAll(() => {
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"]) {
    delete process.env[key];
  }
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("mp4-bytes", { headers }) });
});
afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function runExport(values: Record<string, unknown>, sessionName = "default") {
  const out: { code?: string; payload?: { video: { path: string; bytes: number } } } = {};
  const req = {
    pos: ["export"],
    values,
    sessionName,
    fail: (code: string) => {
      out.code = code;
      return 1;
    },
    success: (payload: object) => {
      out.payload = payload as typeof out.payload;
      return 0;
    },
    badRequest: () => 2,
  } as unknown as BrowseRequest;
  const cursor = { handle: "H1" } as BrowseSessionCursor;
  const exit = await runRecordingCommand(req, cursor, "belljar_g1_x", `http://127.0.0.1:${server.port}`);
  return { exit, ...out };
}

describe("browse recording export", () => {
  test("the default file name is sanitized and the MP4 lands privately via rename", async () => {
    headers = { "content-type": "video/mp4", "x-belljar-recording": JSON.stringify(META) };
    const { exit, payload } = await runExport({ tab: "../../etc/x" }, "../evil name");
    expect(exit).toBe(0);
    const path = payload?.video.path ?? "";
    expect(basename(path)).toBe(".._evil_name-.._.._etc_x.mp4");
    expect(dirname(path).startsWith(join(tmpdir(), "belljar-recording-"))).toBe(true);
    expect(readFileSync(path, "utf8")).toBe("mp4-bytes");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(dirname(path))).toEqual([basename(path)]);
    rmSync(dirname(path), { recursive: true, force: true });
  });

  test("a missing metadata header or a non-MP4 reply fails and writes nothing", async () => {
    const cases: Record<string, string>[] = [
      { "content-type": "video/mp4" },
      { "content-type": "video/mp4", "x-belljar-recording": JSON.stringify({ ...META, codec: "vp9" }) },
      { "content-type": "text/html", "x-belljar-recording": JSON.stringify(META) },
    ];
    for (const h of cases) {
      headers = h;
      const out = join(dir, "bad", "x.mp4");
      const { exit, code } = await runExport({ out });
      expect([exit, code]).toEqual([1, "recording_export_invalid"]);
      expect(() => readdirSync(join(dir, "bad"))).toThrow();
    }
  });
});
