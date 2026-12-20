// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { LocalLeaseProvider } from "@belljar/engine";
import { RuntimeSession } from "../src/index.ts";

let srv: http.Server;
let origin = "";

beforeAll(async () => {
  srv = http.createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (path === "/nested_frames") {
      res.end(
        '<!doctype html><html><frameset rows="50%,50%"><frame src="/frame_top" name="frame-top"><frame src="/frame_bottom" name="frame-bottom"></frameset></html>',
      );
      return;
    }
    if (path === "/frame_top") {
      res.end(
        '<!doctype html><html><frameset cols="33%,33%,34%"><frame src="/frame_left" name="frame-left"><frame src="/frame_middle" name="frame-middle"><frame src="/frame_right" name="frame-right"></frameset></html>',
      );
      return;
    }
    if (path === "/frame_left") {
      res.end("<html><body>\n  LEFT\n</body></html>");
      return;
    }
    if (path === "/frame_middle") {
      res.end(
        '<html><body><div id="content">MIDDLE</div><button id="ping" onclick="document.getElementById(\'content\').textContent=\'MIDDLE_CLICKED\'">Ping</button></body></html>',
      );
      return;
    }
    if (path === "/frame_right") {
      res.end("<html><body>\n  RIGHT\n</body></html>");
      return;
    }
    if (path === "/frame_bottom") {
      res.end("<html><body>\n  BOTTOM\n</body></html>");
      return;
    }
    res.end("<html><body>plain bare body text</body></html>");
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
});

afterAll(() => {
  srv?.close();
});

describe("frameset/frame traversal and bare body text in DOM snapshots", () => {
  test("snapshots nested frameset/frame documents, captures bare body text, and clicks controls inside nested frames", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const deadline = Date.now() + 30_000;
      const pending = await provider.acquire(
        {
          principalId: "frameset-test",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1024, height: 768 } },
          egressPolicy: { allowLoopbackOrigins: [origin] },
          deadlineMs: deadline,
        },
        "frameset-req-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;
      const { lease, controlToken } = await provider.ready(pending);
      const control = await provider.openControl(lease, "full", { token: controlToken.token });
      const session = new RuntimeSession(control);
      try {
        await session.goto(`${origin}/nested_frames`, { waitUntil: "load" });
        const snap = await session.snapshot({ resetDiff: true });
        expect(snap.tree).toContain("iframe[frame-top]");
        expect(snap.tree).toContain("iframe[frame-left]");
        expect(snap.tree).toContain("LEFT");
        expect(snap.tree).toContain("MIDDLE");
        expect(snap.tree).toContain("RIGHT");
        expect(snap.tree).toContain("BOTTOM");

        const pingBtn = snap.find({ role: "button", name: "Ping" });
        expect(pingBtn).toBeDefined();
        if (!pingBtn) return;
        const clickRes = await session.act(
          { op: "click", target: pingBtn.ref },
          { snapshotId: snap.snapshotId, expect: { textContains: "MIDDLE_CLICKED" } },
        );
        expect(clickRes.ok).toBe(true);
        const after = await session.snapshot({ resetDiff: true });
        expect(after.tree).toContain("MIDDLE_CLICKED");
      } finally {
        await session.close();
        await provider.end(lease.leaseId, lease.generation, "completed");
      }
    } finally {
      await provider.close();
    }
  }, 30_000);
});
