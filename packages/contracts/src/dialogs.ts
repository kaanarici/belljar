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

export interface JavaScriptDialogEvent extends JavaScriptDialogInfo {
  handledAction: "accepted" | "dismissed";
  timestampMs: number;
}
