// SPDX-License-Identifier: Apache-2.0
// Cohesive SDK helpers for session open: sticky profile fingerprints, local stealth resolution, and engine slots.
import type * as Contracts from "@belljar/contracts";
import { mergeSessionPersona } from "@belljar/contracts";
import {
  buildStickyProfileFingerprint,
  type ChallengeEvent,
  type ChallengeSolver,
  type EngineSlotConfig,
  type EngineSlotInfo,
  isValidEngineLabel,
  parseEngineMajor,
  resolveStickyProfileOptions,
  type StickyProfileFingerprint,
} from "@belljar/contracts/stealth";
import {
  type LocalLeaseProviderOptions,
  resolveMergedPersona,
  resolveUpstreamProxyWithGeo,
} from "@belljar/engine";
import type { LoadedProfile } from "@belljar/runtime";

export type { BrowserFetchOptions } from "./browser-fetch.ts";
export {
  type CreateBrowserOptions,
  DEFAULT_SESSION_TTL_MS,
  type OpenSessionOptions,
  type OpenSessionProfileOptions,
} from "./browser-options.ts";
export {
  type LeaseRefusal,
  LeaseRefusedError,
  SessionClosedError,
  type SessionClosedReason,
} from "./errors.ts";
export {
  CatalogClientV10,
  type SnapshotV10Input,
  type WatchV10Input,
} from "./generated/v1_0/catalog-client.ts";
export {
  type ExecuteGraduatedReadCallOptions,
  type GraduatedReadClient,
  GraduatedReadRequestError,
  type RegisterGraduatedReadOptions,
} from "./graduated-reads.ts";
export type {
  ListNetworkRequestsOptions,
  NetworkRequestDetail,
  NetworkRequestPart,
  NetworkRequestSummary,
} from "./network-inspection.ts";
export {
  RemoteLeaseProvider,
  type RemoteLeaseProviderOptions,
  validateRemoteEndpointUrl,
} from "./remote-provider.ts";
export type {
  AttachedCdpController,
  HandoffEndpoint,
  OpenHandoffEndpointOptions,
  SaveSessionProfileOptions,
} from "./session-access.ts";
export type {
  CdpBridgeEndpoint,
  LiveViewEndpoint,
  OpenCdpEndpointOptions,
  OpenLiveViewOptions,
} from "./session-endpoints.ts";
export { createRemoteCatalogTransport } from "./session-ops.ts";
export type { WebhookDlqQuery } from "./webhooks.ts";

export function attachStickyFingerprint(
  data: Contracts.ProfileBundleData,
  state: {
    readonly persona?: Contracts.ResolvedPersona;
    readonly renderProfile?: Contracts.RenderProfile;
    readonly humanize?: boolean | Contracts.HumanizeOptions;
    readonly engineVersion?: string;
    readonly readiness?: { readonly engineVersion?: string };
  },
  includeFingerprint = true,
): Contracts.ProfileBundleData {
  if (includeFingerprint === false || !state.renderProfile) return data;
  const engineMajor = parseEngineMajor(state.engineVersion ?? state.readiness?.engineVersion);
  return {
    ...data,
    fingerprint: buildStickyProfileFingerprint({
      ...(state.persona ? { persona: state.persona } : {}),
      renderProfile: state.renderProfile,
      ...(state.humanize !== undefined ? { humanize: state.humanize } : {}),
      ...(engineMajor !== undefined ? { engineMajor } : {}),
    }),
  };
}

/** Validates an optional `engineLabel` and fails closed before launching Chrome or hitting a remote daemon. */
export function assertValidEngineLabel(label: string | undefined, fieldName = "engineLabel"): void {
  if (label !== undefined && !isValidEngineLabel(label)) {
    throw new TypeError(`Invalid ${fieldName} "${label}" (expected [A-Za-z0-9][A-Za-z0-9._-]{0,63})`);
  }
}

/** Maps `CreateBrowserOptions.engine` onto `LocalLeaseProviderOptions.engineSlot` without leaking unknown keys. */
export function applyEngineSlotOptions<
  T extends LocalLeaseProviderOptions & {
    engine?: EngineSlotConfig;
    challengeSolver?: ChallengeSolver;
    onChallengeEvent?: (event: ChallengeEvent) => void;
  },
>(options: T): LocalLeaseProviderOptions {
  const { engine, challengeSolver: _cs, onChallengeEvent: _oce, ...rest } = options;
  if (engine?.label !== undefined) assertValidEngineLabel(engine.label, "engine.label");
  return {
    ...rest,
    ...(engine ? { engineSlot: engine } : {}),
  };
}

export function loadSessionProfile(
  profile: {
    store: {
      load: (params: {
        principalId: string;
        profileId: string;
        allowedOrigins?: readonly string[];
      }) => LoadedProfile | null;
    };
    profileId: string;
    allowedOrigins?: readonly string[];
    required?: boolean;
  },
  principalId: string,
): LoadedProfile | null {
  const loaded = profile.store.load({
    principalId,
    profileId: profile.profileId,
    ...(profile.allowedOrigins ? { allowedOrigins: profile.allowedOrigins } : {}),
  });
  if (profile.required && !loaded) {
    throw new Error(
      `Required encrypted profile "${profile.profileId}" not found for principal "${principalId}"`,
    );
  }
  return loaded;
}

function explicitPersonaOnly(
  options: Contracts.SessionStealthOptions,
): Contracts.PersonaPresetName | Contracts.PersonaOptions | undefined {
  if (options.persona !== undefined) return options.persona;
  if (options.stealth === true) return "auto";
  if (
    typeof options.stealth === "object" &&
    options.stealth !== null &&
    options.stealth.persona !== undefined
  ) {
    return options.stealth.persona;
  }
  return undefined;
}

export async function resolveLocalOpenStealth(input: {
  savedFingerprint: StickyProfileFingerprint | undefined;
  stealthOptions: Contracts.SessionStealthOptions;
  personaInput: Contracts.PersonaPresetName | Contracts.PersonaOptions | undefined;
  explicitRenderProfile: Contracts.RenderProfile | undefined;
  requestedRenderProfile: Contracts.RenderProfile | undefined;
  humanize: boolean | Contracts.HumanizeOptions | undefined;
  enablePdfViewer: boolean | undefined;
  fallbackMode: Contracts.RenderMode;
  supportedModes?: readonly Contracts.RenderMode[];
  upstreamProxy: Contracts.UpstreamProxyConfig | undefined;
  requestedEngineLabel?: string;
  localEngineSlot?: EngineSlotInfo;
}): Promise<{
  renderProfile: Contracts.RenderProfile | undefined;
  humanize: boolean | Contracts.HumanizeOptions | undefined;
  persona: Contracts.ResolvedPersona | undefined;
}> {
  if (
    input.requestedEngineLabel !== undefined &&
    input.localEngineSlot !== undefined &&
    input.requestedEngineLabel !== input.localEngineSlot.label
  ) {
    throw new Error(
      `Engine label mismatch: requested "${input.requestedEngineLabel}", local engine has ${input.localEngineSlot.label ? `"${input.localEngineSlot.label}"` : "no label"}`,
    );
  }
  const nativeCrossOsPersona = Boolean(input.localEngineSlot?.capabilities?.nativeCrossOsPersona);
  const sticky = resolveStickyProfileOptions(input.savedFingerprint, {
    persona: explicitPersonaOnly(input.stealthOptions),
    stealthDisabled: input.stealthOptions.stealth === false,
    renderProfile: input.explicitRenderProfile,
    humanize: input.humanize,
    enablePdfViewer: input.enablePdfViewer,
    fallbackMode: input.fallbackMode,
    ...(input.supportedModes ? { supportedModes: input.supportedModes } : {}),
    hostPlatform: process.platform,
    nativeCrossOsPersona,
    ...(input.localEngineSlot?.major !== undefined
      ? { currentEngineMajor: input.localEngineSlot.major }
      : {}),
  });
  if (sticky.applied) {
    return {
      renderProfile: sticky.renderProfile,
      humanize: sticky.humanize,
      persona: sticky.stickyPersona,
    };
  }
  const merged = await mergeSessionPersona(
    input.personaInput,
    input.requestedRenderProfile,
    {
      mode: input.requestedRenderProfile?.mode ?? input.fallbackMode,
      upstreamProxy: input.upstreamProxy,
      ...(nativeCrossOsPersona ? { nativeCrossOsPersona: true } : {}),
    },
    { resolveMergedPersona, resolveUpstreamProxyWithGeo },
  );
  return {
    renderProfile: merged?.renderProfile ?? input.requestedRenderProfile,
    humanize: input.humanize,
    persona: merged?.persona,
  };
}

const DEFAULT_RETRY_MS = 250;

export const warnDenyAll = (): void =>
  console.warn(
    '[belljar] open() has no allow-list; goto() will be refused. Pass allow: ["https://site"] or ["*"] ' +
      "(or allow: [] to keep deny-all and silence this warning).",
  );

export interface WaitForBrowser {
  readonly waitMs: number;
  /** The caller named an absolute deadline, so waiting uses up the session's own time. */
  readonly fixedDeadline: boolean;
}

export interface LaunchExtras {
  readonly enableDownloads?: boolean;
  readonly loadedProfile?: LoadedProfile;
  readonly wait?: WaitForBrowser;
}

/** Acquires a lease, asking again while every browser is busy, for up to `waitMs`. */
export async function acquireWhenFree(
  provider: Pick<Contracts.LeaseProvider, "acquire">,
  spec: Contracts.SessionSpec,
  requestId: string,
  { waitMs, fixedDeadline }: WaitForBrowser = { waitMs: 0, fixedDeadline: true },
  isClosed: () => boolean = () => false,
): Promise<Contracts.AcquireResult> {
  const lifetimeMs = spec.deadlineMs - Date.now();
  const giveUpAtMs = Date.now() + waitMs;
  for (let attempt = 0; ; attempt++) {
    const deadlineMs = attempt === 0 || fixedDeadline ? spec.deadlineMs : Date.now() + lifetimeMs;
    // A refusal is remembered under its request id, so each retry needs its own.
    const id = attempt === 0 ? requestId : `${requestId}-${attempt}`;
    const acquired = await provider.acquire({ ...spec, deadlineMs }, id, deadlineMs);
    const leftMs = giveUpAtMs - Date.now();
    if (acquired.ok || acquired.outcome !== "capacity_refused" || leftMs <= 0 || isClosed()) return acquired;
    // Spread the waiters out, or they all come back at the same moment for one free browser.
    const pauseMs = (acquired.retryAfterMs ?? DEFAULT_RETRY_MS) * (0.5 + Math.random());
    await new Promise((resolve) => setTimeout(resolve, Math.min(leftMs, pauseMs)));
  }
}
