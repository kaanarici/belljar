// SPDX-License-Identifier: Apache-2.0
// `browse open`: asks for a browser, goes to a page with it, and keeps it for the next commands.
import { randomUUID } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import {
  canonicalWireJson,
  formatGenerationEtag,
  HTTP_V1_ROUTES,
  messageOf,
  sha256Hex,
  tooLong,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { RemoteHttpError, RemoteServer } from "@belljar/sdk";
import { parseAllow, policyFor } from "./allow.ts";
import { assertArrived, closeSession, endSession, isOver, OpenSession, refusalOf } from "./browse-session.ts";
import {
  type Answer,
  badRequest,
  CliError,
  EXIT_UNKNOWN,
  type Flags,
  flag,
  option,
  repeated,
} from "./command.ts";
import { serverFor } from "./local-daemon.ts";
import { looksFrom, STEALTH_OPTIONS } from "./looks.ts";
import type { SavedSessions } from "./saved-sessions.ts";

const DEFAULT_TTL_MS = 5 * 60_000;

export const OPEN_OPTIONS = {
  allow: repeated(),
  "ttl-ms": option(),
  replace: flag(),
  "read-only": flag(),
  "no-pdf-viewer": flag(),
  workspace: option(),
  "extension-id": repeated(),
  ...STEALTH_OPTIONS,
};

/** Without `--allow`, the site itself. */
function allowedBy(flags: Flags, url: string): string[] {
  const given = flags.list("allow");
  const name = given.length ? "--allow" : "<url>";
  try {
    return parseAllow(given.length ? given : [url], { name, isLoopbackAllowed: true });
  } catch (error) {
    throw badRequest(messageOf(error));
  }
}

/** Waits until the browser is up, and takes it over. */
async function attach(server: RemoteServer, { handle, status: first }: Contracts.CreateReply) {
  let status = first;
  while (!status.ready || !status.owner) {
    const { failureCode, state, deadlineMs } = status;
    if (failureCode || state === "reaped" || Date.now() >= deadlineMs)
      throw new CliError(
        failureCode ?? "readiness_failed",
        `Lease failed to become ready (${failureCode ?? state})`,
      );
    status = await server.json(`${HTTP_V1_ROUTES.lease(handle)}?waitMs=2000&include=owner`);
  }
  const { ready, owner, leaseId, generation, deadlineMs } = status;
  const { grant, meta } = await server.json<Contracts.ControlAttachReply>(
    HTTP_V1_ROUTES.leaseControl(handle),
    {
      method: "POST",
      token: owner.token,
      headers: { "if-match": formatGenerationEtag(generation) },
      json: { op: "attach", capability: "full" },
    },
  );
  return { ready, lease: { handle, leaseId, generation, deadlineMs, token: grant.token, seen: meta } };
}

export async function openSession(
  url: string,
  flags: Flags,
  name: string,
  saved: SavedSessions,
): Promise<Answer> {
  const extensionIds = flags.list("extension-id");
  const readOnly = flags.on("read-only");
  const workspaceId = flags.text("workspace");
  const ttlMs = flags.whole("ttl-ms", 1_000) ?? DEFAULT_TTL_MS;
  const why = tooLong(ttlMs);
  if (why) throw badRequest(`--ttl-ms: ${why}`);
  const body: Contracts.CreateLease = {
    ttlMs,
    egress: { ...policyFor(allowedBy(flags, url)), readOnly: readOnly || undefined },
    ...looksFrom(flags),
    enablePdfViewer: flags.on("no-pdf-viewer") ? false : undefined,
    workspaceId,
    extensionIds: extensionIds.length ? extensionIds : undefined,
  };
  const { session: before, opening } = saved.read(name);
  if (before && before.deadlineMs > Date.now() && !(await isOver(name, saved, flags))) {
    if (!flags.on("replace"))
      throw new CliError(
        "session_already_open",
        `Session "${name}" already has a live lease (${before.leaseId}). Run "belljar browse close --session ${name}" first, or pass --replace.`,
      );
    await closeSession(saved, name, before, flags);
  }

  const { endpoint, apiKey, isLocal } = await serverFor(flags);
  const server = new RemoteServer({ endpoint, apiKey });
  const hash = sha256Hex(canonicalWireJson({ url, endpoint, body }));
  const isAgain = opening?.hash === hash && opening.deadlineMs > Date.now();
  const asked = isAgain
    ? opening
    : { hash, key: randomUUID(), deadlineMs: Date.now() + Math.min(ttlMs, WIRE_LIMITS.SESSION_IDLE_MS) };
  saved.write(name, { opening: asked });
  let created: Contracts.CreateReply;
  try {
    created = await server.json(`${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
      method: "POST",
      headers: { "idempotency-key": asked.key },
      json: body,
    });
  } catch (error) {
    // No answer of the server itself: there may be a browser now. The next `open` like this one gets it.
    if (!(error instanceof RemoteHttpError) || (error.status >= 500 && error.code === "internal_error"))
      throw new CliError("create_failed", messageOf(error), EXIT_UNKNOWN);
    if (error.status < 500) saved.forget(name);
    throw refusalOf(error);
  }

  const { handle, status } = created;
  try {
    const { ready, lease } = await attach(server, created);
    const session = new OpenSession(name, { ...lease, endpoint, isLocal, readOnly }, saved);
    const { value: nav } = await session.call(
      "goto",
      { url, options: { waitUntil: "load" } },
      { isChange: true },
    );
    assertArrived(url, nav);
    const { leaseId, generation } = lease;
    const { persona, humanize } = ready;
    const { finalUrl, status: httpStatus, navMs } = nav;
    const about = { leaseId, generation, url: finalUrl, status: httpStatus, navMs, readOnly };
    // Where `upload` steps find them.
    const workspaceFiles = workspaceId && (await session.files.uploads());
    return {
      payload: { ...about, persona, humanize, ...(workspaceFiles && { workspaceFiles }) },
      text: `Opened ${finalUrl} (session=${name}, lease=${leaseId}, status=${httpStatus ?? "n/a"})`,
    };
  } catch (error) {
    const lease = { handle, generation: status.generation };
    await endSession(saved, name, lease, server, "engine_crash").catch(() =>
      saved.write(name, { opening: asked }),
    );
    throw error;
  }
}
