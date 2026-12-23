// SPDX-License-Identifier: Apache-2.0
// What `browse` remembers from one command to the next: a private file for each session.
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type SessionMetaDelta, writeAtomicPrivateFile } from "@belljar/contracts";
import { badRequest } from "./command.ts";
import { readIfThere, withLock } from "./lock.ts";

const LOCK_LIMIT_MS = 15_000;

/** A request whose answer has not arrived. Asked again, it goes under the same key, and is not done twice. */
export interface Unanswered {
  readonly key: string;
  readonly hash: string;
}

export interface SavedSession {
  readonly endpoint: string;
  readonly isLocal: boolean;
  readonly handle: string;
  readonly leaseId: string;
  readonly generation: number;
  readonly deadlineMs: number;
  readonly readOnly: boolean;
  readonly token: string;
  /** Whether it can be given secrets. */
  readonly hasSecrets?: boolean;
  /** The saved login it was opened with. */
  readonly profile?: string;
  /** How the last command left it. Where somebody else has been since, the next one is refused. */
  seen: Pick<SessionMetaDelta, "latestSnapshotId" | "humanInteractionSeq" | "turn">;
  unanswered?: Unanswered;
}

export interface Saved {
  readonly session?: SavedSession;
  readonly opening?: Unanswered & { readonly deadlineMs: number };
  /** Its server was stopped, and it ended with it. */
  readonly isLost?: boolean;
}

export class SavedSessions {
  readonly #dir: string;

  constructor(runtimeDir: string) {
    this.#dir = join(runtimeDir, "sessions");
  }

  #path(name: string, kind = "json"): string {
    const safe = name.replace(/[^\w.-]/g, "_").slice(0, 64);
    if (/^\.{0,2}$/.test(safe)) throw badRequest(`Invalid session name: "${name}"`);
    return join(this.#dir, `${safe}.${kind}`);
  }

  read(name: string): Saved {
    return JSON.parse(readIfThere(this.#path(name)) ?? "{}");
  }
  write(name: string, saved: Saved): void {
    writeAtomicPrivateFile(this.#path(name), JSON.stringify(saved, null, 2));
  }
  forget(name: string): void {
    rmSync(this.#path(name), { force: true });
  }
  /** Those that are open or opening. */
  list(): (Saved & { readonly name: string })[] {
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const names = readdirSync(this.#dir).flatMap((file) => /^(.+)\.json$/.exec(file)?.[1] ?? []);
    return names
      .sort()
      .map((name) => ({ name, ...this.read(name) }))
      .filter(({ isLost }) => !isLost);
  }

  /** One command at a time for each session. */
  alone<T>(name: string, work: () => Promise<T>): Promise<T> {
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    return withLock(this.#path(name, "lock"), LOCK_LIMIT_MS, work);
  }
}
