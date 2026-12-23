// SPDX-License-Identifier: Apache-2.0
import { type ArtifactStore, type AuditLog, artifactKeys, badRequest, HttpError } from "@belljar/contracts";
import {
  type AsyncProfileStorage,
  assertLatest,
  type EncryptedProfileStore,
  type LoadedProfile,
  ProfileAuthError,
  ProfileError,
  ProfileVersionConflictError,
} from "@belljar/runtime";
import { forbidden } from "./auth.ts";

/** Profiles as artifacts: one per version, written once, so of two writers one loses. */
export function artifactProfiles(store: ArtifactStore): AsyncProfileStorage {
  const versions = async (key: string) => {
    const found = await store.list(artifactKeys.profile(key));
    return found
      .map((artifact) => ({ key: artifact.key, version: Number(artifact.about) }))
      .sort((a, b) => b.version - a.version);
  };
  return {
    async get(key) {
      const [latest] = await versions(key);
      const found = latest && (await store.get(latest.key));
      return found ? JSON.parse(Buffer.from(found.body).toString()) : null;
    },
    async put(key, record, expectedVersion) {
      assertLatest(record, expectedVersion, (await versions(key))[0]?.version ?? 0);
      const { version } = record;
      const path = `${artifactKeys.profile(key)}${version}`;
      const isWritten = await store.put(path, Buffer.from(JSON.stringify(record)), {
        about: version,
        isNew: true,
      });
      const [latest, ...older] = await versions(key);
      if (!isWritten || (latest && latest.version > version)) {
        if (isWritten) await store.delete(path);
        throw new ProfileVersionConflictError(
          record.principalId,
          record.profileId,
          version - 1,
          latest?.version ?? 0,
        );
      }
      for (const old of older) await store.delete(old.key);
    },
    async delete(key) {
      const found = await versions(key);
      for (const { key: path } of found) await store.delete(path);
      return found.length > 0;
    },
  };
}

export function profileRefusal(error: unknown): unknown {
  if (error instanceof ProfileError) {
    const { reason, message } = error;
    const isOurs = reason === "key_missing" || reason === "key_invalid";
    // Where things are on this machine is for whoever runs it.
    if (isOurs) console.error(`belljar-daemon: ${message}`);
    return new HttpError(
      isOurs ? 500 : 409,
      isOurs ? "internal_error" : "bad_request",
      `profile_${reason}`,
      undefined,
      {
        retryable: false,
        message: isOurs
          ? "The server has no good key for its saved logins; its log says which file"
          : message,
      },
    );
  }
  return error instanceof ProfileAuthError ? forbidden(`profile_${error.reason}`) : error;
}

/** Undefined when nothing was saved under that name yet. Someone else's answers the same. */
export async function loadProfile(
  store: EncryptedProfileStore | undefined,
  audit: AuditLog,
  principalId: string,
  profileId: string,
): Promise<LoadedProfile | undefined> {
  if (!store) throw badRequest("profile_store_unavailable");
  const loaded = await store.loadAsync({ principalId, profileId }).catch((error: unknown) => {
    throw profileRefusal(error);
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
