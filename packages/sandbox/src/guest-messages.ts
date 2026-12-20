// SPDX-License-Identifier: Apache-2.0
import type { RenderProfile } from "@belljar/contracts";
export interface GuestReadyMessage {
  type: "GUEST_READY";
  protocol: string;
  state: "UNBOUND";
  vmgenidForkCount: number;
  crngReseeded: boolean;
  nicCount: number;
  chromePageCacheWarm?: boolean;
  chromePrewarmed?: boolean;
  preattachedReady?: boolean;
  chromeReady?: boolean;
  chromeVersion?: string;
  chromeDigest?: string;
  /** The guest understands `PREWARM` (launch a sealed Chrome on about:blank before any BIND). */
  prewarmCapable?: boolean;
}

/** Chrome launch flags the guest applies at BIND; an absent field keeps the guest default. */
export type GuestLaunchFields = Partial<
  Record<
    | "userAgent"
    | "chromeScreenInfo"
    | "chromeWindowSize"
    | "chromeWindowPosition"
    | "chromeLocale"
    | "chromeAcceptLanguages"
    | "chromeTimeZone",
    string
  >
> & {
  /** Seeds `plugins.always_open_pdf_externally` so `application/pdf` navigations download. */
  disablePdfViewer?: boolean;
};

export interface GuestBindRequest extends GuestLaunchFields {
  type: "BIND";
  protocol: string;
  leaseId: string;
  generation: number;
  nonce: string;
  imageDigest: string;
  policyDigest: string;
  hostTimeMs: number;
  entropyHex: string;
  requireVmgenidReseed: boolean;
  renderProfile: RenderProfile;
}

export interface GuestBoundReceipt {
  type: "BOUND";
  protocol: string;
  leaseId: string;
  generation: number;
  nonce: string;
  imageDigest: string;
  engineDigest: string;
  engineVersion: string;
  runtimeInstanceId: string;
  vmgenidForkCount: number;
  crngReseeded: boolean;
  nicCount: number;
  chromeReady: boolean;
  chromePrewarmed?: boolean;
  chromePid?: number;
  preattachedTargetId?: string;
  preattachedSessionId?: string;
  /** The guest wall clock agrees with `hostTimeMs` (stepped with `clock_settime` when it lagged). */
  clockSynced?: boolean;
  /** `hostTimeMs` minus the guest wall clock before any correction. */
  clockSkewMs?: number;
  /** Guest-measured Chrome fork+exec to first `Browser.getVersion` reply (absent on older guests). */
  chromeLaunchMs?: number;
}

/** Unbound-pool warmup: reseed the CRNG, set the clock, then launch Chrome on about:blank with egress sealed. */
export interface GuestPrewarmRequest {
  type: "PREWARM";
  protocol: string;
  hostTimeMs: number;
  entropyHex: string;
  userAgent?: string;
}

export interface GuestPrewarmedReceipt {
  type: "PREWARMED";
  protocol: string;
  vmgenidForkCount: number;
  crngReseeded: boolean;
  chromeReady: boolean;
  preattachedReady: boolean;
  clockSynced?: boolean;
  clockSkewMs?: number;
  /** Guest-measured Chrome launch and blank-target preattach round trips (absent on older guests). */
  chromeLaunchMs?: number;
  preattachMs?: number;
  error?: string;
}

export interface GuestErrorFrame {
  type: "ERROR";
  code: string;
  message: string;
}
