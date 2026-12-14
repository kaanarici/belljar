// SPDX-License-Identifier: Apache-2.0
import type { ControlCapability, ControlRole } from "./types.ts";

/**
 * Session features whose availability differs by transport, role, or capability, each with its rule:
 * `l` local transport only (no daemon wire op), `m` needs a mutating control (owner role above `read`),
 * `r` needs a mutating control on remote sessions only. Verified against Chrome by the SDK conformance test.
 */
const FEATURE_RULES = {
  watch: "l",
  traceRecording: "l",
  screencastRecording: "l",
  downloads: "lm",
  uploads: "lm",
  dialogs: "m",
  cookies: "l",
  rawCdp: "",
  playwrightMode: "m",
  liveView: "",
  // Local pause/resume is controller state any role may set; the daemon refuses it on read grants.
  handoff: "r",
  profiles: "l",
  tabs: "m",
  fork: "m",
  humanize: "m",
  requestHook: "lm",
  secrets: "lm",
} as const;
export type SessionFeature = keyof typeof FEATURE_RULES;
export const SESSION_FEATURES = Object.keys(FEATURE_RULES) as readonly SessionFeature[];

export type SessionFeatureUnavailableReason =
  | "remote_transport"
  | "observer_role"
  | "read_capability"
  | "full_capability_required"
  | "secret_tripwire_unwired"
  | "secret_registration_unavailable";

export type SessionFeatureSupport =
  | { readonly supported: true }
  | { readonly supported: false; readonly reason: SessionFeatureUnavailableReason };

export interface SessionCapabilities {
  readonly transport: "local" | "remote";
  readonly role: ControlRole;
  readonly capability: ControlCapability;
  /** Egress policy `readOnly`: only GET/HEAD/OPTIONS leave the browser. */
  readonly readOnly: boolean;
  readonly features: { readonly [F in SessionFeature]: SessionFeatureSupport };
}

export interface SessionCapabilityInput {
  readonly transport: SessionCapabilities["transport"];
  readonly role: ControlRole;
  readonly capability: ControlCapability;
  readonly readOnly?: boolean;
  /** True when the egress path scans with the browser's secret vault (built-in local provider). */
  readonly secretTripwire?: boolean;
}

function unavailableReason(
  feature: SessionFeature,
  input: SessionCapabilityInput,
): SessionFeatureUnavailableReason | undefined {
  const rule: string = FEATURE_RULES[feature];
  const remote = input.transport === "remote";
  if (remote && rule.includes("l")) return "remote_transport";
  if (rule.includes("m") || (remote && rule.includes("r"))) {
    if (input.role === "observer") return "observer_role";
    if (input.capability === "read") return "read_capability";
  }
  // The daemon issues `cdp_owner` grants (the only Playwright-capable endpoint) to full grants only.
  if (feature === "playwrightMode" && remote && input.capability !== "full")
    return "full_capability_required";
  if (feature === "secrets" && !input.secretTripwire) return "secret_tripwire_unwired";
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
    features,
  };
}

/** For hosts (MCP) whose callers cannot register vault secrets: `secrets` must not read as supported. */
export function withoutSecretRegistration(caps: SessionCapabilities): SessionCapabilities {
  if (!caps.features.secrets.supported) return caps;
  const secrets = { supported: false, reason: "secret_registration_unavailable" } as const;
  return { ...caps, features: { ...caps.features, secrets } };
}

/** Compact form for agent-facing metadata: every feature not listed in `unsupported` is supported. */
export function summarizeSessionCapabilities({ features, ...mode }: SessionCapabilities) {
  const unsupported = Object.fromEntries(
    Object.entries(features).flatMap(([f, s]) => (s.supported ? [] : [[f, s.reason]])),
  ) as Partial<Record<SessionFeature, SessionFeatureUnavailableReason>>;
  return { ...mode, unsupported };
}
