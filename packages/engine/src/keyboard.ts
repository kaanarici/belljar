// SPDX-License-Identifier: Apache-2.0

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
  F1: { key: "F1", code: "F1", keyCode: 112, shift: false },
  F2: { key: "F2", code: "F2", keyCode: 113, shift: false },
  F3: { key: "F3", code: "F3", keyCode: 114, shift: false },
  F4: { key: "F4", code: "F4", keyCode: 115, shift: false },
  F5: { key: "F5", code: "F5", keyCode: 116, shift: false },
  F6: { key: "F6", code: "F6", keyCode: 117, shift: false },
  F7: { key: "F7", code: "F7", keyCode: 118, shift: false },
  F8: { key: "F8", code: "F8", keyCode: 119, shift: false },
  F9: { key: "F9", code: "F9", keyCode: 120, shift: false },
  F10: { key: "F10", code: "F10", keyCode: 121, shift: false },
  F11: { key: "F11", code: "F11", keyCode: 122, shift: false },
  F12: { key: "F12", code: "F12", keyCode: 123, shift: false },
};

const US_QWERTY_CHARS: Record<string, KeyDescriptor> = {
  // Shifted digits
  ")": { key: ")", code: "Digit0", keyCode: 48, shift: true, text: ")", unmodifiedText: "0" },
  "!": { key: "!", code: "Digit1", keyCode: 49, shift: true, text: "!", unmodifiedText: "1" },
  "@": { key: "@", code: "Digit2", keyCode: 50, shift: true, text: "@", unmodifiedText: "2" },
  "#": { key: "#", code: "Digit3", keyCode: 51, shift: true, text: "#", unmodifiedText: "3" },
  $: { key: "$", code: "Digit4", keyCode: 52, shift: true, text: "$", unmodifiedText: "4" },
  "%": { key: "%", code: "Digit5", keyCode: 53, shift: true, text: "%", unmodifiedText: "5" },
  "^": { key: "^", code: "Digit6", keyCode: 54, shift: true, text: "^", unmodifiedText: "6" },
  "&": { key: "&", code: "Digit7", keyCode: 55, shift: true, text: "&", unmodifiedText: "7" },
  "*": { key: "*", code: "Digit8", keyCode: 56, shift: true, text: "*", unmodifiedText: "8" },
  "(": { key: "(", code: "Digit9", keyCode: 57, shift: true, text: "(", unmodifiedText: "9" },
  // Punctuation (unshifted & shifted pairs)
  "`": { key: "`", code: "Backquote", keyCode: 192, shift: false, text: "`", unmodifiedText: "`" },
  "~": { key: "~", code: "Backquote", keyCode: 192, shift: true, text: "~", unmodifiedText: "`" },
  "-": { key: "-", code: "Minus", keyCode: 189, shift: false, text: "-", unmodifiedText: "-" },
  _: { key: "_", code: "Minus", keyCode: 189, shift: true, text: "_", unmodifiedText: "-" },
  "=": { key: "=", code: "Equal", keyCode: 187, shift: false, text: "=", unmodifiedText: "=" },
  "+": { key: "+", code: "Equal", keyCode: 187, shift: true, text: "+", unmodifiedText: "=" },
  "[": { key: "[", code: "BracketLeft", keyCode: 219, shift: false, text: "[", unmodifiedText: "[" },
  "{": { key: "{", code: "BracketLeft", keyCode: 219, shift: true, text: "{", unmodifiedText: "[" },
  "]": { key: "]", code: "BracketRight", keyCode: 221, shift: false, text: "]", unmodifiedText: "]" },
  "}": { key: "}", code: "BracketRight", keyCode: 221, shift: true, text: "}", unmodifiedText: "]" },
  "\\": { key: "\\", code: "Backslash", keyCode: 220, shift: false, text: "\\", unmodifiedText: "\\" },
  "|": { key: "|", code: "Backslash", keyCode: 220, shift: true, text: "|", unmodifiedText: "\\" },
  ";": { key: ";", code: "Semicolon", keyCode: 186, shift: false, text: ";", unmodifiedText: ";" },
  ":": { key: ":", code: "Semicolon", keyCode: 186, shift: true, text: ":", unmodifiedText: ";" },
  "'": { key: "'", code: "Quote", keyCode: 222, shift: false, text: "'", unmodifiedText: "'" },
  '"': { key: '"', code: "Quote", keyCode: 222, shift: true, text: '"', unmodifiedText: "'" },
  ",": { key: ",", code: "Comma", keyCode: 188, shift: false, text: ",", unmodifiedText: "," },
  "<": { key: "<", code: "Comma", keyCode: 188, shift: true, text: "<", unmodifiedText: "," },
  ".": { key: ".", code: "Period", keyCode: 190, shift: false, text: ".", unmodifiedText: "." },
  ">": { key: ">", code: "Period", keyCode: 190, shift: true, text: ">", unmodifiedText: "." },
  "/": { key: "/", code: "Slash", keyCode: 191, shift: false, text: "/", unmodifiedText: "/" },
  "?": { key: "?", code: "Slash", keyCode: 191, shift: true, text: "?", unmodifiedText: "/" },
};

export function resolveKeyDescriptor(rawKey: string): KeyDescriptor {
  const named = NAMED_KEYS[rawKey];
  if (named) return named;

  const mapped = US_QWERTY_CHARS[rawKey];
  if (mapped) return mapped;

  if (rawKey.length === 1) {
    const codePoint = rawKey.charCodeAt(0);
    if (codePoint >= 97 && codePoint <= 122) {
      const upper = rawKey.toUpperCase();
      return {
        key: rawKey,
        code: `Key${upper}`,
        keyCode: upper.charCodeAt(0),
        shift: false,
        text: rawKey,
        unmodifiedText: rawKey,
      };
    }
    if (codePoint >= 65 && codePoint <= 90) {
      return {
        key: rawKey,
        code: `Key${rawKey}`,
        keyCode: codePoint,
        shift: true,
        text: rawKey,
        unmodifiedText: rawKey.toLowerCase(),
      };
    }
    if (codePoint >= 48 && codePoint <= 57) {
      return {
        key: rawKey,
        code: `Digit${rawKey}`,
        keyCode: codePoint,
        shift: false,
        text: rawKey,
        unmodifiedText: rawKey,
      };
    }
    // Non-US-QWERTY / non-ASCII character: synthesize via Input.insertText instead of fabricating a fake code.
    return {
      key: rawKey,
      code: "",
      keyCode: 0,
      shift: false,
      text: rawKey,
      insertTextOnly: true,
    };
  }

  // Multi-code-unit grapheme (e.g. surrogate-pair emoji)
  if ([...rawKey].length === 1 && (rawKey.codePointAt(0) ?? 0) > 0x7f) {
    return {
      key: rawKey,
      code: "",
      keyCode: 0,
      shift: false,
      text: rawKey,
      insertTextOnly: true,
    };
  }

  return { key: rawKey, code: rawKey, keyCode: 0, shift: false };
}
