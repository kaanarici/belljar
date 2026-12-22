// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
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
