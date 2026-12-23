// SPDX-License-Identifier: Apache-2.0
// The keys of a US keyboard, as Chrome wants to hear about them.

/** Chrome's bit for Shift among the modifiers. */
export const CDP_MODIFIER_SHIFT = 8;

/** Chrome's bits for the keys that are held down with others. */
const MODIFIERS: ReadonlyMap<string, number> = new Map([
  ["Alt", 1],
  ["Control", 2],
  ["Meta", 4],
  ["Shift", CDP_MODIFIER_SHIFT],
]);
/** Chrome on a Mac leaves these to the system, which never hears of keys that a program sends. */
const MAC_COMMANDS: Readonly<Record<string, string>> = {
  "Meta+a": "selectAll",
  "Meta+c": "copy",
  "Meta+x": "cut",
  "Meta+v": "paste",
  "Meta+z": "undo",
  "Meta+Shift+z": "redo",
  "Meta+ArrowLeft": "moveToLeftEndOfLine",
  "Meta+ArrowRight": "moveToRightEndOfLine",
  "Meta+ArrowUp": "moveToBeginningOfDocument",
  "Meta+ArrowDown": "moveToEndOfDocument",
  "Meta+Shift+ArrowLeft": "moveToLeftEndOfLineAndModifySelection",
  "Meta+Shift+ArrowRight": "moveToRightEndOfLineAndModifySelection",
  "Meta+Shift+ArrowUp": "moveToBeginningOfDocumentAndModifySelection",
  "Meta+Shift+ArrowDown": "moveToEndOfDocumentAndModifySelection",
  "Meta+Backspace": "deleteToBeginningOfLine",
};

export interface KeyDescriptor {
  key: string;
  code: string;
  keyCode: number;
  shift: boolean;
  text?: string;
  unmodifiedText?: string;
  /** No key has it, so it goes in as text. */
  insertTextOnly?: boolean;
}

const KEYS = new Map<string, KeyDescriptor>();
const named = (name: string, keyCode: number, key = name, code = name, text?: string) =>
  KEYS.set(name, { key, code, keyCode, shift: key === "Shift", text, unmodifiedText: text });
const printable = (key: string, code: string, keyCode: number, plain = key) =>
  KEYS.set(key, { key, code, keyCode, shift: key !== plain, text: key, unmodifiedText: plain });

for (const [name, keyCode] of Object.entries({
  Backspace: 8,
  Tab: 9,
  CapsLock: 20,
  Escape: 27,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
}))
  named(name, keyCode);
named("Enter", 13, "Enter", "Enter", "\r");
named("Space", 32, " ", "Space", " ");
printable(" ", "Space", 32);
for (let n = 1; n <= 12; n++) named(`F${n}`, 111 + n);
for (const [key, left, right] of [
  ["Shift", 16, 16],
  ["Control", 17, 17],
  ["Alt", 18, 18],
  ["Meta", 91, 92],
] as const) {
  named(key, left, key, `${key}Left`);
  named(`${key}Left`, left, key);
  named(`${key}Right`, right, key);
}

for (const [n, shifted] of [...")!@#$%^&*("].entries()) {
  printable(String(n), `Digit${n}`, 48 + n);
  printable(shifted, `Digit${n}`, 48 + n, String(n));
}
for (let keyCode = 65; keyCode <= 90; keyCode++) {
  const upper = String.fromCharCode(keyCode);
  printable(upper, `Key${upper}`, keyCode, upper.toLowerCase());
  printable(upper.toLowerCase(), `Key${upper}`, keyCode);
}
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
  printable(plain, code, keyCode);
  printable(shifted, code, keyCode, plain);
}

export function resolveKeyDescriptor(name: string): KeyDescriptor {
  const known = KEYS.get(name);
  if (known) return known;
  const isCharacter = [...name].length === 1;
  const unknown = { key: name, code: isCharacter ? "" : name, keyCode: 0, shift: false };
  return isCharacter ? { ...unknown, text: name, insertTextOnly: true } : unknown;
}

export interface HeldKey {
  readonly name: string;
  readonly bit: number;
}
export const heldKeys = (names: readonly string[]): HeldKey[] => {
  const own = names.map((name) =>
    name !== "ControlOrMeta" ? name : process.platform === "darwin" ? "Meta" : "Control",
  );
  return [...MODIFIERS].flatMap(([name, bit]) => (own.includes(name) ? [{ name, bit }] : []));
};

const byAnyCase = new Map<string, string>();
for (const name of [...KEYS.keys(), "ControlOrMeta"])
  if (name.length > 1) byAnyCase.set(name.toLowerCase(), name);
byAnyCase.set("return", "Enter").set("esc", "Escape");
/** A key by its name, however that is capitalized. A letter is what it is. */
const nameOfKey = (name: string) => (name.length > 1 ? byAnyCase.get(name.toLowerCase()) : undefined) ?? name;
/** For somebody who has named one that there is not. */
export const KEY_NAMES: readonly string[] = [...KEYS.keys()].filter(
  (name) => name.length > 1 && !/(?:Left|Right)$/.test(name.replace(/^Arrow.*/, "")) && !MODIFIERS.has(name),
);

/** Takes `Control+Shift+a` apart. Undefined when there is no such key. */
export function readChord(chord: string): { held: HeldKey[]; key: string; command?: string } | undefined {
  // The last plus may be the key itself.
  const [, before = "", last = chord] = /^(.+)\+(.+)$/su.exec(chord) ?? [];
  const names = before ? before.split("+").map(nameOfKey) : [];
  if (!names.every((name) => name === "ControlOrMeta" || MODIFIERS.has(name))) return undefined;
  const held = heldKeys(names);
  const isShifted = held.some(({ name }) => name === "Shift");
  // `Control+A` is how people write it. Nobody means Shift.
  const plain = held.length && /^[A-Z]$/.test(last) ? last.toLowerCase() : nameOfKey(last);
  const { code, insertTextOnly } = resolveKeyDescriptor(plain);
  if (!KEYS.has(plain) && !insertTextOnly) return undefined;
  const shifted = [...KEYS.values()].find((one) => one.shift && one.code === code && one.text);
  const key = isShifted && shifted ? shifted.key : plain;
  const command = MAC_COMMANDS[[...held.map(({ name }) => name), plain].join("+")];
  return { held, key, command: process.platform === "darwin" ? command : undefined };
}
