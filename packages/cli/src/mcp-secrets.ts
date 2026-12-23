// SPDX-License-Identifier: Apache-2.0
// MCP tools for secrets. A model knows their names. No value ever goes in or out here.
import { type ActionTarget, hasFailed, ignored, isValidSecretName } from "@belljar/contracts";

import type { ActReceipt } from "@belljar/sdk";
import { CliError } from "./command.ts";
import type { McpSessions } from "./mcp-sessions.ts";
import {
  answer,
  answerOf,
  bool,
  changing,
  invalid,
  looking,
  loose,
  oneOf,
  type Tool,
  text,
  whole,
} from "./mcp-tool.ts";

/** Many forms send themselves after the last digit. Then the field is gone before Enter reaches it. */
const GONE = ["stale_snapshot", "target_not_found", "element_detached"];

const resultOf = ({ ok, effect, outcome, error, evidence }: ActReceipt) => ({
  ok,
  effect,
  outcome,
  error,
  refusalReason: evidence?.reason,
});

const fillTool = (sessions: McpSessions, isTotp: boolean): Tool =>
  sessions.tool({
    name: isTotp ? "browser_totp" : "browser_fill_secret",
    description: isTotp
      ? "Generate and fill a fresh 6-digit RFC 6238 TOTP code for a registered TOTP secret handle. The seed and generated code are never returned."
      : "Fill a registered secret into a form input by handle name only (never pass raw passwords or tokens). Refused off allowed origins.",
    fields: {
      target: loose<ActionTarget>(
        "The input field: @eN ref, { role?, name?, exact? }, or CSS selector",
        ...["string", "object"],
      ),
      secret: text(
        isTotp
          ? "Registered TOTP secret handle name (type: totp) from browser_list_secrets"
          : "Registered secret handle name from browser_list_secrets (never a raw value)",
      ),
      snapshotId: whole(0, undefined, "Snapshot the @eN ref came from"),
      timeoutMs: whole(0),
      mode: oneOf(
        ["fill", "type"],
        'Input mode: "fill" (default) or "type" (keystrokes with per-key checks)',
      ),
      submit: bool("Press Enter on the target field after filling"),
      returnSnapshot: oneOf(
        ["none", "diff", "full"],
        'Post-action snapshot mode: "diff" (default), "full", or "none"',
      ),
    },
    needs: ["target", "secret"],
    hints: changing(isTotp ? "Fill TOTP code by handle" : "Fill secret by handle"),
    async run(on, { target, secret, submit = false, returnSnapshot = "diff", mode, ...step }) {
      if (!isValidSecretName(secret))
        throw invalid("secret must be a registered handle name (1-64 chars of [A-Za-z0-9_.-])");
      const { session } = on;
      const known = isTotp ? (await session.listSecrets()).find(({ name }) => name === secret) : undefined;
      if (isTotp && known?.type !== "totp")
        throw new CliError(
          known ? "invalid_secret" : "unknown_secret",
          `"${secret}" is not a registered TOTP secret`,
        );
      const quietly = { throwOnRefusal: false } as const;
      const filled = await session.fillSecret(target, secret, {
        ...quietly,
        ...step,
        mode,
        returnSnapshot: submit ? "none" : returnSnapshot,
      });
      const pressed =
        submit && filled.ok
          ? await session.act({ op: "press", target, key: "Enter", ...step }, { ...quietly, returnSnapshot })
          : undefined;
      const reason = pressed?.evidence?.reason;
      const alreadySubmitted = Boolean(pressed && !pressed.ok && reason && GONE.includes(reason));
      const last = pressed && !alreadySubmitted ? pressed : filled;
      let page = last.snapshot;
      if (alreadySubmitted && returnSnapshot !== "none")
        page =
          (await session.snapshot({ diff: returnSnapshot === "diff" }).catch(ignored("mcp: snapshot"))) ??
          undefined;
      const submission =
        pressed &&
        (alreadySubmitted ? { ok: true, alreadySubmitted, refusalReason: reason } : resultOf(pressed));
      const shown = await on.show(
        {
          ...resultOf(last),
          handle: secret,
          kind: isTotp ? "totp" : undefined,
          fill: resultOf(filled),
          submitted: submission?.ok,
          submit: submission,
          snapshot: page && { snapshotId: page.snapshotId, diffMode: page.diffMode },
        },
        page,
      );
      return answerOf(hasFailed(last), shown);
    },
  });

export const secretTools = (sessions: McpSessions): Tool[] => [
  sessions.tool({
    name: "browser_list_secrets",
    description:
      "List secret handles available to this session (names, allowed origins, whether it makes TOTP codes). Never returns secret values.",
    hints: looking("List session secret handles"),
    async run({ session, expiresInMs }) {
      const secrets = (await session.listSecrets()).map(({ name, allowedOrigins, type }) => ({
        name,
        allowedOrigins,
        type,
      }));
      return answer({ secrets, expiresInMs });
    },
  }),
  fillTool(sessions, false),
  fillTool(sessions, true),
];
