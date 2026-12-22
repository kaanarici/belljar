import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import type { ControlState } from "./control-state.ts";
import { redactUrl } from "./egress.ts";

type DialogState = Pick<
  ControlState,
  | "cdp"
  | "ownedSessions"
  | "frames"
  | "dialogPolicy"
  | "dialogEvents"
  | "closed"
  | "addUnsubscriber"
  | "ensureOpen"
  | "assertMutationAllowed"
>;

const MAX_DIALOG_EVENTS = 100;
const DIALOG_HANDLER_TIMEOUT_MS = 5_000;
const DIALOG_TYPES: ReadonlySet<string> = new Set<Contracts.JavaScriptDialogType>([
  "alert",
  "confirm",
  "prompt",
  "beforeunload",
]);

function defaultDialogDecision(
  type: Contracts.JavaScriptDialogType,
  policy: "dismiss" | "accept",
): Contracts.JavaScriptDialogDecision {
  // Dismissing `beforeunload` would cancel the navigation an agent asked for.
  return { accept: policy === "accept" || type === "beforeunload" };
}

/** Answers every native JS dialog on a lease tab or frame so `alert`/`confirm`/`prompt` never hang an agent. */
export function installDialogHandler(ctx: DialogState): void {
  ctx.addUnsubscriber(
    ctx.cdp.on("Page.javascriptDialogOpening", (params, sid) => {
      if (sid !== undefined && (ctx.ownedSessions.has(sid) || ctx.frames.has(sid)))
        void answerDialog(ctx, sid, params);
    }),
  );
}

async function answerDialog(ctx: DialogState, sid: string, params: Record<string, unknown>): Promise<void> {
  const openedAtMs = Date.now();
  const rawType = String(params.type ?? "alert");
  const type: Contracts.JavaScriptDialogType = DIALOG_TYPES.has(rawType)
    ? (rawType as Contracts.JavaScriptDialogType)
    : "alert";
  const info: Contracts.JavaScriptDialogInfo = {
    type,
    message: typeof params.message === "string" ? params.message : "",
    url: redactUrl(typeof params.url === "string" ? params.url : ""),
    ...(typeof params.defaultPrompt === "string" ? { defaultPrompt: params.defaultPrompt } : {}),
  };
  const policy = ctx.dialogPolicy;
  let decision = defaultDialogDecision(type, policy === "accept" ? "accept" : "dismiss");
  if (typeof policy === "function") {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const custom = await Promise.race([
        Promise.resolve().then(() => policy({ ...info })),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), DIALOG_HANDLER_TIMEOUT_MS);
        }),
      ]);
      if (custom && typeof custom.accept === "boolean") decision = custom;
    } catch {
      // a failing handler falls back to the default answer
      debuglog("belljar")("control-dialogs: Dialog handler unavailable");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  if (ctx.closed) return;
  const promptText =
    decision.accept && type === "prompt" ? (decision.promptText ?? info.defaultPrompt ?? "") : undefined;
  // Before the answer leaves: the page only runs on after it arrives.
  const timestampMs = Date.now();
  try {
    await ctx.cdp.send(
      "Page.handleJavaScriptDialog",
      { accept: decision.accept, ...(promptText !== undefined ? { promptText } : {}) },
      sid,
    );
  } catch {
    return; // already answered (another client, or the page navigated away)
  }
  ctx.dialogEvents.push({
    tab: sid,
    ...info,
    handledAction: decision.accept ? "accepted" : "dismissed",
    openedAtMs,
    timestampMs,
  });
  if (ctx.dialogEvents.length > MAX_DIALOG_EVENTS) ctx.dialogEvents.shift();
}

/** Dialogs of every tab, or of the one tab whose CDP session is `tab`. */
export function dialogEvents(ctx: DialogState, tab?: string): Contracts.JavaScriptDialogEvent[] {
  return ctx.dialogEvents.filter((e) => tab === undefined || e.tab === tab).map(({ tab: _tab, ...e }) => e);
}

export function setDialogPolicy(ctx: DialogState, policy: Contracts.JavaScriptDialogPolicy): void {
  ctx.ensureOpen();
  ctx.assertMutationAllowed("setDialogPolicy");
  if (policy !== "dismiss" && policy !== "accept" && typeof policy !== "function") {
    throw new TypeError('dialog policy must be "dismiss", "accept", or a function');
  }
  ctx.dialogPolicy = policy;
}
