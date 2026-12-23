// SPDX-License-Identifier: Apache-2.0
// The session a `browse` command is about: asks its daemon, and remembers what it said for the next command.
import { randomUUID } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import {
  type AdviceWords,
  canonicalWireJson,
  formatGenerationEtag,
  HTTP_V1_ROUTES,
  isLoopbackHost,
  isProcessAlive,
  messageOf,
  REFUSAL_WORDS,
  sha256Hex,
} from "@belljar/contracts";

import { RemoteHttpError } from "@belljar/sdk";
import { RemoteFiles, type RemoteRequest, RemoteServer, redactActReceipt } from "@belljar/sdk/internal";
import {
  type Answer,
  CliError,
  EXIT_STALE,
  EXIT_UNKNOWN,
  endOf,
  FLAGS,
  type Flags,
  isRefused,
  type Options,
  refusal,
} from "./command.ts";
import { LocalDaemon, remoteServer } from "./local-daemon.ts";
import type { SavedSession, SavedSessions } from "./saved-sessions.ts";

const END_LIMIT_MS = 30_000;

/** A `browse` command on a session that is open. */
export interface SessionVerb {
  readonly usage: string;
  readonly takes?: readonly [min: number, max: number];
  readonly options?: Options;
  run(session: OpenSession, args: readonly string[], flags: Flags): Promise<Answer>;
}

/** An action the daemon writes down before it takes it. Under one key it is never taken twice. */
export interface Durable {
  readonly key: string;
  readonly run: string;
}

/** The server's own answer. Without one nobody can say whether what was asked for was done. */
export const isAnswer = (error: unknown): error is RemoteHttpError =>
  error instanceof RemoteHttpError && !(error.status >= 500 && error.code === "internal_error");

/** What the server refused, under its general code. The reason is in the message. */
export function refusalOf(error: RemoteHttpError): CliError {
  const [, refused = ""] = /^action_refused:(.+)$/.exec(error.reason ?? "") ?? [];
  const detail = REFUSAL_WORDS[refused];
  if (detail) return refusal({ reason: refused, detail }, IN_BROWSE);
  return new CliError(error.code, error.message, endOf(error, error.code).exitCode);
}

/** A session that is open keeps its allow list, so another site needs another session. */
export const IN_BROWSE: AdviceWords = {
  ...FLAGS,
  allow: (origin) =>
    `Allow it when you open a session: belljar browse open <url> --allow ${origin} --replace (with an --allow for each other site)`,
};

/** Throws unless the page came. */
export function assertArrived(url: string, { receipt }: Contracts.NavigateResult): void {
  const { outcome, detail, refusalReason: reason = outcome } = receipt;
  if (outcome === "egress_refused")
    throw refusal({ reason, detail: detail ?? `${url} was refused`, url }, IN_BROWSE);
  if (outcome !== "ok")
    throw refusal(
      { reason: "navigation_failed", detail: `${url} did not load: ${detail ?? outcome}` },
      IN_BROWSE,
    );
}

/** For a page that can be used, but was not all there when the time was up. */
export const stillLoading = ({ isLoading }: Pick<Contracts.NavigateResult, "isLoading">) =>
  isLoading ? "\nThe page can be used, but it has not finished loading" : "";

export function savedSession(name: string, saved: SavedSessions): SavedSession {
  const { session, isLost } = saved.read(name);
  if (session) return session;
  if (isLost) throw lostWithServer(name);
  throw new CliError("no_active_session", `No active session "${name}". ${REOPEN}`, EXIT_STALE);
}

const REOPEN = "Run: belljar browse open <url>";
/** Its browser belonged to a server that is not there any more. */
export const lostWithServer = (name: string) =>
  new CliError(
    "session_lost",
    `The Belljar server is gone, so session "${name}" ended. ${REOPEN}`,
    EXIT_STALE,
  );
/** A server on this machine that nobody can reach is gone. One elsewhere may only be out of reach. */
const isServerGone = (error: unknown, { endpoint }: SavedSession) =>
  isRefused(error) && isLoopbackHost(new URL(endpoint).hostname);
const outOfReach = (name: string, { endpoint, deadlineMs }: SavedSession) => {
  const leftS = Math.max(0, Math.round((deadlineMs - Date.now()) / 1000));
  return new CliError(
    "endpoint_unavailable",
    `${endpoint} does not answer, so nobody can say whether session "${name}" is still there. It ends by itself in ${leftS} s. To go on without it: belljar browse open <url> --replace`,
    EXIT_UNKNOWN,
  );
};

export class OpenSession {
  readonly server: RemoteServer;
  readonly files: RemoteFiles;

  constructor(
    readonly name: string,
    readonly state: SavedSession,
    private readonly saved: SavedSessions,
    endpoint = state.endpoint,
  ) {
    this.server = new RemoteServer({ endpoint });
    this.files = new RemoteFiles(this.server, state.handle, { token: state.token });
  }

  static async find(name: string, saved: SavedSessions, flags: Flags): Promise<OpenSession> {
    const session = savedSession(name, saved);
    const given = flags.text("endpoint");
    if (given || !session.isLocal) return new OpenSession(name, session, saved, given);
    const daemon = new LocalDaemon();
    const { last } = daemon;
    // One that crashed has left sessions with processes of their own to the next.
    const isThere = last && isProcessAlive(last.pid);
    return new OpenSession(name, session, saved, isThere ? last.url : (await daemon.connect()).endpoint);
  }

  /** Asks for something below the session's own address. */
  request<T>(path: string, request: RemoteRequest = {}): Promise<T> {
    const { handle, token, generation } = this.state;
    const headers = { "if-match": formatGenerationEtag(generation), ...request.headers };
    return this.server.json(`${HTTP_V1_ROUTES.lease(handle)}${path}`, { token, ...request, headers });
  }
  post<T>(path: string, json: object = {}): Promise<T> {
    return this.request(path, { method: "POST", json });
  }

  async call<K extends Contracts.OpName>(
    op: K,
    args: Contracts.OpMap[K]["args"],
    { isChange, durable }: { isChange?: boolean; durable?: Durable } = {},
  ): Promise<Contracts.OpReply<K>> {
    const { name, saved, state } = this;
    const hash = sha256Hex(canonicalWireJson({ op, args }));
    const isAgain = state.unanswered?.hash === hash;
    const { key, run } = durable ?? { key: (isAgain && state.unanswered?.key) || randomUUID() };
    if (isChange && !durable && !isAgain) {
      state.unanswered = { key, hash };
      saved.write(name, { session: state });
    }
    const isDurable = run && { "x-belljar-effect-run": run, connection: "close" };
    const headers = { "idempotency-key": key, "x-belljar-state": "none", ...isDurable };
    try {
      const json = { op, args };
      const reply = await this.request<Contracts.OpReply<K>>("/ops", { method: "POST", headers, json });
      const { latestSnapshotId, humanInteractionSeq, turn = state.seen.turn } = reply.meta;
      state.seen = { latestSnapshotId, humanInteractionSeq, turn };
      state.unanswered = undefined;
      saved.write(name, { session: state });
      return reply;
    } catch (error) {
      if (isServerGone(error, state)) {
        saved.write(name, { isLost: true });
        throw lostWithServer(name);
      }
      if (isRefused(error)) throw outOfReach(name, state);
      if (isChange && !isAnswer(error))
        throw new CliError("action_unknown_after_dispatch", messageOf(error), EXIT_UNKNOWN);
      if (!(error instanceof RemoteHttpError)) throw new CliError("op_failed", messageOf(error));
      const { code, status } = error;
      // Another server than the one it was opened on does not know it.
      const isLost = [401, 404].includes(status) && state.isLocal && this.server.origin !== state.endpoint;
      // Kept in mind, so that the next command, such as `close`, knows what became of it.
      if (isLost) saved.write(name, { isLost });
      else if (status === 410 || code === "lease_expired" || code === "lease_lost") {
        saved.forget(name);
        throw new CliError(code, `Session "${name}" is over (${error.message}). ${REOPEN}`, EXIT_STALE);
      }
      throw isLost ? lostWithServer(name) : refusalOf(error);
    }
  }

  /** Refused when a person or another client has been at the page since the last command. */
  async act(
    step: Contracts.ActionStep,
    options: Contracts.ActOptions = {},
    durable?: Durable,
  ): Promise<Contracts.ActReceipt> {
    const { latestSnapshotId, humanInteractionSeq, turn } = this.state.seen;
    // Only a ref is of a snapshot. A name or a selector is looked for on the page as it is now.
    const { target, to } = step as { target?: unknown; to?: unknown };
    const isByRef = [target, to].some((aim) => typeof aim === "string" && aim.startsWith("@"));
    const since = {
      snapshotId: isByRef ? latestSnapshotId || undefined : undefined,
      expectedHumanInteractionSeq: humanInteractionSeq,
      expectedTurn: turn,
    };
    const { value } = await this.call(
      "act",
      { step, options: { ...since, ...options } },
      { isChange: true, durable },
    );
    // What was typed is not repeated.
    return redactActReceipt(value);
  }
}

/** Ends a session and forgets it. Undefined when it was over already. */
export async function endSession(
  saved: SavedSessions,
  name: string,
  { handle, generation }: Pick<SavedSession, "handle" | "generation">,
  server: RemoteServer,
  reason: Contracts.RetirementReason = "completed",
): Promise<Contracts.RetirementReceipt | undefined> {
  const signal = AbortSignal.timeout(Number(process.env.BELLJAR_CLEANUP_TIMEOUT_MS) || END_LIMIT_MS);
  const headers = { "if-match": formatGenerationEtag(generation) };
  const path = `${HTTP_V1_ROUTES.lease(handle)}?reason=${reason}`;
  const receipt = await server
    .json<Contracts.RetirementReceipt>(path, { method: "DELETE", headers, signal })
    .catch((error: unknown) => {
      if (error instanceof RemoteHttpError && [404, 410].includes(error.status)) return undefined;
      throw error;
    });
  saved.forget(name);
  return receipt;
}

/** The server a session is on, with the API key, as a session's own token may not end it. Undefined if it is gone. */
async function serverOf(session: SavedSession, flags: Flags): Promise<RemoteServer | undefined> {
  if (!session.isLocal)
    return new RemoteServer(remoteServer(flags, flags.text("endpoint") ?? session.endpoint));
  const daemon = new LocalDaemon();
  return (await daemon.isGone()) ? undefined : new RemoteServer(await daemon.connect());
}

/** Whether it is surely over: its server says so, or is gone. One that cannot be asked has ended nothing. */
export async function isOver(session: SavedSession, flags: Flags): Promise<boolean> {
  try {
    const server = await serverOf(session, flags);
    if (!server) return true;
    const { state } = await server.json<Contracts.LeaseStatus>(HTTP_V1_ROUTES.lease(session.handle));
    return state === "revoked" || state === "reaped";
  } catch (error) {
    // Only this user's own server knows all of its sessions.
    const isUnknown = error instanceof RemoteHttpError && error.status === 404 && session.isLocal;
    const isGone = error instanceof RemoteHttpError && error.status === 410;
    return isGone || isUnknown || isServerGone(error, session);
  }
}

/** How it ended, or why there was nothing left to end. */
export async function closeSession(
  saved: SavedSessions,
  name: string,
  session: SavedSession,
  flags: Flags,
): Promise<Contracts.RetirementReceipt | CliError> {
  try {
    const server = await serverOf(session, flags);
    const receipt = server && (await endSession(saved, name, session, server));
    if (receipt) return receipt;
    const isSame = server?.origin === session.endpoint || !session.isLocal;
    if (isSame) return new CliError("session_over", `Session "${name}" was over already.`);
  } catch (error) {
    if (!isServerGone(error, session)) throw isRefused(error) ? outOfReach(name, session) : error;
  }
  saved.forget(name);
  return lostWithServer(name);
}
