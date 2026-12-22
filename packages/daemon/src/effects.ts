// SPDX-License-Identifier: Apache-2.0
// Durable actions. A keyed action on a named run is written down before its first input reaches the page and
// confirmed only by what the destination shows. One that may have been sent but was never confirmed blocks
// its run until someone who checked says whether it happened.
import { homedir } from "node:os";
import { join } from "node:path";
import { debuglog } from "node:util";
import {
  type ActionStep,
  type ActOptions,
  type ActReceipt,
  bool,
  canonicalWireJson,
  type Db,
  decode,
  exclusively,
  HttpError,
  jsonReply,
  object,
  openDb,
  readJson,
  sha256Hex,
  text,
} from "@belljar/contracts";
import type { RuntimeSession } from "@belljar/runtime";
import { type DaemonCredentials, requireActor } from "./auth.ts";

export const EFFECT_RUN_HEADER = "x-belljar-effect-run";
const EFFECT_TABLES = [
  `CREATE TABLE IF NOT EXISTS belljar_effects (principal_id TEXT NOT NULL, run TEXT NOT NULL, step_key TEXT NOT NULL,
    seq INTEGER NOT NULL, arg TEXT NOT NULL, state TEXT NOT NULL, detail TEXT NOT NULL, owner INTEGER NOT NULL,
    busy_until_ms DOUBLE PRECISION NOT NULL, PRIMARY KEY (principal_id, run, step_key))`,
];
const DURABLE_OPS: ReadonlySet<ActionStep["op"]> = new Set([
  "click",
  "fill",
  "type",
  "press",
  "select",
  "upload",
]);
/** No action runs longer than this, so a step this old is not still running, whatever holds its process id. */
const MAX_ACT_MS = 10 * 60_000;

type StepState = "pending" | "confirmed" | "aborted" | "settled";
interface Row {
  step_key: string;
  seq: number;
  arg: string;
  state: StepState;
  detail: string;
  owner: number;
  busy_until_ms: number;
}
interface Detail {
  readonly receipt?: ActReceipt;
  readonly reason?: string;
  readonly applied?: boolean;
  readonly proof?: string;
}
interface StepAddress {
  readonly principalId: string;
  readonly run: string;
  readonly key: string;
}

const conflict = (reason: string) => new HttpError(409, "idempotency_conflict", reason);
/** It may have happened: repeating it is only safe once someone has looked. */
const held = (reason: string) => new HttpError(409, "action_unknown_after_dispatch", reason);
const refused = (reason: string) => new HttpError(400, "invalid_argument", reason);

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== "ESRCH";
  }
}
const isRunning = ({ state, owner, busy_until_ms }: Row) =>
  state === "pending" && busy_until_ms > Date.now() && isAlive(owner);

const toStep = ({ step_key: key, arg, state, seq, detail }: Row) => ({
  key,
  arg,
  state,
  seq,
  ...(JSON.parse(detail) as Detail),
});

let opened: Promise<Db> | undefined;
/** One store per user of this machine, shared by its daemons: a run outlives the daemon that started it. */
function effectsDb(): Promise<Db> {
  const home = process.env.BELLJAR_HOME?.trim() || join(homedir(), ".belljar");
  const dir = process.env.BELLJAR_EFFECTS_DIR?.trim() || join(home, "effects");
  opened ??= (async () => {
    const db = await openDb(join(dir, "effects.sqlite"), EFFECT_TABLES);
    // A record must be on the disk itself before the action it announces is sent.
    await db.unsafe("PRAGMA synchronous = FULL");
    await db.unsafe("PRAGMA fullfsync = ON");
    return db;
  })();
  opened.catch(() => {
    opened = undefined;
  });
  return opened;
}
const unavailable = (error: unknown) =>
  error instanceof HttpError
    ? error
    : new HttpError(503, "service_unavailable", "effect_prepare_failed", undefined, { retryable: true });

const stepsOf = (db: Db, principalId: string, run: string): Promise<Row[]> =>
  db`SELECT * FROM belljar_effects WHERE principal_id = ${principalId} AND run = ${run} ORDER BY seq`;

/** False when the step was no longer pending. On the disk once it returns. */
const close = async ({ principalId, run, key }: StepAddress, state: StepState, detail: Detail) =>
  exclusively(await effectsDb(), async (tx) => {
    const { count } = await tx`UPDATE belljar_effects SET state = ${state}, detail = ${JSON.stringify(detail)}
      WHERE principal_id = ${principalId} AND run = ${run} AND step_key = ${key} AND state = 'pending'`;
    return count === 1;
  });

/** The action is over but nobody knows what came of it: from now on its step can be settled. */
async function leaveOpen({ principalId, run, key }: StepAddress, reason: string): Promise<HttpError> {
  try {
    const db = await effectsDb();
    await db`UPDATE belljar_effects SET busy_until_ms = 0
      WHERE principal_id = ${principalId} AND run = ${run} AND step_key = ${key}`;
  } catch (error) {
    debuglog("belljar")(`effects: ${key} stays marked as running: ${error}`);
  }
  return held(reason);
}

/** What the run's records say about a key: its receipt, or that it has not been sent. Anything else throws. */
function decide(rows: readonly Row[], key: string, arg: string): ActReceipt | undefined {
  const known = rows.find((row) => row.step_key === key);
  if (known && known.arg !== arg) throw conflict("effect_key_reused_with_changed_inputs");
  const { receipt, applied } = known ? toStep(known) : {};
  if (known?.state === "confirmed" && receipt)
    return { ...receipt, idempotencyKey: key, idempotentReplay: true };
  if (known?.state === "pending") throw held("effect_pending:needs_settlement");
  if (known?.state === "settled") throw conflict(`effect_settled:${applied ? "applied" : "not_applied"}`);
  const blocking = rows.find((row) => row.state === "pending");
  if (blocking) throw new HttpError(409, "operation_busy", `effect_stream_blocked:${blocking.step_key}`);
  return undefined;
}

/** Writes the step down as sent-or-about-to-be, if the run allows it. */
async function prepare({ principalId, run, key }: StepAddress, arg: string): Promise<void> {
  await exclusively(await effectsDb(), async (tx) => {
    const rows = await stepsOf(tx, principalId, run);
    if (decide(rows, key, arg)) throw conflict("effect_raced");
    const row = {
      principal_id: principalId,
      run,
      step_key: key,
      seq: (rows.at(-1)?.seq ?? 0) + 1,
      arg,
      state: "pending",
      detail: "{}",
      owner: process.pid,
      busy_until_ms: Date.now() + MAX_ACT_MS,
    };
    // An action that was aborted before it was sent may be tried again under its key.
    await tx`DELETE FROM belljar_effects WHERE principal_id = ${principalId} AND run = ${run} AND step_key = ${key}`;
    await tx`INSERT INTO belljar_effects ${tx(row)}`;
  });
}

const running = new Map<string, { arg: string; receipt: Promise<ActReceipt> }>();

/** Runs an action at most once for its key, however often it is delivered and whatever crashes in between. */
export function actOnce(
  at: StepAddress,
  step: ActionStep,
  options: ActOptions = {},
  runtime: RuntimeSession,
  recheck: () => void,
): Promise<ActReceipt> {
  checkNames(at.run, at.key);
  if (!DURABLE_OPS.has(step.op)) throw refused(`durable_op_unsupported:${step.op}`);
  const expect = options.expect ?? ("expect" in step ? step.expect : undefined);
  // An answer from the server proves little: the page the person would see has to show it.
  if (expect?.textContains === undefined && expect?.urlContains === undefined)
    throw refused("durable_requires_destination_expect");
  const { snapshotId: _snapshot, ...stable } = step as ActionStep & { snapshotId?: number };
  const arg = sha256Hex(canonicalWireJson({ step: stable, expect: options.expect ?? null }));
  const id = JSON.stringify(at);
  const same = running.get(id);
  if (same && same.arg !== arg) throw conflict("effect_key_reused_with_changed_inputs");
  if (same) return same.receipt;
  const receipt = act(at, step, options, arg, runtime, recheck).finally(() => running.delete(id));
  running.set(id, { arg, receipt });
  return receipt;
}

async function act(
  at: StepAddress,
  step: ActionStep,
  { idempotencyKey: _key, ...options }: ActOptions,
  arg: string,
  runtime: RuntimeSession,
  recheck: () => void,
): Promise<ActReceipt> {
  const known = await effectsDb()
    .then(async (db) => decide(await stepsOf(db, at.principalId, at.run), at.key, arg))
    .catch((error: unknown) => {
      throw unavailable(error);
    });
  if (known) {
    recheck();
    return known;
  }
  let state: "not_reached" | "refused" | "prepared" | "aborted" = "not_reached";
  let refusal: unknown;
  const beforeEffect = async (check: {
    checkInterference: () => void;
    recheckTarget?: () => Promise<void>;
  }) => {
    if (state !== "not_reached") return;
    try {
      await prepare(at, arg);
    } catch (error) {
      state = "refused";
      refusal = unavailable(error);
      throw refusal;
    }
    state = "prepared";
    try {
      recheck();
      check.checkInterference();
      await check.recheckTarget?.();
    } catch (error) {
      if (await close(at, "aborted", { reason: String(error).slice(0, 300) })) state = "aborted";
      throw error;
    }
  };
  let receipt: ActReceipt;
  try {
    receipt = await runtime.act(step, { ...options, throwOnRefusal: false }, { beforeEffect });
  } catch (error) {
    // Once written down, any failure may have come after the input.
    if ((state as string) === "prepared")
      throw await leaveOpen(at, `effect_pending:${(error as Error).name}`);
    throw error;
  }
  const reached = state as "not_reached" | "refused" | "prepared" | "aborted";
  if (reached === "refused") throw refusal;
  if (reached === "aborted") recheck();
  if (reached !== "prepared") return receipt;
  if (!receipt.ok || receipt.effect !== "confirmed")
    throw await leaveOpen(
      at,
      `effect_unconfirmed:${receipt.effect}:${receipt.evidence.reason ?? receipt.outcome}`,
    );
  const { snapshot: _page, dialogs: _dialogs, hooks: _hooks, value: _value, ...kept } = receipt;
  const isConfirmed = await close(at, "confirmed", { receipt: kept as ActReceipt }).catch(() => false);
  if (!isConfirmed) throw await leaveOpen(at, "effect_pending:confirm_not_durable");
  return { ...receipt, idempotencyKey: at.key, idempotentReplay: false };
}

function checkNames(run: string, key?: string): void {
  const isBad = (name: string, max: number) => !name || name.length > max || /\p{Cc}/u.test(name);
  if (isBad(run, 96)) throw refused("bad_effect_run");
  if (key !== undefined && isBad(key, 256)) throw refused("bad_effect_key");
}

const settlement = object<{ applied: boolean; proof: string }>(
  { applied: bool, proof: text(8_000) },
  { required: "all", unknown: "drop" },
);

/** `GET /v1/effects/:run[/:key]` and `POST /v1/effects/:run/:key/settle`. */
export async function serveEffects(
  req: Request,
  credentials: DaemonCredentials,
  requestId: string,
): Promise<Response> {
  const { principalId } = requireActor(req, credentials);
  const parts = new URL(req.url).pathname.split("/").slice(3);
  if (parts.length > 3 || parts.some((part) => !URL.canParse(`x:/${part}`))) throw refused("bad_effect_path");
  const [run = "", key, verb] = parts.map(decodeURIComponent);
  checkNames(run, key);
  const db = await effectsDb();
  const rows = await stepsOf(db, principalId, run);
  if (req.method === "GET" && verb === undefined) {
    const steps = rows.filter((row) => key === undefined || row.step_key === key).map(toStep);
    return jsonReply(
      200,
      { run, tip: rows.at(-1)?.seq ?? 0, inFlight: rows.some(isRunning), steps },
      requestId,
    );
  }
  if (req.method !== "POST" || key === undefined || verb !== "settle")
    throw new HttpError(404, "not_found", "effect_route_not_found");
  const body = decode(settlement, await readJson(req, 16_384));
  if (!body.ok) throw refused("settle_requires_applied_and_proof");
  const step = rows.find((row) => row.step_key === key);
  if (step?.state !== "pending") throw conflict(`invalid_transition: ${key} is ${step?.state ?? "absent"}`);
  // Settling an action that is still running would let the next one be sent beside it.
  if (isRunning(step)) throw conflict(`invalid_transition: ${key} is still in flight`);
  const { applied, proof } = body.value;
  const isSettled = await close({ principalId, run, key }, "settled", {
    applied,
    proof: proof.slice(0, 2_000),
  });
  if (!isSettled) throw conflict(`invalid_transition: ${key} is no longer pending`);
  return jsonReply(200, { ...toStep(step), state: "settled", applied, proof }, requestId);
}
