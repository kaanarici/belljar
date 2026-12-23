// SPDX-License-Identifier: Apache-2.0
// Every request, manifest and stored file from outside is checked by the shapes built here.
export type DecodeResult<T> = { ok: true; value: T } | { ok: false; reason: string; message?: string };

/** Returns the accepted value, or undefined when it is not one. May `refuse` with a reason of its own. */
export type Check<T> = (raw: unknown) => T | undefined;

class Refusal extends Error {
  constructor(
    reason: string,
    readonly inWords?: string,
  ) {
    super(reason);
  }
}

export function refuse(reason: string, inWords?: string): never {
  throw new Refusal(reason, inWords);
}

/** Checks outside data. `reason` is reported when the value as a whole is not what was asked for. */
export function decode<T>(check: Check<T>, raw: unknown, reason = "body_must_be_object"): DecodeResult<T> {
  try {
    const value = check(raw);
    return value === undefined ? { ok: false, reason } : { ok: true, value };
  } catch (error) {
    if (error instanceof Refusal) return { ok: false, reason: error.message, message: error.inWords };
    throw error;
  }
}

export const isPlainObject = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === "object" && raw !== null && !Array.isArray(raw);

/** Without the fields that are undefined, so that they do not show when somebody prints an answer. */
export const defined = <T extends object>(fields: T): T =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T;

export const record: Check<Record<string, unknown>> = (raw) => (isPlainObject(raw) ? raw : undefined);
export const bool: Check<boolean> = (raw) => (typeof raw === "boolean" ? raw : undefined);

export const num =
  (min: number, max: number): Check<number> =>
  (raw) =>
    typeof raw === "number" && raw >= min && raw <= max ? raw : undefined;

export const int = (min: number, max: number): Check<number> => {
  const inRange = num(min, max);
  return (raw) => (Number.isSafeInteger(raw) ? inRange(raw) : undefined);
};

export const text =
  (max: number, pattern?: RegExp, min = 1): Check<string> =>
  (raw) =>
    typeof raw === "string" && raw.length >= min && raw.length <= max && (!pattern || pattern.test(raw))
      ? raw
      : undefined;

export const oneOf =
  <const T extends string | number>(...values: readonly T[]): Check<T> =>
  (raw) =>
    values.find((value) => value === raw);

export const either =
  <A, B>(a: Check<A>, b: Check<B>): Check<A | B> =>
  (raw) => {
    const first = a(raw);
    return first === undefined ? b(raw) : first;
  };

/** Changes an accepted value: rounding, trimming, filling in defaults. */
export const map =
  <A, B>(check: Check<A>, change: (value: A) => B | undefined): Check<B> =>
  (raw) => {
    const value = check(raw);
    return value === undefined ? undefined : change(value);
  };

export const list =
  <T>(item: Check<T>, max: number, min = 0): Check<T[]> =>
  (raw) => {
    if (!Array.isArray(raw) || raw.length < min || raw.length > max) return undefined;
    const out: T[] = [];
    for (const entry of raw) {
      const value = item(entry);
      if (value === undefined) return undefined;
      out.push(value);
    }
    return out;
  };

type Fields<T> = { readonly [K in keyof T]-?: Check<Exclude<T[K], undefined>> };

interface ObjectOptions<T> {
  readonly required?: "all" | ReadonlyArray<keyof T & string>;
  /** Names a nested object in its reasons: `proxy.unknown_field:x`, `invalid_proxy_url`. */
  readonly name?: string;
  /** Replaces the `proxy_` of `invalid_proxy_url`. */
  readonly prefix?: string;
  /** What happens to fields the shape does not list. Default: refuse them. */
  readonly unknown?: "refuse" | "keep" | "drop";
}

export function object<T extends object>(
  fields: Fields<T>,
  { required = [], name = "", prefix = name && `${name}_`, unknown = "refuse" }: ObjectOptions<T> = {},
): Check<T> {
  const invalid = (key: string) => refuse(`invalid_${prefix}${key}`);
  return (raw) => {
    if (!isPlainObject(raw)) return undefined;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (value === undefined) continue;
      if (Object.hasOwn(fields, key)) {
        const accepted = fields[key as keyof T](value);
        out[key] = accepted === undefined ? invalid(key) : accepted;
      } else if (unknown === "refuse" || key === "__proto__")
        refuse(`${name && `${name}.`}unknown_field:${key}`);
      else if (unknown === "keep") out[key] = value;
    }
    for (const key of required === "all" ? Object.keys(fields) : required)
      if (out[key] === undefined) invalid(key);
    return out as T;
  };
}

/** An object used as a map: every key matches `key`, every value `item`. */
export const dict =
  <T>(item: Check<T>, max: number, key = /^/): Check<Record<string, T>> =>
  (raw) => {
    if (!isPlainObject(raw)) return undefined;
    const entries = Object.entries(raw);
    const fits = ([name, value]: [string, unknown]) =>
      name !== "__proto__" && key.test(name) && item(value) !== undefined;
    return entries.length <= max && entries.every(fits) ? (raw as Record<string, T>) : undefined;
  };
