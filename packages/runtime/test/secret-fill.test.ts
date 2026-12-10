import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import type { ActionStep, BrowserControl } from "@belljar/contracts";
import { LocalLeaseProvider, SecretVault } from "@belljar/engine";
import { extractCdpBridge } from "../src/cdp-bridge.ts";
import { executeAction } from "../src/executor.ts";
import { NetworkCapture } from "../src/network-capture.ts";

const SECRET = "Tr0ub4dor&3>x";

function expectNoLeak(value: unknown): void {
  const text = JSON.stringify(value);
  for (const form of [SECRET, encodeURIComponent(SECRET), Buffer.from(SECRET).toString("base64url")]) {
    expect(text).not.toContain(form);
  }
}

describe("secret fill/type", () => {
  let srv: http.Server;
  let origin: string;
  let provider: LocalLeaseProvider;
  let control: BrowserControl;
  let end: () => Promise<void>;
  const vault = new SecretVault();

  beforeAll(async () => {
    srv = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><body><input id="u" type="text"><input id="p" type="password">
         <input id="up" type="text" oninput="this.value = this.value.toUpperCase()">
         <input id="hop" type="text" oninput="document.getElementById('sink').focus()"><input id="sink" type="text">
         </body></html>`,
      );
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
    vault.register("api_key", SECRET, { allowedOrigins: [origin] });
    vault.register("other_site", "0ther-s3cret!", { allowedOrigins: ["https://elsewhere.example"] });
    vault.register("tenant_a_pw", "tenant-A-pa55word", { allowedOrigins: [origin], principalId: "tenant-a" });

    provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    const deadline = Date.now() + 60_000;
    const pending = await provider.acquire(
      {
        principalId: "secret-fill",
        engineDigest: provider.engineInfo.digest,
        renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
        egressPolicy: { allowLoopbackOrigins: [origin] },
        deadlineMs: deadline,
      },
      "req-secret-fill",
      deadline,
    );
    if (!pending.ok) throw new Error("lease acquisition failed");
    const { lease, controlToken } = await provider.ready(pending);
    control = await provider.openControl(lease, "full", { token: controlToken.token });
    end = async () => {
      await control.close();
      await provider.end(lease.leaseId, lease.generation, "completed");
    };
  });

  afterAll(async () => {
    await end?.();
    await provider?.close();
    await new Promise<void>((r) => srv?.close(() => r()));
  });

  const act = (step: ActionStep, principalId?: string) => {
    const bridge = extractCdpBridge(control);
    return executeAction(
      control,
      bridge,
      new NetworkCapture(bridge, { allowNetworkToggle: true }),
      step,
      {},
      {
        secretVault: vault,
        ...(principalId ? { principalId } : {}),
      },
    );
  };

  test("fills and types the secret on its allowed origin without echoing it", async () => {
    expect((await act({ op: "goto", url: `${origin}/` })).ok).toBe(true);

    for (const step of [
      { op: "fill", target: "#u", secret: "api_key" },
      { op: "fill", target: "#p", secret: "api_key" },
      { op: "type", target: "#up", secret: "api_key" },
    ] satisfies ActionStep[]) {
      const receipt = await act(step);
      expect(receipt.ok).toBe(true);
      expect(receipt.evidence.valueReadback).toBe("[REDACTED:api_key]");
      expectNoLeak(receipt);
    }

    const read = await act({ op: "eval", fn: "() => document.getElementById('u').value" });
    expect(read.value).toBe("[REDACTED:api_key]");
    expectNoLeak(read);
    const raw = await control.evaluateIsolated<string>("document.getElementById('u').value");
    expect(raw).toBe(SECRET);
  });

  test("refuses unknown secrets and secrets scoped to another origin before touching the DOM", async () => {
    for (const secret of ["other_site", "missing"]) {
      const receipt = await act({ op: "fill", target: "#u", secret });
      expect(receipt.ok).toBe(false);
      expect(receipt.effect).toBe("refused");
      expect(receipt.evidence.reason).toBe("secret_origin_refused");
      expect(JSON.stringify(receipt)).not.toContain("0ther-s3cret!");
    }
    expect(await control.evaluateIsolated<string>("document.getElementById('u').value")).toBe(SECRET);

    const bridge = extractCdpBridge(control);
    const noVault = await executeAction(
      control,
      bridge,
      new NetworkCapture(bridge, { allowNetworkToggle: true }),
      { op: "type", target: "#u", secret: "api_key" },
    );
    expect(noVault.evidence.reason).toBe("secret_origin_refused");
  });

  test("a principal-scoped secret fills only for its principal, even on its allowed origin", async () => {
    const value = () => control.evaluateIsolated<string>("document.getElementById('sink').value");
    for (const principal of ["tenant-b", undefined]) {
      const receipt = await act({ op: "fill", target: "#sink", secret: "tenant_a_pw" }, principal);
      expect(receipt.effect).toBe("refused");
      expect(receipt.evidence.reason).toBe("secret_origin_refused");
      expect(await value()).toBe("");
    }
    const owner = await act({ op: "fill", target: "#sink", secret: "tenant_a_pw" }, "tenant-a");
    expect(owner.effect).toBe("confirmed");
    expect(await value()).toBe("tenant-A-pa55word");
    await control.evaluateIsolated("document.getElementById('sink').value = ''");
  });

  test("secret type stops the moment focus leaves the target", async () => {
    const receipt = await act({ op: "type", target: "#hop", secret: "api_key" });
    expect(receipt.ok).toBe(false);
    expect(receipt.evidence.reason).toBe("secret_origin_refused");
    expectNoLeak(receipt);
    const typed = await control.evaluateIsolated<string>(
      "document.getElementById('hop').value + '|' + document.getElementById('sink').value",
    );
    expect(typed).toBe(`${SECRET[0]}|`);
  });
});
