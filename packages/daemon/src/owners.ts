// SPDX-License-Identifier: Apache-2.0
// `--owner-dir`: every session runs in a daemon of its own that outlives this one. This one starts them,
// finds them again after a crash, and passes each request on to the process that has the session.
import { spawn } from "node:child_process";
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  type CreateReply,
  decodeCreateLease,
  formatGenerationEtag,
  type HostAdmission,
  HTTP_V1_ROUTES,
  HttpError,
  ignored,
  inTurn,
  isProcessAlive,
  type LeaseSummaryV1,
  type ListLeasesReplyV1,
  type Place,
  type RelayData,
  type RetirementReason,
  relayLease,
  sha256Hex,
  socketRelay,
} from "@belljar/contracts";
import { isSamePlace, type LoginPlace } from "@belljar/runtime";
import type { Server } from "bun";
import type { Actor } from "./auth.ts";
import { refusedProfile } from "./profiles.ts";
import { readBody } from "./routes.ts";

const START_MS = 20_000;
const ANSWER_MS = 2_000;
const SWEEP_MS = 5_000;
const log = ignored("owners");

interface Owner {
  readonly slot: string;
  readonly url: string;
  readonly pid: number;
  readonly logins: LoginPlace;
  readonly place: Place;
  leaseId?: string;
  isOver?: boolean;
}

export interface OwnersOptions {
  /** Private folder with one file per owner that says where it listens. */
  readonly dir: string;
  /** Runs a daemon like this one, without its locator file. */
  readonly command: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly admission: HostAdmission;
  /** The one API key owners take, as this daemon does. So all sessions are one customer's. */
  readonly apiKey: string;
  /** Where this daemon looks for logins. An owner of an earlier one may keep them elsewhere. */
  readonly logins: LoginPlace;
}

/** Another user who could write here could pose as a session. */
function privateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { mode, uid } = lstatSync(dir);
  if (!lstatSync(dir).isDirectory() || uid !== process.getuid?.() || mode & 0o077)
    throw new Error(`--owner-dir ${dir} must be a folder that only its owner can use`);
}

export class Owners {
  readonly relay = socketRelay();
  /** Hears of a process that is gone though nobody ended its session. */
  onLost: (leaseId: string) => void = () => {};
  readonly #owners = new Map<string, Owner>();

  constructor(private readonly options: OwnersOptions) {
    privateDir(options.dir);
    setInterval(() => void this.#sweep(), SWEEP_MS).unref();
  }

  get active(): number {
    return [...this.#owners.values()].filter((owner) => owner.leaseId && !owner.isOver).length;
  }

  capacity = () => this.options.admission.capacity();

  #path = (slot: string, kind: "json" | "log") => join(this.options.dir, `${slot}.${kind}`);
  #headers = () => ({ authorization: `Bearer ${this.options.apiKey}` });

  async #leasesOf({ url }: Pick<Owner, "url">, search = ""): Promise<LeaseSummaryV1[]> {
    const init = { headers: this.#headers(), signal: AbortSignal.timeout(ANSWER_MS) };
    const reply = await fetch(`${url}${HTTP_V1_ROUTES.leases}${search}`, init);
    if (!reply.ok) throw new Error(`owner answered ${reply.status}`);
    return ((await reply.json()) as ListLeasesReplyV1).leases;
  }

  /** Its session has ended. The process goes on its own. */
  #release(owner: Owner): void {
    owner.isOver = true;
    owner.place.release();
    rmSync(this.#path(owner.slot, "json"), { force: true });
  }
  #forget(owner: Owner): void {
    owner.place.release();
    this.#owners.delete(owner.slot);
    rmSync(this.#path(owner.slot, "json"), { force: true });
    // What one that was lost had to say stays for whoever looks into it, until this daemon starts again.
    if (owner.isOver) rmSync(this.#path(owner.slot, "log"), { force: true });
  }

  /** When it did not answer: one that is only busy stays. */
  #check(owner: Owner): void {
    if (this.#owners.get(owner.slot) !== owner || isProcessAlive(owner.pid)) return;
    this.#forget(owner);
    if (owner.leaseId && !owner.isOver) this.onLost(owner.leaseId);
  }

  /** The owner that wrote this slot's file. */
  async #adopt(slot: string, given?: Place): Promise<Owner> {
    const { url, pid, logins } = JSON.parse(readFileSync(this.#path(slot, "json"), "utf8"));
    const leaseId = (await this.#leasesOf({ url }))[0]?.leaseId;
    const place = given ?? this.options.admission.adopt();
    const owner: Owner = { slot, url, pid, logins, place, leaseId };
    place.pid = () => pid;
    place.evict = () => this.#end(owner, "engine_crash");
    this.#owners.set(slot, owner);
    return owner;
  }
  #isStarted(slot: string): boolean {
    try {
      return isProcessAlive(JSON.parse(readFileSync(this.#path(slot, "json"), "utf8")).pid);
    } catch (error) {
      log(error);
      return false;
    }
  }
  /** Asks until it answers, while `isStarting` says that it may. */
  async #reach(slot: string, isStarting: () => boolean, place?: Place): Promise<Owner | undefined> {
    for (const end = Date.now() + START_MS; Date.now() < end && isStarting(); await delay(20)) {
      const owner = await this.#adopt(slot, place).catch(log);
      if (owner) return owner;
    }
    return undefined;
  }

  /** Finds the sessions an earlier daemon left running here. */
  async adopt(): Promise<void> {
    const slots = readdirSync(this.options.dir).flatMap(
      (name) => /^([0-9a-f]{16})\.log$/.exec(name)?.[1] ?? [],
    );
    await Promise.all(
      slots.map(async (slot) => {
        if (await this.#reach(slot, () => this.#isStarted(slot))) return;
        for (const kind of ["json", "log"] as const) rmSync(this.#path(slot, kind), { force: true });
      }),
    );
  }

  async #start(slot: string, place: Place): Promise<Owner> {
    await place.turn;
    const { command, env } = this.options;
    const [file = "", ...args] = [...command, "--locator-file", this.#path(slot, "json")];
    rmSync(this.#path(slot, "json"), { force: true });
    const log = openSync(this.#path(slot, "log"), "a", 0o600);
    const child = spawn(file, args, { detached: true, stdio: ["ignore", log, log], env });
    closeSync(log);
    child.unref();
    let owner: Owner | undefined;
    let isStarting = true;
    for (const event of ["error", "exit"])
      child.once(event, () => {
        isStarting = false;
        if (owner) this.#check(owner);
      });
    owner = await this.#reach(slot, () => isStarting, place);
    if (owner) return owner;
    child.kill("SIGKILL");
    // It may have been up, while this process was not there to see it.
    rmSync(this.#path(slot, "json"), { force: true });
    throw new HttpError(503, "service_unavailable", "owner_start_failed", 1_000, { retryable: true });
  }

  /** Creates in a process of its own. Undefined when `isKnown`: the journal has the answer to this key. */
  create(req: Request, url: URL, actor: Actor, key: string, isKnown: () => Promise<boolean>) {
    const slot = sha256Hex(JSON.stringify([actor.principalId, key])).slice(0, 16);
    return inTurn(`owner ${this.options.dir} ${slot}`, async () => {
      const body = JSON.stringify(await readBody(req, decodeCreateLease));
      let owner = this.#owners.get(slot);
      if (!owner && (await isKnown())) return undefined;
      if (!owner) {
        const place = this.options.admission.enter("active");
        if ("reason" in place) throw new HttpError(429, "capacity_refused", place.reason, place.retryAfterMs);
        owner = await this.#start(slot, place).catch((error) => {
          place.release();
          throw error;
        });
      }
      const asked = { ...this.#headers(), "idempotency-key": key, "content-type": "application/json" };
      const path = `${HTTP_V1_ROUTES.leases}${url.search}`;
      const reply = await fetch(`${owner.url}${path}`, { method: "POST", headers: asked, body }).catch(log);
      owner.place.started();
      if (!reply) {
        this.#check(owner);
        throw new HttpError(503, "service_unavailable", "owner_unreachable", 1_000, { retryable: true });
      }
      if (!reply.ok) return new Response(reply.body, { status: reply.status, headers: reply.headers });
      const { endsWithServer: _, ...created } = (await reply.json()) as CreateReply;
      owner.leaseId = created.handle;
      const headers = new Headers(reply.headers);
      headers.delete("content-length");
      return Response.json(created, { status: reply.status, headers });
    });
  }

  /** A session can end by its own clock, and an owner that an earlier daemon started goes without a word. */
  async #sweep(): Promise<void> {
    const looks = [...this.#owners.values()].map(async (owner) => {
      // To ask one without a session would keep its process from going.
      const isHeld = owner.leaseId && !owner.isOver;
      const left = isHeld && (await this.#leasesOf(owner).catch(log));
      if (left && !left.length) this.#release(owner);
      else if (!left) this.#check(owner);
    });
    await Promise.all(looks);
  }

  /** Every running session, whichever process it is in. */
  async list(search: string): Promise<LeaseSummaryV1[]> {
    const lists = [...this.#owners.values()].map((owner) =>
      this.#leasesOf(owner, search).catch(() => {
        this.#check(owner);
        return [];
      }),
    );
    return (await Promise.all(lists)).flat();
  }

  /**
   * Passes a request for a session on. False when no process has it any more: then what is known of it is
   * in the journal and the artifact store.
   */
  async serve(
    req: Request,
    url: URL,
    leaseId: string,
    origin: string,
    server: Server<RelayData>,
  ): Promise<Response | undefined | false> {
    const owner = [...this.#owners.values()].find((candidate) => candidate.leaseId === leaseId);
    if (!owner) return false;
    if (url.pathname.endsWith("/profile/save") && !isSamePlace(owner.logins, this.options.logins))
      throw refusedProfile({
        reason: "other_server",
        message: "This session was opened by a server that kept its logins elsewhere. Open a new session",
      });
    try {
      const to = { inside: owner.url, leaseId, outside: origin, handle: leaseId };
      const answer = await relayLease(req, url, server, to);
      if (req.method === "DELETE" && answer?.ok && url.pathname === HTTP_V1_ROUTES.lease(leaseId))
        this.#release(owner);
      return answer;
    } catch (error) {
      if (req.signal.aborted || error instanceof HttpError) throw error;
      this.#check(owner);
      if (req.body || this.#owners.has(owner.slot))
        throw new HttpError(503, "owner_unreachable", "owner_unreachable", 1_000, { retryable: false });
      return false;
    }
  }

  async #end(owner: Owner, reason: RetirementReason): Promise<void> {
    for (const { leaseId, generation } of await this.#leasesOf(owner))
      await fetch(`${owner.url}${HTTP_V1_ROUTES.lease(leaseId)}?reason=${reason}`, {
        method: "DELETE",
        headers: { ...this.#headers(), "if-match": formatGenerationEtag(generation) },
      });
    this.#release(owner);
  }

  /** Ends every session. The processes go on their own once they have none. */
  async end(): Promise<void> {
    await Promise.all(
      [...this.#owners.values()].map(async (owner) => {
        try {
          await this.#end(owner, "pool_shutdown");
        } catch (error) {
          log(error);
          if (isProcessAlive(owner.pid)) process.kill(owner.pid, "SIGTERM");
        }
        this.#forget(owner);
      }),
    );
  }
}
