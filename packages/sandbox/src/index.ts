// SPDX-License-Identifier: Apache-2.0
export {
  generateManifestSigningKeyPair,
  ManifestVerificationError,
  type SignedCohortManifest,
  sha256File,
  signCohortManifest,
} from "./manifest.ts";
export { createMockFirecrackerSpawner } from "./mock-vmm.ts";
export type { FirecrackerEgressTransport } from "./netns-egress.ts";
export {
  computeRenderProfileDigest,
  type FirecrackerBootStrategy,
  FirecrackerLeaseProvider,
  type FirecrackerLeaseProviderOptions,
  type ForkLeaseOptions,
  type ForkRefusalReason,
  ForkSecurityError,
  type HibernatedVmSnapshot,
  type HibernateLeaseOptions,
  HibernationError,
  type HibernationRefusalReason,
  MAX_FORK_COUNT,
  type ResumeHibernatedLeaseOptions,
} from "./provider.ts";
export { GUEST_INIT_PROTOCOL, GuestRebindError } from "./vsock-protocol.ts";
