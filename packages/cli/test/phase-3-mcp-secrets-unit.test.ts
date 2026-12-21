// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActReceipt, BelljarBrowser, BrowserSession, PageSnapshot, SecretHandle } from "@belljar/sdk";
import { SecretVaultError } from "@belljar/sdk";
import { createMcpHandler, runMcpCommand } from "../src/mcp.ts";

function fakeSession(handles: SecretHandle[]) {
  const fills: Array<{ kind: "secret" | "totp"; target: unknown; name: string; options: unknown }> = [];
  const acts: unknown[] = [];
  const registered: Array<{ name: string; value: string; options: unknown }> = [];
  const snap: PageSnapshot = {
    url: "https://app.example.test/login",
    title: "Login",
    snapshotId: 1,
    diffMode: "full",
    tree: 'textbox "Password" [@e1]',
    nodes: {},
    webMcpTools: [],
  } as unknown as PageSnapshot;
  const session = {
    lease: { leaseId: "lease-1", generation: 1, deadlineMs: Date.now() + 60_000, principalId: "p1" },
    capabilities: () => ({
      transport: "remote" as const,
      role: "owner" as const,
      capability: "full" as const,
      readOnly: false,
      features: {
        watch: { supported: true },
        traceRecording: { supported: false, reason: "remote_transport" as const },
        screencastRecording: { supported: true },
        downloads: { supported: true },
        uploads: { supported: true },
        pdf: { supported: true },
        dialogs: { supported: true },
        cookies: { supported: false, reason: "remote_transport" as const },
        rawCdp: { supported: true },
        playwrightMode: { supported: true },
        liveView: { supported: true },
        handoff: { supported: true },
        profiles: { supported: false, reason: "remote_transport" as const },
        tabs: { supported: true },
        fork: { supported: true },
        humanize: { supported: true },
        requestHook: { supported: false, reason: "remote_transport" as const },
        secrets: { supported: true },
      },
    }),
    goto: async () => ({ url: snap.url, status: 200, receipt: { ok: true, outcome: "ok" } }),
    snapshot: async () => snap,
    apiExchanges: () => [],
    exportApiSpec: async () => ({ endpoints: [] }),
    registerSecret: async (name: string, value: string, options: unknown) => {
      registered.push({ name, value, options });
      const handle: SecretHandle = {
        name,
        allowedOrigins: (options as { allowedOrigins: string[] }).allowedOrigins,
        ...((options as { type?: "totp" }).type === "totp" ? { type: "totp" as const } : {}),
        ...((options as { inject?: SecretHandle["inject"] }).inject
          ? { inject: (options as { inject?: SecretHandle["inject"] }).inject, blindOnly: true }
          : {}),
      };
      handles.push(handle);
      return handle;
    },
    listSecrets: async () => [...handles],
    fillSecret: async (target: unknown, name: string, options: unknown): Promise<ActReceipt> => {
      fills.push({ kind: "secret", target, name, options });
      return { ok: true, effect: "applied", outcome: "ok", snapshot: snap } as unknown as ActReceipt;
    },
    fillTotp: async (target: unknown, name: string, options: unknown): Promise<ActReceipt> => {
      const h = handles.find((item) => item.name === name);
      if (!h) throw new SecretVaultError("unknown_secret", `no secret named ${name}`);
      if (h.type !== "totp") throw new SecretVaultError("invalid_secret", `${name} is not a TOTP secret`);
      fills.push({ kind: "totp", target, name, options });
      return { ok: true, effect: "applied", outcome: "ok", snapshot: snap } as unknown as ActReceipt;
    },
    act: async (step: unknown): Promise<ActReceipt> => {
      acts.push(step);
      return { ok: true, effect: "applied", outcome: "ok", snapshot: snap } as unknown as ActReceipt;
    },
    close: async () => ({ outcome: "ok" }),
  } as unknown as BrowserSession;
  return { session, fills, acts, registered };
}

describe("Phase 3 MCP handle-only secret tools (unit)", () => {
  test("lists handle-only schemas without value parameters and refuses raw value argument", async () => {
    const handles: SecretHandle[] = [];
    const fake = fakeSession(handles);
    const handler = createMcpHandler({
      isRemote: true,
      secrets: [
        {
          name: "login_pass",
          value: "Sup3rS3cretPassword!",
          allowedOrigins: ["https://app.example.test"],
        },
        {
          name: "mfa_totp",
          value: "JBSWY3DPEHPK3PXP",
          type: "totp",
          allowedOrigins: ["https://app.example.test"],
        },
        {
          name: "api_bearer",
          value: "tok_blind_999888",
          allowedOrigins: ["https://app.example.test"],
          inject: { target: { kind: "header", name: "Authorization", prefix: "Bearer " } },
        },
      ],
      createBrowser: () =>
        ({
          open: async () => fake.session,
          close: async () => {},
        }) as unknown as BelljarBrowser,
    });
    try {
      const listed = (await handler.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      })) as {
        result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> };
      };
      const byName = new Map(listed.result.tools.map((t) => [t.name, t]));
      expect(byName.has("browser_list_secrets")).toBe(true);
      expect(byName.has("browser_fill_secret")).toBe(true);
      expect(byName.has("browser_totp")).toBe(true);
      expect(byName.get("browser_fill_secret")?.inputSchema.properties).not.toHaveProperty("value");
      expect(byName.get("browser_totp")?.inputSchema.properties).not.toHaveProperty("value");

      const opened = (await handler.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "browser_open",
          arguments: { url: "https://app.example.test/login", allow: ["https://app.example.test"] },
        },
      })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      expect(opened.result.isError).toBeUndefined();
      const openMeta = JSON.parse(opened.result.content[0]?.text ?? "{}") as {
        sessionId: string;
        capabilities: { unsupported: Record<string, string> };
      };
      expect(openMeta.capabilities.unsupported.secrets).toBeUndefined();
      // Operator secrets were registered onto the session before navigation.
      expect(fake.registered.map((r) => r.name)).toEqual(["login_pass", "mfa_totp", "api_bearer"]);

      const secretsReply = (await handler.handle({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "browser_list_secrets", arguments: { sessionId: openMeta.sessionId } },
      })) as { result: { content: Array<{ text: string }> } };
      const secretsText = secretsReply.result.content[0]?.text ?? "";
      expect(secretsText).not.toContain("Sup3rS3cretPassword!");
      expect(secretsText).not.toContain("JBSWY3DPEHPK3PXP");
      expect(secretsText).not.toContain("tok_blind_999888");
      const secretsPayload = JSON.parse(secretsText) as { secrets: SecretHandle[] };
      expect(secretsPayload.secrets.map((s) => s.name)).toEqual(["login_pass", "mfa_totp", "api_bearer"]);
      expect(secretsPayload.secrets[2]?.blindOnly).toBe(true);

      // Passing raw `value` is rejected by strict additionalProperties: false schema.
      const rejectedRaw = (await handler.handle({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "browser_fill_secret",
          arguments: {
            sessionId: openMeta.sessionId,
            target: "@e1",
            secret: "login_pass",
            value: "raw-not-allowed",
          },
        },
      })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      expect(rejectedRaw.result.isError).toBe(true);

      // Handle-only fill + submit succeeds.
      const filled = (await handler.handle({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "browser_fill_secret",
          arguments: { sessionId: openMeta.sessionId, target: "@e1", secret: "login_pass", submit: true },
        },
      })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      expect(filled.result.isError).toBeUndefined();
      expect(fake.fills[0]).toMatchObject({ kind: "secret", target: "@e1", name: "login_pass" });
      expect(fake.acts).toEqual([{ op: "press", target: "@e1", key: "Enter" }]);

      // browser_totp refuses a literal secret handle.
      const badTotp = (await handler.handle({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "browser_totp",
          arguments: { sessionId: openMeta.sessionId, target: "@e1", secret: "login_pass" },
        },
      })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      expect(badTotp.result.isError).toBe(true);
      expect(badTotp.result.content[0]?.text).toContain("invalid_secret");

      // browser_totp succeeds on type: "totp" handle without returning any code.
      const okTotp = (await handler.handle({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "browser_totp",
          arguments: { sessionId: openMeta.sessionId, target: "@e1", secret: "mfa_totp" },
        },
      })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
      expect(okTotp.result.isError).toBeUndefined();
      expect(fake.fills[1]).toMatchObject({ kind: "totp", target: "@e1", name: "mfa_totp" });
    } finally {
      await handler.close();
    }
  });

  test("runMcpCommand refuses --secret in argv and rejects world-readable --secrets-file", async () => {
    expect(await runMcpCommand(["--secret", "foo=bar"])).toBe(1);
    const dir = mkdtempSync(join(tmpdir(), "belljar-mcp-secrets-"));
    try {
      const loose = join(dir, "secrets.json");
      writeFileSync(
        loose,
        JSON.stringify({
          secrets: [{ name: "k", value: "abcdef", allowedOrigins: ["https://example.com"] }],
        }),
      );
      chmodSync(loose, 0o644);
      expect(await runMcpCommand(["--secrets-file", loose])).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
