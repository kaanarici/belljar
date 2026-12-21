// SPDX-License-Identifier: Apache-2.0
// Sticky encrypted-profile fingerprints: restore on lease create, capture on profile save.
import type * as Contracts from "@belljar/contracts";
import { mergeSessionPersona, normalizeSessionStealth } from "@belljar/contracts";
import {
  buildStickyProfileFingerprint,
  parseEngineMajor,
  resolveStickyProfileOptions,
  type StickyProfileFingerprint,
} from "@belljar/contracts/stealth";
import { resolveMergedPersona, resolveUpstreamProxyWithGeo } from "@belljar/engine";
import type { LoadedProfile } from "@belljar/runtime";

export interface LeaseRenderResolution {
  readonly renderProfile: Contracts.RenderProfile;
  readonly resolvedPersona?: Contracts.ResolvedPersona;
  readonly humanize?: boolean | Contracts.HumanizeOptions;
}

function explicitPersonaOnly(
  body: Contracts.SessionStealthOptions,
): Contracts.PersonaPresetName | Contracts.PersonaOptions | undefined {
  if (body.persona !== undefined) return body.persona;
  if (body.stealth === true) return "auto";
  if (typeof body.stealth === "object" && body.stealth !== null && body.stealth.persona !== undefined) {
    return body.stealth.persona;
  }
  return undefined;
}

/**
 * Resolves a lease's render profile, persona, and humanize. A saved sticky fingerprint wins unless the
 * caller sent an explicit persona or `stealth: false`; otherwise the persona is merged for the host.
 */
export async function resolveLeaseRender(input: {
  readonly body: Contracts.CreateLease;
  readonly cap: Contracts.CapacityV1;
  readonly loadedProfile?: LoadedProfile;
  readonly defaultRenderProfile: Contracts.RenderProfile;
  readonly defaultUpstreamProxy?: Contracts.UpstreamProxyConfig;
}): Promise<LeaseRenderResolution> {
  const { body, cap, defaultRenderProfile } = input;
  const { persona: personaInput, humanize } = normalizeSessionStealth(body);
  const fallbackMode = cap.renderModes.includes(defaultRenderProfile.mode)
    ? defaultRenderProfile.mode
    : (cap.renderModes[0] ?? "headless-new");
  const microvm = cap.isolation === "microvm_single_use";
  const hostPlatform = microvm ? "linux" : process.platform;
  const nativeCrossOsPersona = Boolean(cap.engine?.capabilities?.nativeCrossOsPersona);
  const sticky = resolveStickyProfileOptions(input.loadedProfile?.data.fingerprint, {
    persona: explicitPersonaOnly(body),
    stealthDisabled: body.stealth === false,
    renderProfile: body.renderProfile,
    humanize,
    enablePdfViewer: body.enablePdfViewer,
    fallbackMode,
    supportedModes: cap.renderModes,
    hostPlatform,
    nativeCrossOsPersona,
    ...(cap.engine?.major !== undefined ? { currentEngineMajor: cap.engine.major } : {}),
  });
  if (sticky.applied && sticky.renderProfile) {
    return {
      renderProfile: sticky.renderProfile,
      ...(sticky.stickyPersona ? { resolvedPersona: sticky.stickyPersona } : {}),
      ...(sticky.humanize !== undefined ? { humanize: sticky.humanize } : {}),
    };
  }
  const merged = await mergeSessionPersona(
    personaInput,
    body.renderProfile,
    {
      mode: body.renderProfile?.mode ?? fallbackMode,
      hostPlatform,
      hostArch: microvm ? "x64" : process.arch,
      upstreamProxy: input.defaultUpstreamProxy,
      nativeCrossOsPersona,
    },
    { resolveMergedPersona, resolveUpstreamProxyWithGeo },
  );
  const baseProfile =
    merged?.renderProfile ??
    (body.renderProfile ? { ...defaultRenderProfile, ...body.renderProfile } : defaultRenderProfile);
  const renderProfile =
    body.enablePdfViewer !== undefined
      ? { ...baseProfile, enablePdfViewer: body.enablePdfViewer }
      : baseProfile;
  const resolvedPersona =
    merged && body.enablePdfViewer !== undefined ? { ...merged.persona, renderProfile } : merged?.persona;
  return {
    renderProfile,
    ...(resolvedPersona ? { resolvedPersona } : {}),
    ...(humanize !== undefined ? { humanize } : {}),
  };
}

/** Captures the lease's coherent persona/render/humanize state for encryption inside a saved profile. */
export function captureLeaseFingerprint(managed: {
  readonly persona?: Contracts.ResolvedPersona;
  readonly renderProfile: Contracts.RenderProfile;
  readonly humanize?: boolean | Contracts.HumanizeOptions;
  readonly readiness?: Contracts.ReadinessReceipt;
}): StickyProfileFingerprint {
  const engineMajor = parseEngineMajor(managed.readiness?.engineVersion);
  return buildStickyProfileFingerprint({
    ...(managed.persona ? { persona: managed.persona } : {}),
    renderProfile: managed.renderProfile,
    ...(managed.humanize !== undefined ? { humanize: managed.humanize } : {}),
    ...(engineMajor !== undefined ? { engineMajor } : {}),
  });
}
