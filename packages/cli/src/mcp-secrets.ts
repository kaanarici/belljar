// SPDX-License-Identifier: Apache-2.0
// The MCP tool for secrets. A model knows their names. No value ever goes in or out here.
import { type ActionTarget, hasFailed, ignored, isValidSecretName } from "@belljar/contracts";

import type { ActReceipt } from "@belljar/sdk";
import { LOOKS, type McpSessions, unknownSecret } from "./mcp-sessions.ts";
import { answerOf, bool, CHANGING, invalid, loose, oneOf, type Tool, text, whole } from "./mcp-tool.ts";

/** Many forms send themselves after the last digit. Then the field is gone before Enter reaches it. */
const GONE = ["stale_snapshot", "target_not_found", "element_detached"];

const resultOf = ({ ok, effect, outcome, error, evidence }: ActReceipt) => ({
  ok,
  effect,
  outcome: outcome === "ok" ? undefined : outcome,
  error,
  refusalReason: evidence?.reason,
});

export const secretTool = (sessions: McpSessions): Tool =>
  sessions.tool({
    name: "browser_fill_secret",
    description:
      "Fill a password, key or TOTP code by its name from browser_open. You never see it, and it is only filled on its own sites.",
    fields: {
      target: loose<ActionTarget>("", ...["string", "object"]),
      secret: text(),
      submit: bool("Press Enter"),
      mode: oneOf(["fill", "type"]),
      snapshot: bool(),
      timeoutMs: whole(0),
    },
    needs: ["target", "secret"],
    hints: CHANGING,
    async run(on, { target, secret, submit = false, snapshot, mode, ...step }) {
      if (!isValidSecretName(secret))
        throw invalid("secret must be a registered handle name (1-64 chars of [A-Za-z0-9_.-])");
      const { session } = on;
      const all = await session.listSecrets();
      const known = all.find(({ name }) => name === secret);
      if (!known)
        throw unknownSecret(
          secret,
          all.map(({ name }) => name),
        );
      const returnSnapshot = LOOKS[`${snapshot}`];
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
          secret,
          kind: known.type === "totp" ? known.type : undefined,
          fill: pressed && resultOf(filled),
          submit: submission,
          url: page?.url,
          snapshot: page && { snapshotId: page.snapshotId, diffMode: page.diffMode },
        },
        page,
        snapshot === true,
      );
      return answerOf(hasFailed(last), shown);
    },
  });
