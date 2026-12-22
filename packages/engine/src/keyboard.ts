// SPDX-License-Identifier: Apache-2.0
import { ActionRefusalError } from "@belljar/contracts";

/** CDP `Input.dispatchKeyEvent` modifier bit for Shift (Alt=1, Ctrl=2, Meta=4, Shift=8). */
export const CDP_MODIFIER_SHIFT = 8;

export interface KeyDescriptor {
  key: string;
  code: string;
  keyCode: number;
  shift: boolean;
  text?: string;
  unmodifiedText?: string;
  /** True for non-US-QWERTY printable text (e.g. non-ASCII) that should be sent via Input.insertText. */
  insertTextOnly?: boolean;
}

const NAMED_KEYS: Record<string, KeyDescriptor> = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, shift: false, text: "\r", unmodifiedText: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9, shift: false },
  Escape: { key: "Escape", code: "Escape", keyCode: 27, shift: false },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8, shift: false },
  Delete: { key: "Delete", code: "Delete", keyCode: 46, shift: false },
  Insert: { key: "Insert", code: "Insert", keyCode: 45, shift: false },
  Space: { key: " ", code: "Space", keyCode: 32, shift: false, text: " ", unmodifiedText: " " },
  " ": { key: " ", code: "Space", keyCode: 32, shift: false, text: " ", unmodifiedText: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38, shift: false },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40, shift: false },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37, shift: false },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39, shift: false },
  Home: { key: "Home", code: "Home", keyCode: 36, shift: false },
  End: { key: "End", code: "End", keyCode: 35, shift: false },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33, shift: false },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34, shift: false },
  Shift: { key: "Shift", code: "ShiftLeft", keyCode: 16, shift: true },
  ShiftLeft: { key: "Shift", code: "ShiftLeft", keyCode: 16, shift: true },
  ShiftRight: { key: "Shift", code: "ShiftRight", keyCode: 16, shift: true },
  Control: { key: "Control", code: "ControlLeft", keyCode: 17, shift: false },
  ControlLeft: { key: "Control", code: "ControlLeft", keyCode: 17, shift: false },
  ControlRight: { key: "Control", code: "ControlRight", keyCode: 17, shift: false },
  Alt: { key: "Alt", code: "AltLeft", keyCode: 18, shift: false },
  AltLeft: { key: "Alt", code: "AltLeft", keyCode: 18, shift: false },
  AltRight: { key: "Alt", code: "AltRight", keyCode: 18, shift: false },
  Meta: { key: "Meta", code: "MetaLeft", keyCode: 91, shift: false },
  MetaLeft: { key: "Meta", code: "MetaLeft", keyCode: 91, shift: false },
  MetaRight: { key: "Meta", code: "MetaRight", keyCode: 92, shift: false },
  CapsLock: { key: "CapsLock", code: "CapsLock", keyCode: 20, shift: false },
};
for (let n = 1; n <= 24; n++) {
  const key = `F${n}`;
  NAMED_KEYS[key] = { key, code: key, keyCode: 111 + n, shift: false };
}

for (const [name, keyCode] of [
  ["Pause", 19],
  ["PrintScreen", 44],
  ["ContextMenu", 93],
  ["NumLock", 144],
  ["ScrollLock", 145],
  ["BrowserBack", 166],
  ["BrowserForward", 167],
  ["AudioVolumeMute", 173],
  ["AudioVolumeDown", 174],
  ["AudioVolumeUp", 175],
  ["MediaTrackNext", 176],
  ["MediaTrackPrevious", 177],
  ["MediaStop", 178],
  ["MediaPlayPause", 179],
] as const) {
  NAMED_KEYS[name] = { key: name, code: name, keyCode, shift: false };
}
for (const [name, text, keyCode] of [
  ...Array.from({ length: 10 }, (_, n) => [`Numpad${n}`, String(n), 96 + n] as const),
  ["NumpadMultiply", "*", 106],
  ["NumpadAdd", "+", 107],
  ["NumpadSubtract", "-", 109],
  ["NumpadDecimal", ".", 110],
  ["NumpadDivide", "/", 111],
] as const) {
  NAMED_KEYS[name] = { key: text, code: name, keyCode, shift: false, text, unmodifiedText: text };
}
NAMED_KEYS.NumpadEnter = { ...(NAMED_KEYS.Enter as KeyDescriptor), code: "NumpadEnter" };

const KEY_ALIASES = { Esc: "Escape", Return: "Enter", Del: "Delete" } as const;

const US_QWERTY_CHARS: Record<string, KeyDescriptor> = {};

function printable(key: string, code: string, keyCode: number, unmodifiedText = key): KeyDescriptor {
  return { key, code, keyCode, shift: key !== unmodifiedText, text: key, unmodifiedText };
}

for (const [n, key] of [...")!@#$%^&*("].entries()) {
  US_QWERTY_CHARS[key] = printable(key, `Digit${n}`, 48 + n, String(n));
}

// Each physical punctuation key has an unshifted and a shifted character.
for (const [plain, shifted, code, keyCode] of [
  ["`", "~", "Backquote", 192],
  ["-", "_", "Minus", 189],
  ["=", "+", "Equal", 187],
  ["[", "{", "BracketLeft", 219],
  ["]", "}", "BracketRight", 221],
  ["\\", "|", "Backslash", 220],
  [";", ":", "Semicolon", 186],
  ["'", '"', "Quote", 222],
  [",", "<", "Comma", 188],
  [".", ">", "Period", 190],
  ["/", "?", "Slash", 191],
] as const) {
  US_QWERTY_CHARS[plain] = printable(plain, code, keyCode);
  US_QWERTY_CHARS[shifted] = printable(shifted, code, keyCode, plain);
}

/** Refuses a name no keyboard has (`unknown_key`), so a typo is never reported as pressed. */
export function resolveKeyDescriptor(rawKey: string): KeyDescriptor {
  const name = Object.hasOwn(KEY_ALIASES, rawKey) ? KEY_ALIASES[rawKey as keyof typeof KEY_ALIASES] : rawKey;
  if (Object.hasOwn(NAMED_KEYS, name)) return NAMED_KEYS[name] as KeyDescriptor;

  const mapped = US_QWERTY_CHARS[rawKey];
  if (mapped) return mapped;

  if (rawKey.length === 1) {
    const codePoint = rawKey.charCodeAt(0);
    if ((codePoint >= 97 && codePoint <= 122) || (codePoint >= 65 && codePoint <= 90)) {
      const upper = rawKey.toUpperCase();
      return printable(rawKey, `Key${upper}`, upper.charCodeAt(0), rawKey.toLowerCase());
    }
    if (codePoint >= 48 && codePoint <= 57) return printable(rawKey, `Digit${rawKey}`, codePoint);
  }

  // Non-US-QWERTY characters and single astral code points use Input.insertText.
  if (rawKey.length === 1 || [...rawKey].length === 1) {
    return {
      key: rawKey,
      code: "",
      keyCode: 0,
      shift: false,
      text: rawKey,
      insertTextOnly: true,
    };
  }

  if (/^(ctrl|control|cmd|command|meta|alt|option|shift)\s*[+-]/i.test(rawKey))
    throw new ActionRefusalError(
      "unknown_key",
      `${JSON.stringify(rawKey)} is a key combination, and press sends one key. To replace or clear a field use fill; for anything else use the page's own button or menu`,
    );
  throw new ActionRefusalError(
    "unknown_key",
    `Unknown key ${JSON.stringify(rawKey)}: use one character, or a name such as Enter, Tab, Escape, Backspace, ArrowDown, PageDown, Home or F5`,
  );
}
