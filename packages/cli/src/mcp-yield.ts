// SPDX-License-Identifier: Apache-2.0
import { ActionRefusalError, type HandoffReason } from "@belljar/contracts";
import {
  type BrowserSession,
  type HandoffEndpoint,
  type LiveViewEndpoint,
  UnsupportedRemoteOperationError,
} from "@belljar/sdk";
import { opt, type ToolResult, textResult } from "./mcp-tools.ts";

export const HANDOFF_REASONS: readonly HandoffReason[] = [
  "manual",
  "auth_required",
  "interactive_challenge",
  "security_block",
];

type ActiveHandoff =
  | { readonly kind: "endpoint"; readonly endpoint: HandoffEndpoint; readonly reason: HandoffReason }
  | {
      readonly kind: "live_view";
      readonly view: LiveViewEndpoint;
      readonly reason: HandoffReason;
      expiryTimer?: ReturnType<typeof setTimeout>;
    };

/** Per-session `browser_yield` state. */
export interface YieldHost {
  readonly session: BrowserSession;
  handoff?: ActiveHandoff;
  /** Single-flight guard: concurrent `start` calls share this instead of opening a second viewer. */
  yieldStarting?: Promise<void>;
}

const closeViewer = (active: ActiveHandoff): Promise<void> => {
  if (active.kind === "endpoint") return active.endpoint.close();
  clearTimeout(active.expiryTimer);
  return active.view.close();
};

/** Closes the session's viewer, waiting out any in-flight start so its viewer is never leaked. */
export async function closeActiveHandoff(entry: YieldHost): Promise<void> {
  await entry.yieldStarting?.catch(() => {});
  const active = entry.handoff;
  entry.handoff = undefined;
  if (active) await closeViewer(active).catch(() => {});
}

const liveViewExpired = (active: ActiveHandoff | undefined): boolean =>
  active?.kind === "live_view" && Date.now() >= active.view.expiresAtMs;

/**
 * A remote interactive viewer past its expiry can no longer be used. Nobody approved, so the session stays
 * paused; a failed close keeps the viewer tracked so the next `status`/`start` retries.
 */
async function retireExpiredLiveView(entry: YieldHost, active: ActiveHandoff): Promise<void> {
  if (entry.handoff !== active || !liveViewExpired(active)) return;
  try {
    await closeViewer(active);
  } catch {
    return;
  }
  if (entry.handoff === active) entry.handoff = undefined;
}

const NOT_APPROVED =
  "The person has not returned control. Ask them to press Return control (or Resume) on the review page, or start another review. Only they can do this.";

const isRefused = (error: unknown): boolean =>
  error instanceof ActionRefusalError && error.reason === "controller_busy";

function describeActiveHandoff(sessionId: string, active: ActiveHandoff, expiresInMs: number) {
  const ep = active.kind === "endpoint" ? active.endpoint : null;
  const view = active.kind === "live_view" ? active.view : null;
  const expired = liveViewExpired(active);
  const closed = ep ? ep.isClosed : Boolean(view?.isClosed || expired);
  const endpointStatus = ep ? ep.status : view?.isClosed ? "cancelled" : expired ? "expired" : "paused";
  const url = ep ? ep.url : (view?.url ?? "");
  return {
    paused: !closed && endpointStatus === "paused",
    closed,
    payload: {
      sessionId,
      reason: active.reason,
      ...(ep ? { handoffId: ep.handoffId, activeViewers: ep.activeViewers } : {}),
      url,
      viewerUrl: ep ? (ep.viewerUrl ?? url) : url,
      expiresAtMs: ep ? ep.expiresAtMs : (view?.expiresAtMs ?? 0),
      endpointStatus,
      expiresInMs,
    },
  };
}

/** Opens a local handoff endpoint, or on remote sessions pauses and opens an interactive live view. */
async function openHandoff(
  entry: YieldHost,
  reason: HandoffReason,
  ttlMs: number | undefined,
): Promise<void> {
  const { session } = entry;
  const ttlOpt = opt("ttlMs", ttlMs);
  try {
    const endpoint = await session.openHandoffEndpoint({ reason, includeViewerUrl: true, ...ttlOpt });
    entry.handoff = { kind: "endpoint", endpoint, reason };
    return;
  } catch (error) {
    if (!(error instanceof UnsupportedRemoteOperationError)) throw error;
  }
  const handoff = session.handoff();
  await handoff.pause(reason);
  let view: LiveViewEndpoint;
  try {
    view = await session.openLiveView({ mode: "interactive", ...ttlOpt });
    await handoff.pause(reason, { review: true });
  } catch (viewError) {
    await handoff.cancel().catch(() => {});
    throw viewError;
  }
  const active: ActiveHandoff = { kind: "live_view", view, reason };
  entry.handoff = active;
  active.expiryTimer = setTimeout(
    () => void retireExpiredLiveView(entry, active),
    Math.max(0, view.expiresAtMs - Date.now()),
  );
  active.expiryTimer.unref?.();
}

export interface YieldRequest {
  readonly action: string;
  readonly reason: string | undefined;
  readonly ttlMs: number | undefined;
}

/** `browser_yield` start/status/resume/cancel for one session. */
export async function runBrowserYield(
  sessionId: string,
  entry: YieldHost,
  req: YieldRequest,
  expiresInMs: () => number,
): Promise<ToolResult> {
  const handoff = entry.session.handoff();
  if (req.action !== "start") await entry.yieldStarting?.catch(() => {});
  if (entry.handoff) await retireExpiredLiveView(entry, entry.handoff);

  if (req.action === "status") {
    const active = entry.handoff;
    if (!active)
      return textResult({ sessionId, state: handoff.state, active: false, expiresInMs: expiresInMs() });
    const snap = describeActiveHandoff(sessionId, active, expiresInMs());
    // An expired live view whose revocation failed stays tracked so the next call retries it.
    if (snap.closed && !(active.kind === "live_view" && !active.view.isClosed)) entry.handoff = undefined;
    return textResult({ ...snap.payload, state: handoff.state, active: snap.paused });
  }
  if (req.action === "resume") {
    // The model asks; only the person's own press on the page, or a session nobody was shown, lets it through.
    try {
      if (handoff.state === "paused_for_human") await handoff.resume();
    } catch (error) {
      if (!isRefused(error)) throw error;
      const waiting = entry.handoff && describeActiveHandoff(sessionId, entry.handoff, expiresInMs()).payload;
      return textResult({
        sessionId,
        ...waiting,
        status: "waiting_for_person",
        state: handoff.state,
        hint: NOT_APPROVED,
      });
    }
    await closeActiveHandoff(entry);
    return textResult({ sessionId, status: "resumed", state: handoff.state, expiresInMs: expiresInMs() });
  }
  if (req.action === "cancel") {
    await closeActiveHandoff(entry);
    const locked =
      handoff.state === "paused_for_human" && (await handoff.cancel().then(() => false, isRefused));
    return textResult({
      sessionId,
      status: "cancelled",
      state: handoff.state,
      expiresInMs: expiresInMs(),
      ...(locked ? { hint: NOT_APPROVED } : {}),
    });
  }

  if (!entry.yieldStarting && entry.handoff) {
    const snap = describeActiveHandoff(sessionId, entry.handoff, expiresInMs());
    if (snap.paused) return textResult({ ...snap.payload, status: "paused", handoffState: handoff.state });
    await closeActiveHandoff(entry);
  }
  // No await between this check and the assignment: concurrent starts share one in-flight open.
  if (!entry.yieldStarting) {
    const reason = HANDOFF_REASONS.find((r) => r === req.reason) ?? "manual";
    const starting = openHandoff(entry, reason, req.ttlMs);
    entry.yieldStarting = starting;
    starting
      .finally(() => {
        if (entry.yieldStarting === starting) entry.yieldStarting = undefined;
      })
      .catch(() => {});
  }
  await entry.yieldStarting;
  const active = entry.handoff;
  if (!active) return textResult({ sessionId, status: "cancelled", handoffState: handoff.state });
  const snap = describeActiveHandoff(sessionId, active, expiresInMs());
  return textResult({ ...snap.payload, status: "paused", handoffState: handoff.state });
}
