// SPDX-License-Identifier: Apache-2.0
// The options each call takes. Any other is refused by its name: a guard that is misspelled would just be missing.
import type * as Contracts from "@belljar/contracts";
import { BelljarError, PAGE_OPS, secretScope } from "@belljar/contracts";
import { NEUTRAL } from "./hooks.ts";
import type { CreateBrowserOptions, OpenSessionOptions } from "./open-options.ts";

/** The compiler asks for every name. */
type Names<T> = Readonly<Record<keyof T, unknown>>;

const RUN = {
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
} as const;
const OPTIONS = {
  createBrowser: {
    endpoint: true,
    apiKey: true,
    fetch: true,
    executablePath: true,
    warmPoolSize: true,
    maxConcurrent: true,
    defaultRenderProfile: true,
    defaultSpkiPins: true,
    graphicsMode: true,
    displayMode: true,
    extraChromeArgs: true,
    slotStartupTimeoutMs: true,
    admission: true,
    upstreamProxy: true,
    fallbackUpstreamProxies: true,
    caBundlePem: true,
    onExfilAttempt: true,
  } satisfies Names<CreateBrowserOptions>,
  open: {
    allow: true,
    egressPolicy: true,
    capability: true,
    profile: true,
    ttlMs: true,
    deadlineMs: true,
    waitMs: true,
    renderProfile: true,
    persona: true,
    stealth: true,
    humanize: true,
    enablePdfViewer: true,
    upstreamProxy: true,
    extensions: true,
    extensionIds: true,
    workspaceId: true,
    labels: true,
    principalId: true,
    requestId: true,
    quietDenyAllWarning: true,
  } satisfies Names<OpenSessionOptions>,
  egressPolicy: {
    readOnly: true,
    followOffsiteRedirects: true,
    allowedOrigins: true,
    allowedHosts: true,
    allowPublicInternet: true,
    allowLoopbackOrigins: true,
    allowPrivateIps: true,
    spkiPins: true,
    stripResourceTypes: true,
    maxBytes: true,
  } satisfies Names<Contracts.EgressPolicy>,
  fork: { count: true, ttlMs: true, egressPolicy: true } satisfies Names<Contracts.ForkSessionOptions>,
  use: NEUTRAL satisfies Names<Contracts.SessionHooks>,
  registerSecret: secretScope satisfies Names<Contracts.RegisterSecretOptions>,
  goto: {
    waitUntil: true,
    timeoutMs: true,
    throwOnRefusal: true,
    signal: true,
  } satisfies Names<Contracts.NavigateOptions>,
  act: { ...RUN, expect: true } satisfies Names<Contracts.ActOptions>,
  run: { ...RUN, stopOnError: true } satisfies Names<Contracts.BatchRunOptions>,
  snapshot: {
    ...PAGE_OPS.snapshot.fields,
    signal: true,
  } satisfies Names<Contracts.SnapshotOptions & Contracts.SnapshotCatalogInput>,
};

export class UnknownOptionError extends BelljarError {
  readonly code = "unknown_option";
  constructor(call: string, option: string, known: readonly string[]) {
    super(`${call} has no option ${JSON.stringify(option)}; it takes ${known.join(", ")}`);
    this.name = "UnknownOptionError";
  }
}

/** Throws on an option that `call` does not take. */
export function assertKnown(call: keyof typeof OPTIONS, given: object = {}): void {
  const known = Object.keys(OPTIONS[call]);
  for (const [name, value] of Object.entries(given))
    if (value !== undefined && !known.includes(name)) throw new UnknownOptionError(call, name, known);
}
