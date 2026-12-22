import { describe, expect, test } from "bun:test";
import {
  ActionUnknownAfterDispatchError,
  BelljarError,
  ControlAuthError,
  EgressRefusedError,
  IncompleteCloseError,
  LeaseExpiredError,
  REFUSAL_HOOK_REASONS,
  SecretVaultError,
  StaleGenerationError,
  TabError,
  UnconfirmedProcessExitError,
} from "@belljar/contracts";

describe("BelljarError", () => {
  test("every contract error is a BelljarError with its own name, stable code, and retryable flag", () => {
    const cases: Array<[BelljarError, string, string]> = [
      [
        new EgressRefusedError("https://x.test/", "origin_not_allowed"),
        "EgressRefusedError",
        "EGRESS_REFUSED",
      ],
      [new TabError("tab_not_found"), "TabError", "TAB_ERROR"],
      [new SecretVaultError("unknown_secret", "x"), "SecretVaultError", "unknown_secret"],
      [
        new ControlAuthError("capability_exceeded", "lease-1", "x"),
        "ControlAuthError",
        "CONTROL_AUTH_FAILED",
      ],
      [
        new ActionUnknownAfterDispatchError("click", "a1", "pipe"),
        "ActionUnknownAfterDispatchError",
        "ACTION_UNKNOWN_AFTER_DISPATCH",
      ],
      [new LeaseExpiredError("lease-1", 5), "LeaseExpiredError", "LEASE_EXPIRED"],
      [new StaleGenerationError("lease-1", 1, 2), "StaleGenerationError", "STALE_GENERATION"],
      [
        new UnconfirmedProcessExitError("chrome", 42),
        "UnconfirmedProcessExitError",
        "UNCONFIRMED_PROCESS_EXIT",
      ],
      [new IncompleteCloseError([]), "IncompleteCloseError", "INCOMPLETE_CLOSE"],
    ];
    for (const [error, name, code] of cases) {
      expect(error).toBeInstanceOf(BelljarError);
      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe(name);
      expect(error.code).toBe(code);
      expect(error.retryable).toBe(false);
      expect(error.stack).toContain(name);
    }
    // Existing fields survive the new base.
    const egress = new EgressRefusedError("https://x.test/", "origin_not_allowed");
    expect(egress.outcome).toBe("egress_refused");
    expect(egress.reason).toBe("origin_not_allowed");
  });

  test("subclasses can declare retryable errors and keep a cause", () => {
    class Busy extends BelljarError {
      readonly code = "BUSY";
    }
    const cause = new Error("root");
    const busy = new Busy("try later", { retryable: true, cause });
    expect(busy.retryable).toBe(true);
    expect(busy.cause).toBe(cause);
    expect(busy.message).toBe("try later");
  });

  test("onRefusal fires for every actionability refusal", () => {
    expect(REFUSAL_HOOK_REASONS.map(String).sort()).toEqual(
      [
        "ambiguous_ref",
        "expect_unmet",
        "node_detached",
        "stale_snapshot",
        "target_disabled",
        "target_invisible",
        "target_not_found",
        "target_occluded",
        "target_unstable",
      ].sort(),
    );
  });
});
