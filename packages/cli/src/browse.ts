// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type * as Contracts from "@belljar/contracts";
import {
  canonicalWireJson,
  describeSessionCapabilities,
  parseCatalogCliInput,
  SESSION_FEATURES,
  summarizeSessionCapabilities,
} from "@belljar/contracts";
import { getTrimmedString } from "./args.ts";
import { runAgentCommand } from "./browse-agent.ts";
import { type BrowseRequest, browseUsage, parseBrowse } from "./browse-args.ts";
import { listSessions, recoverLocalBrowseEndpoint, retireCursor, sessionEnd } from "./browse-daemon.ts";
import { type DurableFlags, parseDurableFlags, runEffectCommand } from "./browse-effect.ts";
import { FILE_SUBCOMMANDS, runFilesCommand } from "./browse-files.ts";
import { openSession } from "./browse-open.ts";
import { runRecordingCommand } from "./browse-recording.ts";
import { runSemanticCommand, SEMANTIC_SUBCOMMANDS } from "./browse-semantic.ts";
import * as Browse from "./browse-state.ts";
import { runBrowseTraceCommand } from "./browse-trace.ts";
import { parseJson, requestOp, wireExit } from "./browse-wire.ts";
import { parseHumanizeActionFlags } from "./stealth-flags.ts";

/** One line per JS dialog an action answered, so none is ever swallowed silently. */
function describeDialogs(dialogs: readonly Contracts.JavaScriptDialogEvent[] | undefined): string {
  return (dialogs ?? [])
    .map((d) => `\nDialog ${d.type} ${JSON.stringify(d.message)} ${d.handledAction}`)
    .join("");
}

function readAllStdin(): string {
  return readFileSync(0, "utf8").replace(/\r?\n$/, "");
}
export async function runBrowseCommand(argv: readonly string[]): Promise<number> {
  const command = parseBrowse(argv);
  if (typeof command === "number") return command;
  if (command.sub === "ls") return listSessions(command.runtimeDir, command.values.json === true);
  if (command.sub === "open") return openSession(command);
  if (command.sub === "effect" || command.sub === "settle") return runEffectCommand(command);
  return Browse.withFileLock(command.lockPath, 15000, () => useSession(command));
}
function createRunner(
  { fail, runtimeDir, sessionName }: BrowseRequest,
  cursor: Browse.BrowseSessionCursor,
  bearer: string,
  effectiveEndpoint: string,
) {
  return async <K extends Contracts.OpName>(
    op: K,
    args: Contracts.OpMap[K]["args"],
    isMutation: boolean,
    durable?: DurableFlags,
  ): Promise<{ ok: true; reply: Contracts.OpReply<K> } | { ok: false; exitCode: number }> => {
    const payloadHash = createHash("sha256").update(canonicalWireJson({ op, args })).digest("hex");
    let opKey: string = durable?.key ?? randomUUID();
    if (isMutation && !durable) {
      if (cursor.pendingOp && cursor.pendingOp.hash === payloadHash) {
        opKey = cursor.pendingOp.key;
      } else {
        cursor.pendingOp = { key: opKey, hash: payloadHash };
        Browse.writeSessionCursor(runtimeDir, sessionName, cursor);
      }
    }

    const res = await requestOp(effectiveEndpoint, cursor, bearer, opKey, op, args, durable?.run);
    if (!res.ok) {
      // A keyed action whose reply never arrived may have been sent: report it as unknown, never as failed.
      if (durable && res.error === null)
        return {
          ok: false,
          exitCode: fail("action_unknown_after_dispatch", res.message, Browse.EXIT_AMBIGUOUS),
        };
      const over = res.error ? undefined : await sessionEnd(runtimeDir, { cursor, bearer });
      if (over) {
        Browse.clearSessionCursor(runtimeDir, sessionName);
        return { ok: false, exitCode: fail("lease_expired", over, Browse.EXIT_STALE_OR_EXPIRED) };
      }
      const code = res.error?.error.code;
      if (res.status === 410 || code === "lease_expired" || code === "lease_lost")
        Browse.clearSessionCursor(runtimeDir, sessionName);
      const exitCode = wireExit(res);
      fail(code ?? "op_failed", res.message, exitCode);
      return { ok: false, exitCode };
    }

    cursor.latestSnapshotId = res.data.meta.latestSnapshotId;
    cursor.humanInteractionSeq = res.data.meta.humanInteractionSeq;
    if (res.data.meta.turn !== undefined) cursor.turn = res.data.meta.turn;
    cursor.pendingOp = undefined;
    cursor.updatedAtMs = Date.now();
    Browse.writeSessionCursor(runtimeDir, sessionName, cursor);
    return { ok: true, reply: res.data };
  };
}
async function useSession(command: BrowseRequest) {
  const { runtimeDir, sessionName, explicitEndpoint, sub, values, keyOpt, fail, success, badRequest } =
    command;
  const loaded = Browse.readSessionCursor(runtimeDir, sessionName);
  if (!loaded) {
    return fail(
      "no_active_session",
      `No active session "${sessionName}". Run "belljar browse open <url>" first.`,
      Browse.EXIT_STALE_OR_EXPIRED,
    );
  }
  const { cursor, bearer } = loaded;
  const effectiveEndpoint = explicitEndpoint
    ? new URL(explicitEndpoint).origin
    : sub === "close"
      ? cursor.endpoint
      : await recoverLocalBrowseEndpoint(runtimeDir, cursor, keyOpt);

  if (sub === "close") {
    const retired = await retireCursor(runtimeDir, sessionName, cursor, effectiveEndpoint, keyOpt);
    if (!retired.ok) return fail(retired.code, retired.message, retired.exitCode);
    if (retired.alreadyEnded)
      return success(
        { alreadyEnded: true },
        `Session "${sessionName}" was already retired or expired; cleared local cursor.`,
      );
    return success(
      { retirement: retired.receipt },
      `Closed session "${sessionName}" (lease=${cursor.leaseId})`,
    );
  }

  // `browse` always drives the daemon over HTTP with the full owner grant from `open`.
  const capabilities = describeSessionCapabilities({
    surface: "cli",
    transport: "remote",
    role: "owner",
    capability: "full",
    readOnly: cursor.readOnly === true,
  });
  if (sub === "capabilities") {
    const text = SESSION_FEATURES.map((f) => {
      const support = capabilities.features[f];
      return `${f.padEnd(20)}${support.supported ? "yes" : `no (${support.reason})`}`;
    });
    return success(
      { capabilities },
      [`${"readOnly".padEnd(20)}${capabilities.readOnly}`, ...text].join("\n"),
    );
  }
  if (sub === "recording") return runRecordingCommand(command, cursor, bearer, effectiveEndpoint);
  if (sub === "trace") return runBrowseTraceCommand(command, cursor, bearer, effectiveEndpoint);
  const runOp = createRunner(command, cursor, bearer, effectiveEndpoint);
  if (SEMANTIC_SUBCOMMANDS.has(sub)) return runSemanticCommand(command, runOp, cursor);
  if (FILE_SUBCOMMANDS.has(sub)) return runFilesCommand(command, cursor, bearer, effectiveEndpoint, runOp);
  if (sub === "task") return runAgentCommand(command, runOp, cursor);
  if (sub === "status") {
    const res = await runOp("tabList", {}, false);
    if (!res.ok) return res.exitCode;
    const { meta, value: tabs } = res.reply;
    const expiresInMs = Math.max(0, cursor.deadlineMs - Date.now());
    return success(
      {
        leaseId: cursor.leaseId,
        generation: cursor.generation,
        endpoint: effectiveEndpoint,
        expiresInMs,
        handoffState: meta.handoffState,
        ...(meta.turn !== undefined ? { turn: meta.turn } : {}),
        ...(meta.writer ? { writer: meta.writer } : {}),
        tabs: tabs.length,
        readOnly: capabilities.readOnly,
        capabilities: summarizeSessionCapabilities(capabilities),
      },
      `Session "${sessionName}" lease=${cursor.leaseId} gen=${cursor.generation} expiresIn=${Math.round(expiresInMs / 1000)}s handoff=${meta.handoffState} turn=${meta.turn ?? "?"}${meta.writer ? ` writer=${meta.writer}` : ""} tabs=${tabs.length} readOnly=${capabilities.readOnly}`,
    );
  }
  if (sub === "snapshot") {
    const parsed = parseCatalogCliInput("snapshot", values);
    if (!parsed.ok) return badRequest(parsed.reason);
    const res = await runOp("snapshot", parsed.value, false);
    if (!res.ok) return res.exitCode;
    const text = res.reply.value.searchMatch ? res.reply.value.searchMatch.matchText : res.reply.value.tree;
    return success({ snapshot: res.reply.value }, text);
  }
  if (sub === "watch") {
    const parsed = parseCatalogCliInput("watch", values);
    if (!parsed.ok) return badRequest(parsed.reason);
    const res = await runOp("watch", parsed.value, false);
    if (!res.ok) return res.exitCode;
    const result = res.reply.value;
    const resetTag = result.reset ? ` (reset: ${result.resetReason ?? "cursor_reset"})` : "";
    const text =
      result.events.length === 0
        ? `cursor=${result.cursor}${resetTag} (no changes)`
        : result.events
            .map((ev) =>
              ev.kind === "initial"
                ? `[#${ev.seq} initial${resetTag} ${ev.url}]\n${ev.tree}`
                : `[#${ev.seq} diff ${ev.url}]\n${ev.diff}`,
            )
            .join("\n");
    return success({ watch: result }, text);
  }

  const humanizeCheck = parseHumanizeActionFlags(values);
  if (!humanizeCheck.ok) return badRequest(humanizeCheck.error);
  const humanizeOverride = humanizeCheck.value;
  const durable = parseDurableFlags(values);
  if (typeof durable === "string") return badRequest(durable);
  const actOptions = {
    ...(durable ? { expect: durable.expect } : {}),
    ...(cursor.latestSnapshotId > 0 ? { snapshotId: cursor.latestSnapshotId } : {}),
    expectedHumanInteractionSeq: cursor.humanInteractionSeq,
    ...(cursor.turn !== undefined ? { expectedTurn: cursor.turn } : {}),
    throwOnRefusal: false,
    ...(humanizeOverride !== undefined ? { humanize: humanizeOverride } : {}),
  };
  /** Runs one ActionStep; fill/type values (and their readback) never reach stdout or stderr. */
  const runStep = async (
    step: Contracts.ActionStep,
    describe: (r: Contracts.ActReceipt) => string,
  ): Promise<number> => {
    const sensitive = step.op === "fill" || step.op === "type";
    const res = await runOp("act", { step, options: actOptions }, true, durable);
    if (!res.ok) return res.exitCode;
    const receipt = res.reply.value;
    if (receipt.effect === "refused" && receipt.evidence.reason === "stale_snapshot") {
      return fail(
        "stale_snapshot",
        `Target ref is stale (snapshotId=${cursor.latestSnapshotId}). Run "belljar browse snapshot" and retry with the fresh ref.`,
        Browse.EXIT_STALE_OR_EXPIRED,
      );
    }
    if (!receipt.ok) {
      return fail(
        receipt.evidence.reason ?? "action_failed",
        `${(!sensitive && receipt.error) || `${step.op} failed (${receipt.effect})`}${describeDialogs(receipt.dialogs)}`,
      );
    }
    const shown =
      sensitive && receipt.evidence.valueReadback !== undefined
        ? { ...receipt, evidence: { ...receipt.evidence, valueReadback: "[REDACTED]" } }
        : receipt;
    return success({ receipt: shown }, `${describe(receipt)}${describeDialogs(receipt.dialogs)}`);
  };
  const usage = (line: string): number => badRequest(`Usage: belljar browse ${line}`);
  return runAction(command, runStep, usage, runOp);
}
type SessionRunner = ReturnType<typeof createRunner>;
async function runAction(
  command: BrowseRequest,
  runStep: (step: Contracts.ActionStep, describe: (r: Contracts.ActReceipt) => string) => Promise<number>,
  usage: (line: string) => number,
  runOp: SessionRunner,
) {
  const { sub, pos, values, badRequest } = command;
  const describe = (label: string) => (receipt: Contracts.ActReceipt) =>
    `${label} (effect=${receipt.effect}, url=${receipt.url})`;

  if (sub === "click" || sub === "hover") {
    const [target] = pos;
    if (!target || pos.length > 1) return usage(`${sub} <target>`);
    return runStep({ op: sub, target }, describe(`${sub === "click" ? "Clicked" : "Hovered"} ${target}`));
  }

  if (sub === "fill" || sub === "type") {
    const useStdin = values.stdin === true;
    const target = pos[0];
    const value = useStdin ? readAllStdin() : pos[1];
    if (!target || value === undefined || pos.length > (useStdin ? 1 : 2))
      return usage(`${sub} <target> [<${sub === "fill" ? "value" : "text"}> | --stdin]`);
    const step: Contracts.ActionStep =
      sub === "fill" ? { op: "fill", target, value } : { op: "type", target, text: value };
    return runStep(step, (r) => `${sub === "fill" ? "Filled" : "Typed into"} ${target} (effect=${r.effect})`);
  }

  if (sub === "select") {
    const [target, value] = pos;
    if (!target || value === undefined || pos.length > 2) return usage("select <target> <value>");
    return runStep({ op: "select", target, value }, describe(`Selected "${value}" in ${target}`));
  }

  if (sub === "press") {
    const [key, target] = pos;
    if (!key || pos.length > 2) return usage("press <key> [<target>]");
    return runStep({ op: "press", key, ...(target ? { target } : {}) }, describe(`Pressed ${key}`));
  }

  if (sub === "scroll") {
    const deltaY = Number(pos[0]);
    if (pos.length !== 1 || !Number.isFinite(deltaY)) return usage("scroll <deltaY>");
    return runStep({ op: "scroll", deltaY }, describe(`Scrolled ${deltaY}px`));
  }

  if (sub === "back" || sub === "forward") return runStep({ op: sub }, (r) => `Went ${sub} (url=${r.url})`);

  if (sub === "act") {
    if (pos.length !== 1) return usage("act '<json-step>'");
    const step = parseJson(pos[0] as string);
    if (step === undefined) return badRequest("act expects one JSON ActionStep object");
    if (
      !step ||
      typeof step !== "object" ||
      Array.isArray(step) ||
      !("op" in step) ||
      typeof step.op !== "string"
    )
      return badRequest('act step must be an object with a string "op"');
    const { op } = step;
    return runStep(step as Contracts.ActionStep, describe(`Ran ${op}`));
  }

  return runSessionCommand(command, runOp, usage);
}
async function runSessionCommand(
  command: BrowseRequest,
  runOp: SessionRunner,
  usage: (line: string) => number,
) {
  const { sub, pos, values, badRequest, success, fail, sessionName } = command;
  if (sub === "goto") {
    const [url] = pos;
    if (!url || pos.length > 1) return usage("goto <url>");
    const res = await runOp("goto", { url, options: { waitUntil: "load" } }, true);
    if (!res.ok) return res.exitCode;
    const nav = res.reply.value;
    if (nav.receipt.outcome !== "ok" || nav.finalUrl.startsWith("chrome-error://")) {
      const refused = nav.receipt.outcome === "egress_refused";
      return fail(
        refused ? "egress_refused" : "navigation_failed",
        nav.receipt.detail ?? `Navigation to ${url} failed (${nav.receipt.outcome})`,
        refused ? Browse.EXIT_UNAUTHORIZED_OR_REFUSED : Browse.EXIT_ERROR,
      );
    }
    return success(
      { url: nav.finalUrl, status: nav.status, navMs: nav.navMs },
      `Navigated to ${nav.finalUrl} (status=${nav.status ?? "n/a"})`,
    );
  }

  if (sub === "screenshot") {
    const res = await runOp("controlScreenshot", {}, false);
    if (!res.ok) return res.exitCode;
    const outPath =
      getTrimmedString(values.out) ??
      join(mkdtempSync(join(tmpdir(), "belljar-screenshot-")), `${sessionName}.png`);
    mkdirSync(dirname(outPath), { recursive: true });
    const png = Buffer.from(res.reply.value.base64, "base64");
    writeFileSync(outPath, png, { mode: 0o600 });
    return success({ outPath, bytes: png.length }, outPath);
  }

  if (sub === "tabs") {
    const [action = "list", arg] = pos;
    if (pos.length > 2) return usage("tabs [list | new [url] | switch <targetId> | close <targetId>]");
    if (action === "new") {
      const res = await runOp("tabOpen", arg ? { url: arg } : {}, true);
      if (!res.ok) return res.exitCode;
    } else if (action === "switch" || action === "close") {
      if (!arg) return usage(`tabs ${action} <targetId>`);
      const res = await runOp(action === "switch" ? "tabSwitch" : "tabClose", { targetId: arg }, true);
      if (!res.ok) return res.exitCode;
    } else if (action !== "list") {
      return usage("tabs [list | new [url] | switch <targetId> | close <targetId>]");
    }
    const list = await runOp("tabList", {}, false);
    if (!list.ok) return list.exitCode;
    const tabs = list.reply.value;
    return success(
      { tabs },
      tabs.map((t) => `${t.active ? "*" : " "} ${t.targetId}  ${t.url}  ${t.title}`).join("\n"),
    );
  }

  if (sub === "dialog") {
    const [action] = pos;
    const text = getTrimmedString(values.text);
    const persist = values.persist === true;
    if ((action !== "accept" && action !== "dismiss") || pos.length > 1)
      return usage("dialog accept|dismiss [--text <promptText>] [--persist]");
    if ((text !== undefined || persist) && action !== "accept")
      return badRequest("--text and --persist only apply to dialog accept");
    // Accept answers just the next dialog unless --persist, so a later surprise confirm() is dismissed.
    const policy: Contracts.JavaScriptDialogWirePolicy =
      action === "dismiss"
        ? "dismiss"
        : {
            accept: true,
            ...(text !== undefined ? { promptText: text } : {}),
            ...(persist ? {} : { once: true }),
          };
    const res = await runOp("setDialogPolicy", { policy }, true);
    if (!res.ok) return res.exitCode;
    const scope =
      action === "dismiss"
        ? "Later dialogs will be dismissed"
        : persist
          ? "Later dialogs will be accepted"
          : "The next dialog will be accepted, later ones dismissed";
    return success(
      { policy },
      `${scope}${text !== undefined ? ` (prompt text ${JSON.stringify(text)})` : ""}`,
    );
  }

  if (sub === "dialogs") {
    const res = await runOp("dialogs", {}, false);
    if (!res.ok) return res.exitCode;
    const dialogs = res.reply.value;
    return success({ dialogs }, dialogs.length > 0 ? describeDialogs(dialogs).slice(1) : "No dialogs");
  }

  if (sub === "resume" || sub === "stop" || sub === "handoff") return runHandoffCommand(command, runOp);

  if (sub === "export-api") {
    const outPath = getTrimmedString(values.out);
    if (!outPath) return badRequest("Usage: belljar browse export-api --out <path>");
    const res = await runOp("exportApiSpec", {}, false);
    if (!res.ok) return res.exitCode;
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(res.reply.value, null, 2)}\n`, "utf8");
    return success(
      { outPath, endpointCount: res.reply.value.endpoints.length },
      `Exported ${res.reply.value.endpoints.length} API endpoint(s) to ${outPath}`,
    );
  }

  return badRequest(`Unknown browse subcommand: ${sub}\n\n${browseUsage()}`);
}

/** `handoff`, `resume` (control back with a fresh snapshot) and `stop` (every writer, at once). */
async function runHandoffCommand(
  { sub, values, badRequest, success, sessionName }: BrowseRequest,
  runOp: SessionRunner,
): Promise<number> {
  if (sub === "resume") {
    const res = await runOp("handoffResume", values.reviewed === true ? { reviewed: true } : {}, true);
    if (!res.ok) return res.exitCode;
    const { turn, interval, snapshot } = res.reply.value;
    const held = interval
      ? ` (${interval.writer} made ${interval.writes} write(s): ${interval.outcome})`
      : "";
    return success(
      {
        state: res.reply.meta.handoffState,
        turn,
        ...(interval ? { interval } : {}),
        ...(snapshot ? { snapshot } : {}),
      },
      `Automation resumed at turn ${turn}${held}. Fresh snapshot ${snapshot?.snapshotId ?? "?"}:\n${snapshot?.tree ?? ""}`,
    );
  }

  if (sub === "stop") {
    const res = await runOp("handoffStop", {}, true);
    if (!res.ok) return res.exitCode;
    return success(
      { state: res.reply.value.state, turn: res.reply.value.turn },
      `Every writer stopped. Run belljar browse resume --session ${sessionName} to continue.`,
    );
  }

  if (sub === "handoff") {
    const raw = getTrimmedString(values.reason) ?? "manual";
    const reasons: Contracts.HandoffReason[] = [
      "manual",
      "auth_required",
      "interactive_challenge",
      "security_block",
    ];
    const reason = reasons.find((value) => value === raw);
    if (!reason) return badRequest(`Invalid --reason: "${raw}" (expected ${reasons.join("|")})`);
    const res = await runOp("handoffPause", { reason }, true);
    if (!res.ok) return res.exitCode;
    return success(
      { state: res.reply.value.state },
      `Automation paused. Run belljar browse resume --session ${sessionName} to continue.`,
    );
  }

  return badRequest(`Unknown handoff subcommand: ${sub}`);
}
