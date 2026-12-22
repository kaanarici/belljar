// SPDX-License-Identifier: Apache-2.0
// Handle-only MCP secret tools: list handle metadata, fill secret handles, and fill RFC 6238 TOTP codes.
// Plaintext values are never accepted as tool arguments and never returned in tool output.
import { isValidSecretName } from "@belljar/contracts";
import type {
  ActReceipt,
  BrowserSession,
  FillSecretOptions,
  ReturnSnapshotMode,
  SecretHandle,
} from "@belljar/sdk";
import { bool, enumStr, integer, readOnly, sessionSchema } from "./mcp-actions.ts";
import * as McpRegistry from "./mcp-registry.ts";
import {
  dynamicSummary,
  opt,
  str,
  type ToolArgs,
  type ToolDef,
  ToolError,
  type ToolResult,
  textResult,
  treeResult,
} from "./mcp-tools.ts";

const FILL_MODES = ["fill", "type"] as const;
const SNAPSHOT_MODES = ["none", "diff", "full"] as const;

function formatHandle(handle: SecretHandle) {
  return {
    name: handle.name,
    allowedOrigins: [...handle.allowedOrigins],
    ...(handle.type ? { type: handle.type } : {}),
  };
}

function parseMode(args: ToolArgs): FillSecretOptions["mode"] {
  const raw = args.str("mode");
  if (raw === undefined) return undefined;
  if (raw === "fill" || raw === "type") return raw;
  throw new ToolError(`mode must be one of ${FILL_MODES.join(", ")}`);
}

function parseSnapshotMode(args: ToolArgs): ReturnSnapshotMode {
  const raw = args.str("returnSnapshot");
  if (raw === undefined) return "diff";
  if (raw === "none" || raw === "diff" || raw === "full") return raw;
  throw new ToolError(`returnSnapshot must be one of ${SNAPSHOT_MODES.join(", ")}`);
}

function fillInputSchema(secretDescription: string) {
  return sessionSchema(
    {
      target: str("@eN ref or CSS selector of the target input field"),
      secret: str(secretDescription),
      snapshotId: integer(0, undefined, "Snapshot the @eN ref came from"),
      timeoutMs: integer(0),
      mode: enumStr(FILL_MODES, 'Input mode: "fill" (default) or "type" (keystrokes with per-key checks)'),
      submit: bool("Press Enter on the target field after filling"),
      returnSnapshot: enumStr(
        SNAPSHOT_MODES,
        'Post-action snapshot mode: "diff" (default), "full", or "none"',
      ),
    },
    "target",
    "secret",
  );
}

async function runHandleFill(
  reg: McpRegistry.SessionRegistry,
  args: ToolArgs,
  kind: "secret" | "totp",
): Promise<ToolResult> {
  const sessionId = args.need("sessionId");
  const target = args.need("target");
  const secret = args.need("secret");
  if (!isValidSecretName(secret)) {
    throw new ToolError("secret must be a registered handle name (1-64 chars of [A-Za-z0-9_.-])");
  }
  const mode = parseMode(args);
  const submit = args.bool("submit") === true;
  const returnSnapshot = parseSnapshotMode(args);
  const snapshotId = args.num("snapshotId");
  const timeoutMs = args.num("timeoutMs");
  const entry = await reg.liveEntry(sessionId);
  const { session } = entry;
  const fillOptions: FillSecretOptions = {
    throwOnRefusal: false,
    returnSnapshot: submit ? "none" : returnSnapshot,
    ...opt("mode", mode),
    ...opt("snapshotId", snapshotId),
    ...opt("timeoutMs", timeoutMs),
  };
  const known = kind === "totp" && (await session.listSecrets()).find(({ name }) => name === secret);
  if (kind === "totp" && !(known && known.type === "totp"))
    throw new ToolError(
      `"${secret}" is not a registered TOTP secret`,
      known ? "invalid_secret" : "unknown_secret",
    );
  const receipt: ActReceipt = await session.fillSecret(target, secret, fillOptions);

  let finalReceipt = receipt;
  let snap = receipt.snapshot;
  let submitStatus:
    | {
        readonly ok: boolean;
        readonly alreadySubmitted?: boolean;
        readonly outcome?: string;
        readonly effect?: string;
        readonly error?: string;
        readonly refusalReason?: string;
      }
    | undefined;
  if (submit && receipt.ok) {
    const pressReceipt = await session.act(
      {
        op: "press",
        target,
        key: "Enter",
        ...opt("snapshotId", snapshotId),
        ...opt("timeoutMs", timeoutMs),
      },
      { throwOnRefusal: false, returnSnapshot },
    );
    const pressReason = pressReceipt.evidence?.reason;
    const autoSubmitted =
      !pressReceipt.ok &&
      (pressReason === "stale_snapshot" ||
        pressReason === "target_not_found" ||
        pressReason === "element_detached");
    if (autoSubmitted) {
      submitStatus = { ok: true, alreadySubmitted: true, refusalReason: pressReason };
      snap =
        returnSnapshot === "none"
          ? undefined
          : await session.snapshot({ diff: returnSnapshot === "diff" }).catch(() => pressReceipt.snapshot);
    } else {
      finalReceipt = pressReceipt;
      snap = pressReceipt.snapshot;
      submitStatus = {
        ok: pressReceipt.ok,
        effect: pressReceipt.effect,
        outcome: pressReceipt.outcome,
        ...opt("error", pressReceipt.error),
        ...opt("refusalReason", pressReason),
      };
    }
  }

  if (snap) {
    entry.url = snap.url;
    await reg.refreshDynamic(sessionId, entry, snap.webMcpTools);
  }
  const meta: Record<string, unknown> = {
    ...dynamicSummary(entry),
    ok: finalReceipt.ok,
    effect: finalReceipt.effect,
    outcome: finalReceipt.outcome,
    handle: secret,
    ...(kind === "totp" ? { kind: "totp" } : {}),
    fill: {
      ok: receipt.ok,
      effect: receipt.effect,
      outcome: receipt.outcome,
      ...opt("error", receipt.error),
      ...opt("refusalReason", receipt.evidence?.reason),
    },
    ...(submitStatus ? { submitted: submitStatus.ok, submit: submitStatus } : {}),
    ...opt("error", finalReceipt.error),
    ...opt("refusalReason", finalReceipt.evidence?.reason),
    ...(snap ? { snapshot: { snapshotId: snap.snapshotId, diffMode: snap.diffMode } } : {}),
    expiresInMs: McpRegistry.expiresInMs(entry),
  };
  return treeResult(meta, snap?.tree);
}

/** Handle-only secret tools (`browser_list_secrets`, `browser_fill_secret`, `browser_totp`). */
export function secretTools(reg: McpRegistry.SessionRegistry): ToolDef[] {
  return [
    {
      name: "browser_list_secrets",
      description:
        "List secret handles available to this session (names, allowed origins, whether it makes TOTP codes). Never returns secret values.",
      inputSchema: sessionSchema(),
      annotations: readOnly("List session secret handles"),
      run: reg.withSession(async (session: BrowserSession, _args, entry) => {
        const handles = await session.listSecrets();
        return textResult({
          secrets: handles.map(formatHandle),
          expiresInMs: McpRegistry.expiresInMs(entry),
        });
      }),
    },
    {
      name: "browser_fill_secret",
      description:
        "Fill a registered secret into a form input by handle name only (never pass raw passwords or tokens). Refused off allowed origins.",
      inputSchema: fillInputSchema(
        "Registered secret handle name from browser_list_secrets (never a raw value)",
      ),
      annotations: {
        title: "Fill secret by handle",
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      run: (args) => runHandleFill(reg, args, "secret"),
    },
    {
      name: "browser_totp",
      description:
        "Generate and fill a fresh 6-digit RFC 6238 TOTP code for a registered TOTP secret handle. The seed and generated code are never returned.",
      inputSchema: fillInputSchema(
        "Registered TOTP secret handle name (type: totp) from browser_list_secrets",
      ),
      annotations: {
        title: "Fill TOTP code by handle",
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      run: (args) => runHandleFill(reg, args, "totp"),
    },
  ];
}
