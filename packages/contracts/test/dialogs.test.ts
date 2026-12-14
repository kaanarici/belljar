// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { decodeOpRequest } from "../src/http-v1.ts";
import { describeSessionCapabilities, toDialogPolicy, withoutSecretRegistration } from "../src/index.ts";

const info = { type: "prompt", message: "Name?", url: "https://a.test/" } as const;

describe("dialog wire policy", () => {
  test("decodes dialog ops and refuses malformed policies", () => {
    expect(decodeOpRequest({ op: "dialogs", args: {} }).ok).toBe(true);
    for (const policy of ["accept", "dismiss", { accept: true, promptText: "Ada" }, { accept: false }])
      expect(decodeOpRequest({ op: "setDialogPolicy", args: { policy } }).ok).toBe(true);
    const reason = (args: unknown) => {
      const r = decodeOpRequest({ op: "setDialogPolicy", args });
      return r.ok ? "ok" : r.reason;
    };
    expect(reason({ policy: "maybe" })).toBe("invalid_dialog_policy");
    expect(reason({ policy: { accept: "yes" } })).toBe("invalid_dialog_policy");
    expect(reason({ policy: { accept: true, extra: 1 } })).toBe("invalid_dialog_policy");
    expect(reason({ policy: { accept: true, promptText: 7 } })).toBe("invalid_dialog_prompt_text");
    expect(reason({ policy: "accept", other: 1 })).toContain("other");
  });

  test("bridges a fixed decision onto the control policy", async () => {
    expect(toDialogPolicy("accept")).toBe("accept");
    expect(toDialogPolicy({ accept: false, promptText: "x" })).toBe("dismiss");
    const handler = toDialogPolicy({ accept: true, promptText: "Ada" });
    if (typeof handler !== "function") throw new Error("expected a handler");
    expect(await handler(info)).toEqual({ accept: true, promptText: "Ada" });
  });

  test("hosts without secret registration never advertise secrets", () => {
    const local = describeSessionCapabilities({
      transport: "local",
      role: "owner",
      capability: "full",
      secretTripwire: true,
    });
    expect(local.features.secrets).toEqual({ supported: true });
    expect(withoutSecretRegistration(local).features.secrets).toEqual({
      supported: false,
      reason: "secret_registration_unavailable",
    });
    const remote = describeSessionCapabilities({ transport: "remote", role: "owner", capability: "full" });
    expect(withoutSecretRegistration(remote)).toBe(remote);
    expect(remote.features.dialogs).toEqual({ supported: true });
    expect(
      describeSessionCapabilities({ transport: "remote", role: "owner", capability: "read" }).features
        .dialogs,
    ).toEqual({ supported: false, reason: "read_capability" });
  });
});
