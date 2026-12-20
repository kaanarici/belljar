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
  srv = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head><title>Container and Prose</title></head><body>
      <main>
        <div tabindex="0" id="repo-shell">
          <h1>Playwright Repo</h1>
          <button id="star-btn">Star 100k</button>
          <article>
            <p>Playwright enables reliable end-to-end testing across Chromium, Firefox, and WebKit.</p>
          </article>
        </div>
        <div role="listbox" aria-label="Browsers">
          <div role="option" tabindex="0">Chromium</div>
          <div role="option" tabindex="0">WebKit</div>
        </div>
        <div tabindex="0" id="standalone-widget">Custom Focus Widget</div>
        <blockquote class="abstract">
          The dominant sequence transduction models are based on complex recurrent or convolutional neural networks in an encoder-decoder configuration. The best performing models also connect the encoder and decoder through an attention mechanism. We propose a new simple network architecture, the Transformer, based solely on attention mechanisms.
        </blockquote>
      </main>
    </body></html>`);
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
});

afterAll(() => {
  srv?.close();
});

describe("DOM snapshot container traversal and prose preservation", () => {
  test("does not swallow children of tabindex=0 containers or composite ARIA widgets, and preserves paragraph prose", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const deadline = Date.now() + 30_000;
      const pending = await provider.acquire(
        {
          principalId: "container-prose-test",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 800 } },
          egressPolicy: { allowLoopbackOrigins: [origin] },
          deadlineMs: deadline,
        },
        "container-prose-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;
      const { lease, controlToken } = await provider.ready(pending);
      const control = await provider.openControl(lease, "full", { token: controlToken.token });
      const session = new RuntimeSession(control);
      try {
        await session.goto(`${origin}/`, { waitUntil: "load" });
        const snap = await session.snapshot({ resetDiff: true });

        // 1. Focusable container (<div tabindex="0">) must NOT swallow its heading, button, or article prose.
        expect(snap.tree).toContain("Playwright Repo");
        expect(snap.find({ role: "button", name: "Star 100k" })).toBeDefined();
        expect(snap.tree).toContain("WebKit");

        // 2. Composite interactive ARIA container (role="listbox") must NOT swallow its role="option" children.
        expect(snap.find({ role: "option", name: "Chromium" })).toBeDefined();
        expect(snap.find({ role: "option", name: "WebKit" })).toBeDefined();

        // 3. Standalone focusable widget without nested structure keeps its interactive ref.
        expect(snap.find({ name: "Custom Focus Widget" })).toBeDefined();

        // 4. Default prose paragraphs retain >120 chars so multi-sentence abstracts keep key facts.
        expect(snap.tree).toContain("Transformer");

        // 5. Explicit maxTextLength still bounds prose text when callers request tighter limits.
        const tight = await session.snapshot({ resetDiff: true, maxTextLength: 80 });
        expect(tight.tree).not.toContain("Transformer");
      } finally {
        await session.close();
        await provider.end(lease.leaseId, lease.generation, "completed");
      }
    } finally {
      await provider.close();
    }
  }, 30_000);
});
