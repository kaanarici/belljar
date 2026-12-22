// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type * as Contracts from "@belljar/contracts";
import { SecretVaultError } from "@belljar/contracts";
import { SecretVault } from "@belljar/engine";
import { createSessionSecretBackend, fillSessionTotp } from "../src/session-secrets.ts";

const API = "https://api.example.test";

describe("SDK session secrets (zero Chrome)", () => {
  test("fillSessionTotp validates handle existence and type: totp before calling act", async () => {
    const acts: Contracts.ActionStep[] = [];
    const handles: Contracts.SecretHandle[] = [
      { name: "pw", allowedOrigins: [API] },
      { name: "otp", allowedOrigins: [API], type: "totp" },
    ];
    const act = async (step: Contracts.ActionStep) => {
      acts.push(step);
      return { ok: true, effect: "applied", outcome: "ok" } as unknown as Contracts.ActReceipt;
    };

    await expect(fillSessionTotp(async () => handles, act, "#otp", "missing")).rejects.toMatchObject({
      code: "unknown_secret",
    });
    await expect(fillSessionTotp(async () => handles, act, "#otp", "pw")).rejects.toMatchObject({
      code: "invalid_secret",
    });
    expect(acts).toHaveLength(0);

    const receipt = await fillSessionTotp(async () => handles, act, "#otp", "otp", { mode: "type" });
    expect(receipt.ok).toBe(true);
    expect(acts).toEqual([{ op: "type", target: "#otp", secret: "otp" }]);
  });

  test("session backend rejects foreign principalId, protects foreign browserVault scopes, and restores on arm failure", async () => {
    const browserVault = new SecretVault();
    browserVault.register("shared_global", "global-secret-111", { allowedOrigins: [API] });
    browserVault.register("tenant_b_sec", "other-tenant-222", {
      allowedOrigins: [API],
      principalId: "tenant-b",
    });
    let failArm = false;
    const control = {
      role: "owner",
      capability: "full",
      async ensureSecretGuardsArmed() {
        if (failArm) throw new Error("arm boom");
      },
    } as unknown as Contracts.BrowserControl;
    const lease = { leaseId: "l1", generation: 1, principalId: "tenant-a" } as Contracts.ReadyLease;

    // Custom-provider fallback (localProvider === null):
    const fallback = createSessionSecretBackend({
      control,
      lease,
      localProvider: null,
      browserVault,
      secretTripwireWired: true,
    });
    await expect(
      fallback.register("bad_p", "secret-val-123", { allowedOrigins: [API], principalId: "tenant-b" }),
    ).rejects.toBeInstanceOf(SecretVaultError);
    await expect(
      fallback.register("shared_global", "overwrite-123", { allowedOrigins: [API] }),
    ).rejects.toBeInstanceOf(SecretVaultError);
    await expect(
      fallback.register("tenant_b_sec", "overwrite-123", { allowedOrigins: [API] }),
    ).rejects.toBeInstanceOf(SecretVaultError);
    await expect(fallback.delete("shared_global")).rejects.toBeInstanceOf(SecretVaultError);
    await expect(fallback.delete("tenant_b_sec")).rejects.toBeInstanceOf(SecretVaultError);

    // Replace rollback restores prior tenant-a secret cleanly.
    await fallback.register("mine", "mine-v1-111111", { allowedOrigins: [API] });
    failArm = true;
    await expect(fallback.register("mine", "mine-v2-222222", { allowedOrigins: [API] })).rejects.toThrow(
      "arm boom",
    );
    failArm = false;
    expect(browserVault.resolveForOrigin("mine", API, "tenant-a")).toBe("mine-v1-111111");

    // Built-in localProvider: deleteSecret on a browserVault-only secret throws clear guidance instead of false.
    const leaseVault = new SecretVault(browserVault);
    const fakeLocal = { leaseVault: () => leaseVault } as unknown as Parameters<
      typeof createSessionSecretBackend
    >[0]["localProvider"];
    const builtIn = createSessionSecretBackend({
      control,
      lease,
      localProvider: fakeLocal,
      browserVault,
      secretTripwireWired: true,
    });
    await expect(builtIn.delete("shared_global")).rejects.toThrow("browser.deleteSecret");
  });
});
