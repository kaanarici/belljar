// SPDX-License-Identifier: Apache-2.0
// Every option there is, by name. One that is not here would do nothing, and nobody would hear of it.
import type * as Contracts from "@belljar/contracts";
import { BelljarError, PAGE_OPS } from "@belljar/contracts";
import type { CreateBrowserOptions, OpenSessionOptions } from "./open-options.ts";

/** The compiler holds each list to its type. */
type Names<T> = Readonly<Record<keyof T, true>>;

export const BROWSER_OPTIONS: Names<Required<CreateBrowserOptions>> = {
  endpoint: true,
  apiKey: true,
  fetch: true,
  warmPoolSize: true,
  maxConcurrent: true,
  defaultRenderProfile: true,
  defaultSpkiPins: true,
  admission: true,
  executablePath: true,
  graphicsMode: true,
  displayMode: true,
  extraChromeArgs: true,
  slotStartupTimeoutMs: true,
  upstreamProxy: true,
  fallbackUpstreamProxies: true,
  caBundlePem: true,
  onExfilAttempt: true,
};
export const SESSION_OPTIONS: Names<Required<OpenSessionOptions>> = {
  upstreamProxy: true,
  principalId: true,
  capability: true,
  renderProfile: true,
  enablePdfViewer: true,
  allow: true,
  quietDenyAllWarning: true,
  egressPolicy: true,
  ttlMs: true,
  waitMs: true,
  deadlineMs: true,
  requestId: true,
  profile: true,
  workspaceId: true,
  labels: true,
  extensions: true,
  extensionIds: true,
  persona: true,
  stealth: true,
  humanize: true,
};
export const EGRESS_OPTIONS: Names<Required<Contracts.EgressPolicy>> = {
  allowedOrigins: true,
  allowedHosts: true,
  allowPublicInternet: true,
  allowLoopbackOrigins: true,
  allowPrivateIps: true,
  spkiPins: true,
  stripResourceTypes: true,
  maxBytes: true,
  followOffsiteRedirects: true,
  readOnly: true,
};
export const SECRET_OPTIONS: Names<Required<Contracts.RegisterSecretOptions>> = {
  allowedOrigins: true,
  minLength: true,
  type: true,
};

export const FORK_OPTIONS: Names<Contracts.ForkSessionOptions> = {
  count: true,
  ttlMs: true,
  egressPolicy: true,
};
export const GOTO_OPTIONS: Names<Contracts.NavigateOptions> = {
  waitUntil: true,
  timeoutMs: true,
  throwOnRefusal: true,
  signal: true,
};
export const ACT_OPTIONS: Names<Contracts.ActOptions> = {
  expect: true,
  snapshotId: true,
  settle: true,
  settleQuietMs: true,
  settleMaxMs: true,
  checkHandoff: true,
  expectedHumanInteractionSeq: true,
  expectedTurn: true,
  idempotencyKey: true,
  throwOnRefusal: true,
  returnSnapshot: true,
  returnSnapshotOptions: true,
  humanize: true,
  signal: true,
};
export const EXTRACT_OPTIONS: Names<{ all?: boolean }> = { all: true };
const { expect: _ofOneStep, ...OF_ANY_STEP } = ACT_OPTIONS;
export const RUN_OPTIONS: Names<Contracts.BatchRunOptions> = { ...OF_ANY_STEP, stopOnError: true };
export const SNAPSHOT_OPTIONS = { ...PAGE_OPS.snapshot.fields, signal: true };

class UnknownOptionError extends BelljarError {
  override readonly name = "UnknownOptionError";
  readonly code = "unknown_option";
}

/** Throws at the first option of `given` that `call` does not take. */
export function assertKnown(call: string, given: object | undefined, known: Names<object>): void {
  const unknown = Object.entries(given ?? {}).find(
    ([name, value]) => value !== undefined && !Object.hasOwn(known, name),
  );
  if (unknown)
    throw new UnknownOptionError(
      `${call} has no option "${unknown[0]}". It takes ${Object.keys(known).sort().join(", ")}`,
    );
}
