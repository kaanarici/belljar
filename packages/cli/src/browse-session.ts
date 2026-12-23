// SPDX-License-Identifier: Apache-2.0
// The session a `browse` command is about: asks its daemon, and remembers what it said for the next command.
import { randomUUID } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import {
  type AdviceWords,
  canonicalWireJson,
  formatGenerationEtag,
  HTTP_V1_ROUTES,
  isProcessAlive,
  messageOf,
  sha256Hex,
} from "@belljar/contracts";

import {
  RemoteFiles,
  RemoteHttpError,
  type RemoteRequest,
  RemoteServer,
  redactActReceipt,
} from "@belljar/sdk";
import {
  type Answer,
  CliError,
  EXIT_STALE,
  EXIT_UNKNOWN,
  endOf,
  FLAGS,
  type Flags,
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

/** What the server refused, under its general code. The reason is in the message. */
export const refusalOf = (error: RemoteHttpError) =>
  new CliError(error.code, error.message, endOf(error, error.code).exitCode);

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
  if (outcome !== "ok") throw new CliError("navigation_failed", `${url} did not load: ${detail ?? outcome}`);
}

export function savedSession(name: string, saved: SavedSessions): SavedSession {
  const { session, isLost } = saved.read(name);
  if (session) return session;
  if (isLost) throw lostWithServer(name);
  const hint = `Run "belljar browse open <url>" first.`;
  throw new CliError("no_active_session", `No active session "${name}". ${hint}`, EXIT_STALE);
}

/** Its browser belonged to a server that is not there any more. */
const lostWithServer = (name: string) =>
  new CliError(
    "session_lost",
    `Session "${name}" ended because its server stopped. Open a new one with "belljar browse open <url>".`,
    EXIT_STALE,
  );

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
      if (!(error instanceof RemoteHttpError))
        throw durable
          ? new CliError("action_unknown_after_dispatch", messageOf(error), EXIT_UNKNOWN)
          : new CliError("op_failed", messageOf(error));
      const { code, status } = error;
      // Another server than the one it was opened on does not know it.
      const isLost = [401, 404].includes(status) && state.isLocal && this.server.origin !== state.endpoint;
      if (isLost || status === 410 || code === "lease_expired" || code === "lease_lost") saved.forget(name);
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
    const since = {
      snapshotId: latestSnapshotId || undefined,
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

/** Whether its server says that it is over. One that cannot be asked, or does not know it, has ended nothing. */
export async function isOver(name: string, saved: SavedSessions, flags: Flags): Promise<boolean> {
  try {
    const session = await OpenSession.find(name, saved, flags);
    const { state } = await session.request<Contracts.LeaseStatus>("");
    return state === "revoked" || state === "reaped";
  } catch (error) {
    return error instanceof RemoteHttpError && error.status === 410;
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

/** With the API key, as a session's own token may not end it. */
export async function closeSession(
  saved: SavedSessions,
  name: string,
  session: SavedSession,
  flags: Flags,
): Promise<Contracts.RetirementReceipt | undefined> {
  const server = session.isLocal
    ? await new LocalDaemon().connect()
    : remoteServer(flags, flags.text("endpoint") ?? session.endpoint);
  return endSession(saved, name, session, new RemoteServer(server));
}
