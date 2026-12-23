// SPDX-License-Identifier: Apache-2.0
// The one rule by which a role and a name find an element, in a snapshot and on the live page.
import { ActionRefusalError } from "./refusals.ts";
import type { PageSnapshot, SnapshotNode, SnapshotNodeQuery } from "./runtime.ts";

/**
 * Gives a snapshot `find` and `findAll`. `ambiguous` makes the error for several that fit equally well.
 * Scripts get this function as source, so it may use nothing from outside itself but that default.
 */
export function attachSnapshotHelpers<T extends Pick<PageSnapshot, "nodes"> & Partial<PageSnapshot>>(
  base: T,
  ambiguous: (message: string, nodes: readonly SnapshotNode[]) => Error = (message) =>
    new ActionRefusalError("ambiguous_ref", message),
): T & Pick<PageSnapshot, "find" | "findAll"> {
  if (!base || typeof base !== "object" || !base.nodes || typeof base.nodes !== "object")
    return base as T & Pick<PageSnapshot, "find" | "findAll">;
  const norm = (v: unknown, ci = true): string => {
    const s = String(v ?? "")
      .trim()
      .replace(/\s+/g, " ");
    return ci ? s.toLowerCase() : s;
  };
  const findAll = (q: SnapshotNodeQuery): SnapshotNode[] => {
    const ci = !q?.caseSensitive;
    const role = q?.role !== undefined ? norm(q.role) : undefined;
    const tag = q?.tag !== undefined ? norm(q.tag) : undefined;
    const re =
      q?.name instanceof RegExp ? new RegExp(q.name.source, q.name.flags.replace(/[gy]/g, "")) : null;
    const needle = q?.name !== undefined && !re ? norm(q.name, ci) : undefined;
    return Object.values(base.nodes).filter((node) => {
      if (!node || typeof node !== "object") return false;
      if (role !== undefined && norm(node.role) !== role) return false;
      if (tag !== undefined && norm(node.tag) !== tag) return false;
      const names = [node.name, node.label];
      if (re) return names.some((name) => re.test(norm(name, false)));
      if (needle === undefined) return true;
      return names.some((name) => (q.exact ? norm(name, ci) === needle : norm(name, ci).includes(needle)));
    });
  };
  const find = (q: SnapshotNodeQuery): SnapshotNode | undefined => {
    const fitting = findAll(q);
    // One that has exactly this name is meant, whatever else contains it.
    const isPart = fitting.length > 1 && typeof q?.name === "string" && !q.exact;
    const named = isPart ? findAll({ ...q, exact: true }) : [];
    const [found, ...others] = named.length === 1 ? named : fitting;
    if (!others.length) return found;
    const list = fitting
      .slice(0, 5)
      .map(({ role, name, label, ref }) => `${role} ${JSON.stringify(label ?? name ?? "")} ${ref}`);
    const more = fitting.length > list.length ? ", ..." : "";
    throw ambiguous(`${fitting.length} elements match: ${list.join(", ")}${more}`, fitting);
  };
  Object.defineProperties(base, {
    find: { value: find, enumerable: false, configurable: true, writable: false },
    findAll: { value: findAll, enumerable: false, configurable: true, writable: false },
  });
  return base as T & Pick<PageSnapshot, "find" | "findAll">;
}
