// SPDX-License-Identifier: Apache-2.0

/** How a native `alert`/`confirm`/`prompt`/`beforeunload` dialog is answered so it never blocks an agent. */
export type JavaScriptDialogType = "alert" | "confirm" | "prompt" | "beforeunload";

export interface JavaScriptDialogInfo {
  type: JavaScriptDialogType;
  message: string;
  url: string;
  defaultPrompt?: string;
}

export interface JavaScriptDialogDecision {
  accept: boolean;
  /** Text entered into a `prompt` before it is accepted. */
  promptText?: string;
  /**
   * As a policy: answer only the next `alert`/`confirm`/`prompt` this way, then dismiss every later one.
   * `beforeunload` never consumes it. Ignored when a handler returns the decision.
   */
  once?: boolean;
}

/**
 * `dismiss` (default) cancels `alert`/`confirm`/`prompt` and accepts `beforeunload` so navigation proceeds;
 * `accept` accepts every dialog (a `prompt` gets its default text). A handler that throws, times out, or
 * returns nothing falls back to `dismiss`.
 */
export type JavaScriptDialogPolicy =
  | "dismiss"
  | "accept"
  | ((
      dialog: JavaScriptDialogInfo,
    ) => JavaScriptDialogDecision | undefined | Promise<JavaScriptDialogDecision | undefined>);

/**
 * Serializable policy the daemon `/ops` wire, `belljar browse dialog` and MCP `browser_dialog` carry. A
 * decision answers every later dialog unless `once` limits it to the next one; `{ accept: false }` behaves
 * like `dismiss` (`beforeunload` still proceeds).
 */
export type JavaScriptDialogWirePolicy = "dismiss" | "accept" | JavaScriptDialogDecision;

/** Bridges a wire policy (or any local policy) onto `BrowserControl.setDialogPolicy`. */
export function toDialogPolicy(
  policy: JavaScriptDialogPolicy | JavaScriptDialogDecision,
): JavaScriptDialogPolicy {
  if (typeof policy !== "object" || policy === null) return policy;
  if (!policy.accept) return "dismiss";
  const decision: JavaScriptDialogDecision = {
    accept: true,
    ...(policy.promptText !== undefined ? { promptText: policy.promptText } : {}),
  };
  if (!policy.once) return () => ({ ...decision });
  // Dialog handlers run one at a time on the event loop, so the flag flips before any later dialog is seen.
  let spent = false;
  return (dialog) => {
    if (spent || dialog.type === "beforeunload") return undefined;
    spent = true;
    return { ...decision };
  };
}

export interface JavaScriptDialogEvent extends JavaScriptDialogInfo {
  handledAction: "accepted" | "dismissed";
  openedAtMs: number;
  /** When it was answered. */
  timestampMs: number;
}
