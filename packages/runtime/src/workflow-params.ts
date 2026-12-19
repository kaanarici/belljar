// SPDX-License-Identifier: Apache-2.0
import type { ActionStep } from "@belljar/contracts";
import { type CompiledStep, type CompileTraceOptions, compileFail } from "./workflow-model.ts";

export const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const PLACEHOLDER = /\{\{([A-Za-z_][A-Za-z0-9_]{0,63})\}\}/g;

type ParamBinding = { readonly name: string; readonly literal: string };

export function validateParamBindings(params: CompileTraceOptions["params"]): ParamBinding[] {
  const bindings = Object.entries(params ?? {}).map(([name, literal]) => {
    if (!PARAM_NAME.test(name))
      throw compileFail("invalid_param", `not a usable param name: ${jsLiteral(name)}`);
    if (typeof literal !== "string" || literal.length === 0)
      throw compileFail("invalid_param", `param ${name} needs a non-empty recorded value`);
    return { name, literal };
  });
  // Longest literal first, so "new york city" binds before "new york".
  return bindings.sort((a, b) => b.literal.length - a.literal.length);
}

export function markOptional(step: CompiledStep): CompiledStep {
  if (step.kind !== "browser_action" || !("target" in step.step))
    throw compileFail(
      "unsupported_step",
      `seq ${step.seq} cannot be optional: only targeted browser steps can`,
    );
  return { ...step, optional: true };
}

/** Splits an absolute URL into its origin prefix (never parameterized) and the rest. */
function splitOrigin(url: string): [string, string] {
  const schemeEnd = url.indexOf("//");
  const pathStart = schemeEnd === -1 ? -1 : url.slice(schemeEnd + 2).search(/[/?#]/);
  if (pathStart === -1) return [url, ""];
  const cut = schemeEnd + 2 + pathStart;
  return [url.slice(0, cut), url.slice(cut)];
}

function parameterizePath(rest: string, bindings: readonly ParamBinding[]): string {
  let out = rest;
  for (const { name, literal } of bindings)
    for (const form of new Set([
      encodeURIComponent(literal),
      new URLSearchParams({ v: literal }).toString().slice(2),
      encodeURI(literal),
    ]))
      if (form) out = out.split(form).join(`{{${name}}}`);
  return out;
}

function parameterizeUrl(url: string, bindings: readonly ParamBinding[]): string {
  const [origin, rest] = splitOrigin(url);
  return origin + parameterizePath(rest, bindings);
}

type StrMap = (value: string) => string;
const HAS_ORIGIN = /^(?:[a-z][a-z0-9+.-]*:)?\/\//i;
const PATH_PREFIX = /^[/?#]/;

function withMappedExpect(action: ActionStep, mapUrl: StrMap, mapPath: StrMap): ActionStep {
  if (!("expect" in action) || !action.expect) return action;
  const { request, urlContains, ...rest } = action.expect;
  const nextReq =
    request && typeof request.path === "string" ? { ...request, path: mapPath(request.path) } : request;
  const nextUrl =
    urlContains === undefined
      ? undefined
      : HAS_ORIGIN.test(urlContains)
        ? mapUrl(urlContains)
        : PATH_PREFIX.test(urlContains)
          ? mapPath(urlContains)
          : urlContains;
  return {
    ...action,
    expect: {
      ...rest,
      ...(nextReq && { request: nextReq }),
      ...(nextUrl !== undefined && { urlContains: nextUrl }),
    },
  };
}

function mapStepStrings(step: CompiledStep, mapUrl: StrMap, mapText: StrMap, mapPath: StrMap): CompiledStep {
  if (step.kind === "http_replay") return { ...step, url: mapUrl(step.url) };
  if (step.kind === "navigate")
    return {
      ...step,
      url: mapUrl(step.url),
      ...(step.expectedFinalUrl !== undefined ? { expectedFinalUrl: mapUrl(step.expectedFinalUrl) } : {}),
    };
  const a = step.step;
  const baseNext: ActionStep =
    a.op === "goto"
      ? { ...a, url: mapUrl(a.url) }
      : a.op === "fill" && a.value !== undefined
        ? { ...a, value: mapText(a.value) }
        : a.op === "type" && a.text !== undefined
          ? { ...a, text: mapText(a.text) }
          : a;
  const expectedRequest = step.expectedRequest
    ? { ...step.expectedRequest, pathname: mapPath(step.expectedRequest.pathname) }
    : undefined;
  return {
    ...step,
    step: withMappedExpect(baseNext, mapUrl, mapPath),
    ...(step.expectedUrlAfter !== undefined ? { expectedUrlAfter: mapUrl(step.expectedUrlAfter) } : {}),
    ...(expectedRequest !== undefined ? { expectedRequest } : {}),
  };
}

export function parameterizeStep(step: CompiledStep, bindings: readonly ParamBinding[]): CompiledStep {
  return mapStepStrings(
    step,
    (u) => parameterizeUrl(u, bindings),
    (t) => bindings.reduce((out, { name, literal }) => out.split(literal).join(`{{${name}}}`), t),
    (p) => parameterizePath(p, bindings),
  );
}

/** Placeholders a step list uses. */
export function workflowParams(steps: readonly CompiledStep[]): string[] {
  const names = new Set<string>();
  for (const match of JSON.stringify(steps).matchAll(PLACEHOLDER)) if (match[1]) names.add(match[1]);
  return [...names].sort();
}

function fillPlaceholders(
  template: string,
  params: Readonly<Record<string, string>>,
  encode: boolean,
): string {
  return template.replace(PLACEHOLDER, (_m, name: string) => {
    const value = params[name];
    if (typeof value !== "string") throw new TypeError(`missing workflow param "${name}"`);
    return encode ? encodeURIComponent(value) : value;
  });
}

function fillUrl(template: string, params: Readonly<Record<string, string>>): string {
  const [origin, rest] = splitOrigin(template);
  // A placeholder in the origin could redirect the replay to another host; only paths and queries bind.
  if (origin.includes("{{")) throw new TypeError(`workflow URL has a placeholder in its origin: ${template}`);
  return origin + fillPlaceholders(rest, params, true);
}

/** The step with every `{{name}}` replaced; URL slots are percent-encoded, typed text is literal. */
export function bindStep(step: CompiledStep, params: Readonly<Record<string, string>>): CompiledStep {
  if (!JSON.stringify(step).includes("{{")) return step;
  if (step.kind === "browser_action") {
    const exp = "expect" in step.step ? step.step.expect : undefined;
    const u = exp?.urlContains;
    const bare = u && !HAS_ORIGIN.test(u) && !PATH_PREFIX.test(u) ? u : undefined;
    const bad = [step.expectedRequest?.origin, exp?.request?.origin, bare].find((v) => v?.includes("{{"));
    if (bad) throw new TypeError(`workflow URL has a placeholder in its origin: ${bad}`);
  }
  return mapStepStrings(
    step,
    (u) => fillUrl(u, params),
    (t) => fillPlaceholders(t, params, false),
    (p) => fillPlaceholders(p, params, true),
  );
}

export function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

export function normalizeOrigin(raw: string): string | null {
  const url = parseUrl(raw);
  return url && (url.protocol === "http:" || url.protocol === "https:") ? url.origin : null;
}

/** JSON is a JS expression; escaping U+2028/U+2029 keeps it one line under any parser or editor. */
export function jsLiteral(value: unknown, indent?: number): string {
  return JSON.stringify(value, null, indent)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
