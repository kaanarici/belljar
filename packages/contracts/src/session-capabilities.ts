// SPDX-License-Identifier: Apache-2.0
import type { ControlCapability, ControlRole } from "./types.ts";

/**
 * Session features whose availability differs by surface, transport, role, or capability, each with its rule:
 * `l` local transport only (no daemon wire op), `m` needs a mutating control (owner role above `read`),
 * `r` needs a mutating control on remote sessions only, `f` needs a `full` grant on remote sessions,
 * `n` needs the Bun-hosted CDP bridge on local sessions, `b` invokable from `belljar browse`, `t` invokable as
 * a `belljar mcp` tool. The SDK reaches every feature.
 * Verified against Chrome by the SDK conformance test and the CLI and MCP suites.
 */
const FEATURE_RULES = {
  watch: "bt",
  traceRecording: "btf",
  // The daemon serves status and export to any grant, but start/stop wipe or cut a recording: full only.
  screencastRecording: "bf",
  // Listing and fetching need a mutating owner (the daemon refuses observer grants); uploads write files.
  downloads: "mbt",
  uploads: "mfbt",
  pdf: "bt",
  dialogs: "mbt",
  cookies: "l",
  rawCdp: "n",
  // The daemon issues `cdp_owner` grants (the only Playwright-capable endpoint) to full grants only.
  playwrightMode: "mnf",
  liveView: "",
  // Local pause/resume is controller state any role may set; the daemon refuses it on read grants.
  handoff: "rbt",
  profiles: "l",
  tabs: "mbt",
  fork: "m",
  humanize: "mbt",
  requestHook: "lm",
  secrets: "mft",
} as const;
export type SessionFeature = keyof typeof FEATURE_RULES;
export const SESSION_FEATURES = Object.keys(FEATURE_RULES) as readonly SessionFeature[];

/** The caller-facing surface: the SDK API, `belljar browse` commands, or `belljar mcp` tools. */
export type SessionSurface = "sdk" | "cli" | "mcp";
const SURFACE_RULE = { sdk: "", cli: "b", mcp: "t" } as const;

export type SessionFeatureUnavailableReason =
  | "not_exposed_on_surface"
  | "remote_transport"
  | "bun_runtime_required"
  | "observer_role"
  | "read_capability"
  | "full_capability_required"
  | "secret_tripwire_unwired";

export type SessionFeatureSupport =
  | { readonly supported: true }
  | { readonly supported: false; readonly reason: SessionFeatureUnavailableReason };

export interface SessionCapabilities {
  readonly transport: "local" | "remote";
  readonly role: ControlRole;
  readonly capability: ControlCapability;
  /** Egress policy `readOnly`: only GET/HEAD/OPTIONS leave the browser. */
  readonly readOnly: boolean;
  /** True when the egress path scans with a wired secret vault (preserved when narrowing by surface). */
  readonly secretTripwire?: boolean;
  readonly features: { readonly [F in SessionFeature]: SessionFeatureSupport };
}

export interface SessionCapabilityInput {
  readonly transport: SessionCapabilities["transport"];
  readonly role: ControlRole;
  readonly capability: ControlCapability;
  readonly readOnly?: boolean;
  /** True when the egress path scans with a wired secret vault (local provider or supported daemon). */
  readonly secretTripwire?: boolean;
  /** False when a local session runs outside Bun, so `openCdpEndpoint()` has no bridge server. */
  readonly localBridgeAvailable?: boolean;
  /** Surface the caller reaches the session through (default `sdk`). */
  readonly surface?: SessionSurface;
}

function unavailableReason(
  feature: SessionFeature,
  input: SessionCapabilityInput,
): SessionFeatureUnavailableReason | undefined {
  const rule: string = FEATURE_RULES[feature];
  const surfaceRule = SURFACE_RULE[input.surface ?? "sdk"];
  if (surfaceRule && !rule.includes(surfaceRule)) return "not_exposed_on_surface";
  const remote = input.transport === "remote";
  if (remote && rule.includes("l")) return "remote_transport";
  if (!remote && rule.includes("n") && input.localBridgeAvailable === false) return "bun_runtime_required";
  if (rule.includes("m") || (remote && rule.includes("r"))) {
    if (input.role === "observer") return "observer_role";
    if (input.capability === "read") return "read_capability";
  }
  if (feature === "secrets" && !input.secretTripwire) return "secret_tripwire_unwired";
  if (remote && rule.includes("f") && input.capability !== "full") return "full_capability_required";
  return undefined;
}

/** Single source for SDK `capabilities()`, `belljar browse capabilities`, and MCP `browser_capabilities`. */
export function describeSessionCapabilities(input: SessionCapabilityInput): SessionCapabilities {
  const features = {} as Record<SessionFeature, SessionFeatureSupport>;
  for (const feature of SESSION_FEATURES) {
    const reason = unavailableReason(feature, input);
    features[feature] = reason ? { supported: false, reason } : { supported: true };
  }
  return {
    transport: input.transport,
    role: input.role,
    capability: input.capability,
    readOnly: input.readOnly === true,
    ...(input.secretTripwire !== undefined ? { secretTripwire: input.secretTripwire } : {}),
    features,
  };
}

/** Compact form for agent-facing metadata: every feature not listed in `unsupported` is supported. */
export function summarizeSessionCapabilities({
  features,
  secretTripwire: _secretTripwire,
  ...mode
}: SessionCapabilities) {
  const unsupported = Object.fromEntries(
    Object.entries(features).flatMap(([f, s]) => (s.supported ? [] : [[f, s.reason]])),
  ) as Partial<Record<SessionFeature, SessionFeatureUnavailableReason>>;
  return { ...mode, unsupported };
}
