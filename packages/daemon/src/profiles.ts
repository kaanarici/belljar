// SPDX-License-Identifier: Apache-2.0
import { type AuditLog, badRequest, HttpError } from "@belljar/contracts";
import {
  type EncryptedProfileStore,
  type LoadedProfile,
  ProfileAuthError,
  ProfileRefusedError,
  ProfileStoreError,
} from "@belljar/runtime";
import { forbidden } from "./auth.ts";

/** What the caller hears of it. What is wrong with this machine is told to whoever runs it. */
export function profileRefusal(error: unknown, store?: EncryptedProfileStore): unknown {
  if (error instanceof ProfileAuthError) return forbidden(`profile_${error.reason}`);
  if (error instanceof ProfileRefusedError) return refusedProfile(error);
  if (!(error instanceof ProfileStoreError)) return error;
  console.error(`belljar-daemon: ${error.message}`);
  const message = store?.isCallers
    ? error.message
    : `The server cannot use its saved logins (${error.reason}). Whoever runs it finds out why in its output, in the line that begins with "belljar-daemon: Saved logins"`;
  return new HttpError(500, "internal_error", `profile_${error.reason}`, undefined, {
    retryable: false,
    message,
  });
}
export const refusedProfile = ({ reason, message }: { reason: string; message: string }): HttpError =>
  new HttpError(409, "bad_request", `profile_${reason}`, undefined, { message });

/** Undefined when nothing was saved under that name yet. Someone else's answers the same. */
export async function loadProfile(
  store: EncryptedProfileStore | undefined,
  audit: AuditLog,
  principalId: string,
  profileId: string,
): Promise<LoadedProfile | undefined> {
  if (!store) throw badRequest("profile_store_unavailable");
  const loaded = await store.loadAsync({ principalId, profileId }).catch((error: unknown) => {
    throw profileRefusal(error, store);
  });
  if (!loaded) return undefined;
  audit.record({ event: "profile.loaded", principalId, resourceId: profileId, outcome: "ok" });
  return loaded;
}

/** For a request that is about that login. */
export async function requireProfile(...asked: Parameters<typeof loadProfile>): Promise<LoadedProfile> {
  const loaded = await loadProfile(...asked);
  if (!loaded) throw new HttpError(404, "not_found", "profile_not_found");
  return loaded;
}
