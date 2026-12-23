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
import { RemoteHttpError } from "@belljar/sdk";
import { loadSecretManifest, RemoteServer } from "@belljar/sdk/internal";
import { isOfUse, pageUrl, parseAllow, policyFor } from "./allow.ts";
import {
  assertArrived,
  closeSession,
  endSession,
  isOver,
  OpenSession,
  refusalOf,
  stillLoading,
} from "./browse-session.ts";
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
import { profileFrom } from "./profile-option.ts";
import type { SavedSessions } from "./saved-sessions.ts";

const DEFAULT_TTL_MS = 5 * 60_000;

export const OPEN_OPTIONS = {
  allow: repeated(
    "<origin>",
    "Site it may reach (repeatable; default: the one of <url>; '*' = all public sites)",
  ),
  replace: flag("End the session of this name first, if there is one"),
  "secrets-file": option("<path>", "Secrets that fill --secret may use, by name"),
  profile: option("<name>", "Start with the login saved under this name, such as acct; empty the first time"),
  "read-only": flag("Only GET, HEAD and OPTIONS leave the browser"),
  "ttl-ms": option("<ms>", `Lifetime (default: ${DEFAULT_TTL_MS}; at most a day, or 30 minutes without use)`),
  "no-pdf-viewer": flag("Download PDFs instead of showing them"),
  workspace: option("<id>", "Have a workspace's files where upload steps can read them"),
  "extension-id": repeated("<id>", "Load an uploaded extension (repeatable, at most 8)"),
  ...STEALTH_OPTIONS,
};

/** Without `--allow`, the site itself. */
function allowedBy(flags: Flags, url: string): string[] {
  const given = flags.list("allow");
  try {
    return parseAllow(given.length ? given : [pageUrl(url)], { isLoopbackAllowed: true });
  } catch (error) {
    throw badRequest(messageOf(error));
  }
}

/** Those of `--secrets-file` that are for a site the session may reach. */
async function secretsFor(flags: Flags, allow: readonly string[]) {
  const path = flags.text("secrets-file");
  if (!path) return [];
  const all = await loadSecretManifest(path);
  const usable = all.filter((secret) => isOfUse(allow, secret));
  if (usable.length) return usable;
  const sites = all.map(({ name, allowedOrigins }) => `${name} is for ${allowedOrigins.join(", ")}`);
  throw badRequest(`No secret in ${path} is for ${allow.join(", ")}: ${sites.join("; ") || "it has none"}`);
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
  const { ready, owner, leaseId, generation, deadlineMs, profile } = status;
  const { grant, meta, secretsSupported } = await server.json<Contracts.ControlAttachReply>(
    HTTP_V1_ROUTES.leaseControl(handle),
    {
      method: "POST",
      token: owner.token,
      headers: { "if-match": formatGenerationEtag(generation) },
      json: { op: "attach", capability: "full" },
    },
  );
  const lease = { handle, leaseId, generation, deadlineMs, token: grant.token, seen: meta };
  return { ready, profile, lease: { ...lease, hasSecrets: secretsSupported, profile: profile?.name } };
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
  const profileId = profileFrom(flags);
  const allow = allowedBy(flags, url);
  const ttlMs = flags.whole("ttl-ms", 1_000) ?? DEFAULT_TTL_MS;
  const why = tooLong(ttlMs);
  if (why) throw badRequest(`--ttl-ms: ${why}`);
  const secrets = await secretsFor(flags, allow);
  const body: Contracts.CreateLease = {
    ttlMs,
    egress: { ...policyFor(allow), readOnly: readOnly || undefined },
    ...looksFrom(flags),
    enablePdfViewer: flags.on("no-pdf-viewer") ? false : undefined,
    profileId,
    workspaceId,
    extensionIds: extensionIds.length ? extensionIds : undefined,
  };
  const { session: before, opening } = saved.read(name);
  if (before && before.deadlineMs > Date.now() && !(await isOver(before, flags))) {
    if (!flags.on("replace"))
      throw new CliError(
        "session_already_open",
        `Session "${name}" is open already. Use it, end it with --replace, or open another with --session <name>`,
      );
    // One that nobody can reach is left to its deadline.
    await closeSession(saved, name, before, flags).catch((error: unknown) => {
      if ((error as CliError).code !== "endpoint_unavailable") throw error;
      saved.forget(name);
    });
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
    const { ready, lease, profile } = await attach(server, created);
    const session = new OpenSession(name, { ...lease, endpoint, isLocal, readOnly }, saved);
    // Before the page is there, so that nothing of it is shown that has one in it.
    for (const secret of secrets) await session.post("/secrets", secret);
    const { value: nav } = await session.call(
      "goto",
      { url, options: { waitUntil: "load" } },
      { isChange: true },
    );
    assertArrived(url, nav);
    const { leaseId, generation } = lease;
    const { persona, humanize } = ready;
    const names = secrets.length ? secrets.map(({ name }) => name) : undefined;
    const { finalUrl, status: httpStatus, navMs, isLoading } = nav;
    const login = profile && { ...profile, isNew: profile.version === 0 };
    const about = {
      leaseId,
      generation,
      url: finalUrl,
      status: httpStatus,
      navMs,
      isLoading,
      readOnly,
      profile: login,
    };
    // Where `upload` steps find them.
    const workspaceFiles = workspaceId && (await session.files.uploads());
    return {
      payload: { ...about, persona, humanize, secrets: names, ...(workspaceFiles && { workspaceFiles }) },
      text: `Opened ${finalUrl} (session=${name}, status=${httpStatus ?? "n/a"}${names ? `, secrets=${names.join(",")}` : ""})${stillLoading(nav)}${login?.isNew ? `\nNothing is saved as "${login.name}" yet. Sign in, then: belljar browse save-profile` : ""}`,
    };
  } catch (error) {
    const lease = { handle, generation: status.generation };
    await endSession(saved, name, lease, server, "engine_crash").catch(() =>
      saved.write(name, { opening: asked }),
    );
    throw error;
  }
}
