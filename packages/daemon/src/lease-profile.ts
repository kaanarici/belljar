// SPDX-License-Identifier: Apache-2.0
// Sticky encrypted-profile fingerprints: restore on lease create, capture on profile save.
import type * as Contracts from "@belljar/contracts";
import { mergeSessionPersona, normalizeSessionStealth } from "@belljar/contracts";
import {
  buildStickyProfileFingerprint,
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

/**
 * Resolves a lease's render profile, persona, and humanize. A saved sticky fingerprint wins unless the
 * caller sent an explicit persona; otherwise the persona is merged for the host (or native cross-OS engine).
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
  const sticky = resolveStickyProfileOptions(input.loadedProfile?.data.fingerprint, {
    persona: personaInput,
    renderProfile: body.renderProfile,
    humanize,
    enablePdfViewer: body.enablePdfViewer,
    fallbackMode,
    supportedModes: cap.renderModes,
  });
  if (sticky.applied && sticky.renderProfile) {
    return {
      renderProfile: sticky.renderProfile,
      ...(sticky.stickyPersona ? { resolvedPersona: sticky.stickyPersona } : {}),
      ...(sticky.humanize !== undefined ? { humanize: sticky.humanize } : {}),
    };
  }
  const microvm = cap.isolation === "microvm_single_use";
  const merged = await mergeSessionPersona(
    personaInput,
    body.renderProfile,
    {
      mode: body.renderProfile?.mode ?? fallbackMode,
      hostPlatform: microvm ? "linux" : process.platform,
      hostArch: microvm ? "x64" : process.arch,
      upstreamProxy: input.defaultUpstreamProxy,
      nativeCrossOsPersona: Boolean(cap.engine?.capabilities?.nativeCrossOsPersona),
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
  const major = Number.parseInt(managed.readiness?.engineVersion ?? "", 10);
  return buildStickyProfileFingerprint({
    ...(managed.persona ? { persona: managed.persona } : {}),
    renderProfile: managed.renderProfile,
    ...(managed.humanize !== undefined ? { humanize: managed.humanize } : {}),
    ...(Number.isInteger(major) ? { engineMajor: major } : {}),
  });
}
