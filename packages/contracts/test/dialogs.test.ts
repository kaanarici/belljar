// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { decodeOpRequest } from "../src/http-v1.ts";
import {
  describeSessionCapabilities,
  SESSION_FEATURES,
  type SessionFeature,
  toDialogPolicy,
} from "../src/index.ts";

const info = { type: "prompt", message: "Name?", url: "https://a.test/" } as const;

describe("dialog wire policy", () => {
  test("decodes dialog ops and refuses malformed policies", () => {
    expect(decodeOpRequest({ op: "dialogs", args: {} }).ok).toBe(true);
    for (const policy of [
      "accept",
      "dismiss",
      { accept: true, promptText: "Ada" },
      { accept: false },
      { accept: true, once: true },
    ])
      expect(decodeOpRequest({ op: "setDialogPolicy", args: { policy } }).ok).toBe(true);
    const reason = (args: unknown) => {
      const r = decodeOpRequest({ op: "setDialogPolicy", args });
      return r.ok ? "ok" : r.reason;
    };
    expect(reason({ policy: "maybe" })).toBe("invalid_policy");
    expect(reason({ policy: { accept: "yes" } })).toBe("invalid_dialog_accept");
    expect(reason({ policy: { accept: true, extra: 1 } })).toBe("dialog.unknown_field:extra");
    expect(reason({ policy: { accept: true, once: "yes" } })).toBe("invalid_dialog_once");
    expect(reason({ policy: { accept: true, promptText: 7 } })).toBe("invalid_dialog_promptText");
    expect(reason({ policy: "accept", other: 1 })).toContain("other");
  });

  test("bridges a fixed decision onto the control policy", async () => {
    expect(toDialogPolicy("accept")).toBe("accept");
    expect(toDialogPolicy({ accept: false, promptText: "x" })).toBe("dismiss");
    const handler = toDialogPolicy({ accept: true, promptText: "Ada" });
    if (typeof handler !== "function") throw new Error("expected a handler");
    expect(await handler(info)).toEqual({ accept: true, promptText: "Ada" });
  });

  test("a one-shot decision answers the next non-beforeunload dialog, then dismisses", async () => {
    const handler = toDialogPolicy({ accept: true, promptText: "Ada", once: true });
    if (typeof handler !== "function") throw new Error("expected a handler");
    const unload = { type: "beforeunload", message: "", url: info.url } as const;
    expect(await handler(unload)).toBeUndefined();
    expect(await handler(info)).toEqual({ accept: true, promptText: "Ada" });
    expect(await handler(info)).toBeUndefined();
    expect(await handler({ ...info, type: "confirm" })).toBeUndefined();
    expect(toDialogPolicy({ accept: false, once: true })).toBe("dismiss");
  });
});

const owner = { role: "owner", capability: "full" } as const;
const supported = (caps: ReturnType<typeof describeSessionCapabilities>) =>
  SESSION_FEATURES.filter((f) => caps.features[f].supported);

describe("session capability rules", () => {
  test("local sessions outside Bun cannot open a CDP bridge; remote ones can", () => {
    const node = describeSessionCapabilities({ transport: "local", ...owner, localBridgeAvailable: false });
    const reason = { supported: false, reason: "bun_runtime_required" } as const;
    expect(node.features.rawCdp).toEqual(reason);
    expect(node.features.playwrightMode).toEqual(reason);
    expect(node.features.liveView).toEqual({ supported: true });
    const remote = describeSessionCapabilities({
      transport: "remote",
      ...owner,
      localBridgeAvailable: false,
    });
    expect(remote.features.rawCdp).toEqual({ supported: true });
    expect(remote.features.playwrightMode).toEqual({ supported: true });
  });

  test("CLI and MCP advertise only features they can invoke", () => {
    const local = describeSessionCapabilities({ transport: "local", ...owner, secretTripwire: true });
    expect(supported(local)).toEqual([...SESSION_FEATURES]);
    const exposed: SessionFeature[] = [
      "watch",
      "traceRecording",
      "downloads",
      "uploads",
      "pdf",
      "dialogs",
      "handoff",
      "profiles",
      "tabs",
      "humanize",
      "secrets",
    ];
    const mcp = describeSessionCapabilities({
      transport: "local",
      ...owner,
      secretTripwire: true,
      surface: "mcp",
    });
    expect(supported(mcp)).toEqual(exposed);
    expect(mcp.features.secrets).toEqual({ supported: true });
    const mcpUnwired = describeSessionCapabilities({
      transport: "local",
      ...owner,
      secretTripwire: false,
      surface: "mcp",
    });
    expect(mcpUnwired.features.secrets).toEqual({ supported: false, reason: "secret_tripwire_unwired" });
    const cli = describeSessionCapabilities({ transport: "remote", ...owner, surface: "cli" });
    expect(supported(cli)).toEqual([
      "watch",
      "traceRecording",
      "screencastRecording",
      "downloads",
      "uploads",
      "pdf",
      "dialogs",
      "handoff",
      "profiles",
      "tabs",
      "humanize",
    ]);
    expect(cli.features.secrets).toEqual({ supported: false, reason: "secret_tripwire_unwired" });
    expect(cli.features.rawCdp).toEqual({ supported: false, reason: "not_exposed_on_surface" });
    expect(
      describeSessionCapabilities({ transport: "remote", role: "owner", capability: "read", surface: "cli" })
        .features.dialogs,
    ).toEqual({ supported: false, reason: "read_capability" });
  });
  test("remote recording start/stop and Playwright need a full grant; local recording does not", () => {
    const full = { supported: false, reason: "full_capability_required" } as const;
    for (const capability of ["read", "interact"] as const) {
      const remote = describeSessionCapabilities({ transport: "remote", role: "owner", capability });
      expect(remote.features.screencastRecording).toEqual(full);
      if (capability === "interact") expect(remote.features.playwrightMode).toEqual(full);
    }
    expect(
      describeSessionCapabilities({ transport: "remote", ...owner }).features.screencastRecording,
    ).toEqual({
      supported: true,
    });
    expect(
      describeSessionCapabilities({ transport: "local", role: "owner", capability: "read" }).features
        .screencastRecording,
    ).toEqual({ supported: true });
  });
});
