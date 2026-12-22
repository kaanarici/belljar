// SPDX-License-Identifier: Apache-2.0
// Steps that did a task once, to be taken again on the same page without a model.
import { existsSync, readFileSync } from "node:fs";
import {
  type ActionStep,
  dict,
  isPlainObject,
  list,
  messageOf,
  record,
  writeAtomicPrivateFile,
} from "@belljar/contracts";
import { SemanticError } from "./port.ts";

/** What to do when a step does not work any more: end the task, or ask the model again. */
export type ActionCacheDriftPolicy = "fail" | "replan";

export interface ActionCacheOptions {
  /** Kept in this private file (default: in memory). */
  readonly filePath?: string;
  readonly onDrift?: ActionCacheDriftPolicy;
  /** The oldest go first (default: 500). */
  readonly maxEntries?: number;
  /** Lets text that was typed into the file, too. Goals carry addresses and passwords. */
  readonly allowLiteralValues?: boolean;
}

const DEFAULT_MAX_ENTRIES = 500;
const OPS: ReadonlySet<string> = new Set(["click", "hover", "fill", "type", "select", "press"]);
const saved = dict(list(record, Number.MAX_SAFE_INTEGER, 1), Number.MAX_SAFE_INTEGER);

/** The page and the instruction, however that is spaced or capitalized. Undefined for what is no web page. */
export function cacheKeyFromUrl(url: string, instruction: string): string | undefined {
  const { protocol = "", origin, pathname } = URL.parse(url) ?? {};
  const words = instruction.trim().replace(/\s+/g, " ").toLowerCase();
  return /^https?:$/.test(protocol) && words ? `${origin}${pathname} ${words}` : undefined;
}

export class ActionCache {
  readonly #entries = new Map<string, readonly ActionStep[]>();
  /** How many were not kept because it would not have been safe. */
  skipped = 0;

  constructor(private readonly options: ActionCacheOptions = {}) {
    const { filePath, maxEntries = DEFAULT_MAX_ENTRIES } = options;
    if (!(Number.isSafeInteger(maxEntries) && maxEntries > 0))
      throw new SemanticError("invalid_instruction", "ActionCache maxEntries must be a positive integer");
    if (!filePath || !existsSync(filePath)) return;
    const unusable = (why: string) =>
      new SemanticError("invalid_schema", `unusable action cache file ${filePath}: ${why}`);
    let kept: ReturnType<typeof saved>;
    try {
      kept = saved(JSON.parse(readFileSync(filePath, "utf8")));
    } catch (error) {
      throw unusable(messageOf(error));
    }
    if (!kept) throw unusable("not a cache");
    for (const [key, steps] of Object.entries(kept as unknown as Record<string, ActionStep[]>))
      if (steps.every((step) => this.#isSafe(step))) this.#entries.set(key, steps);
  }

  get onDrift(): ActionCacheDriftPolicy {
    return this.options.onDrift ?? "fail";
  }
  get size(): number {
    return this.#entries.size;
  }

  #isSafe(step: ActionStep): boolean {
    const target = "target" in step ? step.target : undefined;
    const typed = step.op === "fill" ? step.value : step.op === "type" ? step.text : undefined;
    const { filePath, allowLiteralValues } = this.options;
    // Refs are counted anew on every page, so one may be another element next time.
    const isRef =
      typeof target === "string" ? /^@e\d+$/.test(target) : isPlainObject(target) && "ref" in target;
    const isSecret = typed !== undefined && /\{\{secret:|\[REDACTED/.test(typed);
    return (
      OPS.has(step.op) && !isRef && !isSecret && (typed === undefined || !filePath || !!allowLiteralValues)
    );
  }

  lookup(key: string): readonly ActionStep[] | undefined {
    return this.#entries.get(key);
  }
  /** False when they are not safe to keep, or to take again. */
  record(key: string, steps: readonly ActionStep[]): boolean {
    if (!steps.length || !steps.every((step) => this.#isSafe(step))) {
      this.skipped++;
      return false;
    }
    this.#entries.delete(key);
    this.#entries.set(key, structuredClone(steps));
    for (const oldest of this.#entries.keys()) {
      if (this.size <= (this.options.maxEntries ?? DEFAULT_MAX_ENTRIES)) break;
      this.#entries.delete(oldest);
    }
    this.#save();
    return true;
  }
  invalidate(key: string): void {
    if (this.#entries.delete(key)) this.#save();
  }
  clear(): void {
    this.#entries.clear();
    this.#save();
  }
  #save(): void {
    const { filePath } = this.options;
    if (filePath)
      writeAtomicPrivateFile(filePath, `${JSON.stringify(Object.fromEntries(this.#entries), null, 2)}\n`);
  }
}
