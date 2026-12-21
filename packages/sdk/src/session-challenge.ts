// SPDX-License-Identifier: Apache-2.0
// Cohesive SDK helpers for challenge handling, sticky profile fingerprints, and engine slot validation.
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { mergeSessionPersona } from "@belljar/contracts";
import {
  buildStickyProfileFingerprint,
  type ChallengeEvent,
  type ChallengeSolver,
  type EngineSlotConfig,
  type HandleChallengeOptions,
  type HandleChallengeResult,
  isValidEngineLabel,
  resolveStickyProfileOptions,
  type StickyProfileFingerprint,
} from "@belljar/contracts/stealth";
import {
  type LocalLeaseProviderOptions,
  resolveMergedPersona,
  resolveUpstreamProxyWithGeo,
} from "@belljar/engine";
import { type ChallengeRunnerOps, type LoadedProfile, runChallengeHandler } from "@belljar/runtime";

const log = debuglog("belljar");
const MAX_CHALLENGE_EVENTS = 128;

export interface SessionChallengeHelperOptions extends ChallengeRunnerOps {
  readonly solver?: ChallengeSolver;
  readonly onEvent?: (event: ChallengeEvent) => void;
}

export class SessionChallengeHelper {
  readonly #ops: ChallengeRunnerOps;
  readonly #defaultSolver?: ChallengeSolver;
  readonly #defaultOnEvent?: (event: ChallengeEvent) => void;
  readonly #events: ChallengeEvent[] = [];

  constructor(options: SessionChallengeHelperOptions) {
    this.#ops = {
      ...(options.leaseId !== undefined ? { leaseId: options.leaseId } : {}),
      detect: options.detect,
      snapshot: options.snapshot,
      screenshot: options.screenshot,
      evalIsolated: options.evalIsolated,
      withHumanControl: options.withHumanControl,
    };
    this.#defaultSolver = options.solver;
    this.#defaultOnEvent = options.onEvent;
  }

  events(): ChallengeEvent[] {
    return [...this.#events];
  }

  handle(options: HandleChallengeOptions = {}): Promise<HandleChallengeResult> {
    const solver = options.solver ?? this.#defaultSolver;
    const callOnEvent = options.onEvent;
    const defaultOnEvent = this.#defaultOnEvent;
    const notify = (fn: ((ev: ChallengeEvent) => void) | undefined, ev: ChallengeEvent, label: string) => {
      if (!fn) return;
      try {
        fn(ev);
      } catch (error) {
        log(`session-challenge: ${label} threw: ${String(error)}`);
      }
    };
    return runChallengeHandler(this.#ops, {
      ...options,
      ...(solver ? { solver } : {}),
      onEvent: (event) => {
        this.#events.push(event);
        if (this.#events.length > MAX_CHALLENGE_EVENTS) {
          this.#events.splice(0, this.#events.length - MAX_CHALLENGE_EVENTS);
        }
        notify(defaultOnEvent, event, "default onChallengeEvent");
        notify(callOnEvent, event, "onEvent");
      },
    });
  }
}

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
  const version = state.engineVersion ?? state.readiness?.engineVersion;
  const majorMatch = version?.match(/\b(\d{2,3})\.\d+/);
  const parsedMajor = majorMatch?.[1] ? Number.parseInt(majorMatch[1], 10) : undefined;
  const engineMajor =
    parsedMajor !== undefined && parsedMajor >= 50 && parsedMajor <= 999 ? parsedMajor : undefined;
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

export async function resolveLocalOpenStealth(input: {
  savedFingerprint: StickyProfileFingerprint | undefined;
  personaInput: Contracts.PersonaPresetName | Contracts.PersonaOptions | undefined;
  requestedRenderProfile: Contracts.RenderProfile | undefined;
  humanize: boolean | Contracts.HumanizeOptions | undefined;
  enablePdfViewer: boolean | undefined;
  fallbackMode: Contracts.RenderMode;
  upstreamProxy: Contracts.UpstreamProxyConfig | undefined;
  requestedEngineLabel?: string;
  localEngineSlot?: {
    readonly label?: string;
    readonly capabilities?: { readonly nativeCrossOsPersona?: boolean };
  };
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
  const sticky = resolveStickyProfileOptions(input.savedFingerprint, {
    persona: input.personaInput,
    renderProfile: input.requestedRenderProfile,
    humanize: input.humanize,
    enablePdfViewer: input.enablePdfViewer,
    fallbackMode: input.fallbackMode,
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
      ...(input.localEngineSlot?.capabilities?.nativeCrossOsPersona ? { nativeCrossOsPersona: true } : {}),
    },
    { resolveMergedPersona, resolveUpstreamProxyWithGeo },
  );
  return {
    renderProfile: merged?.renderProfile ?? input.requestedRenderProfile,
    humanize: input.humanize,
    persona: merged?.persona,
  };
}
