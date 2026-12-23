// SPDX-License-Identifier: Apache-2.0
// The live view: a page, the pictures on it and what a person does there. A daemon serves it beside its other
// routes; a local session serves it on this machine.
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  ActionRefusalError,
  badRequest,
  constantTimeEqualUtf8,
  decodeLiveViewInput,
  HttpError,
  ignored,
  inTurn,
  isPlainObject,
  jsonReply,
  type LiveViewMode,
  liveInputTurn,
  PageNotRespondingError,
  readJson,
  replyToError,
  settlesWithin,
} from "@belljar/contracts";
import { type ScreencastFrame, TooManyWatchersError } from "@belljar/engine/internal";
import { renderLiveViewPage } from "./live-view-page.ts";
import type { RuntimeSession } from "./session.ts";

const log = ignored("live view");

const HEARTBEAT_MS = 5_000;
const MAX_INPUT_BYTES = 16 * 1024;
const encoder = new TextEncoder();

/** Whoever a live link was given to. */
export interface LiveViewer {
  readonly id: string;
  readonly isInteractive: boolean;
  readonly expiresAtMs: number;
  /** The most pictures a second they get. */
  readonly fps?: number;
}

export interface LiveCall {
  readonly req: Request;
  readonly requestId: string;
  /** Checks the viewer's link, now and again after every wait; throws once it is no good. */
  readonly open: () => { readonly viewer: LiveViewer; readonly runtime: RuntimeSession };
}

export function livePage(returnLabel?: string): Response {
  const nonce = randomBytes(16).toString("base64");
  const policy = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'`;
  return new Response(renderLiveViewPage(nonce, returnLabel), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": policy,
    },
  });
}

const events = new WeakMap<ScreencastFrame, Uint8Array>();
/** A picture as every viewer gets it, encoded once. */
function eventOf(frame: ScreencastFrame): Uint8Array {
  const event = events.get(frame) ?? encoder.encode(`event: frame\ndata: ${JSON.stringify(frame)}\n\n`);
  events.set(frame, event);
  return event;
}

/** Pictures as they come. A viewer who cannot keep up skips to the newest one. */
export async function liveStream({ open }: LiveCall): Promise<Response> {
  const { viewer, runtime } = open();
  const { writers, screencast } = runtime;
  let latest: ScreencastFrame | undefined;
  let news = Promise.withResolvers<void>();
  let isOver = false;
  let isCancelled = false;
  let sentAtMs = 0;
  let stopWatching = () => {};
  const end = () => {
    if (isOver) return;
    isOver = true;
    done();
    news.resolve();
    stopWatching();
    leave();
    // Losing the last view leaves whatever this person did for review.
    writers.release(viewer.id);
  };
  const done = runtime.control.use();
  const leave = writers.addChannel(viewer.id, end);
  try {
    stopWatching = await screencast.watch({
      isViewer: true,
      onFrame(frame) {
        latest = frame;
        news.resolve();
      },
      onEnd: end,
    });
  } catch (error) {
    end();
    if (error instanceof TooManyWatchersError)
      throw new HttpError(429, "capacity_refused", "too_many_live_viewers", 1_000);
    throw error;
  }
  if (isOver) stopWatching();
  const next = async (): Promise<Uint8Array | undefined> => {
    if (!isOver && !(await settlesWithin(news.promise, HEARTBEAT_MS))) {
      open();
      return encoder.encode(": ping\n\n");
    }
    const waitMs = viewer.fps ? sentAtMs + 1000 / viewer.fps - Date.now() : 0;
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    if (isOver || !latest) return undefined;
    const event = eventOf(latest);
    news = Promise.withResolvers();
    latest = undefined;
    sentAtMs = Date.now();
    return event;
  };
  const stream = new ReadableStream<Uint8Array>(
    {
      start: (controller) => controller.enqueue(encoder.encode(": connected\n\n")),
      async pull(controller) {
        const event = await next().catch(log);
        if (isCancelled) return;
        if (event) return controller.enqueue(event);
        end();
        controller.close();
      },
      cancel() {
        isCancelled = true;
        end();
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      "live-view-mode": viewer.isInteractive ? "interactive" : "watch",
    },
  });
}

export async function liveFrame({ open, requestId }: LiveCall): Promise<Response> {
  const { data } = await open().runtime.screencast.frame();
  open();
  return new Response(Buffer.from(data, "base64"), {
    headers: { "content-type": "image/jpeg", "cache-control": "no-store", "x-request-id": requestId },
  });
}

/** How long Return waits for the page to take what the person did before it. */
const LAST_INPUT_MS = 10_000;
/** Sessions whose page has not answered to what a person did last. It may still take it, as one that was frozen does. */
const unanswered = new WeakSet<RuntimeSession>();
const MOST_KEPT = 64;
const kept = new WeakMap<RuntimeSession, Map<string, Promise<object>>>();
/** A browser whose connection breaks before the answer sends the request again by itself. It gets the first one's answer. */
function answerOnce(
  runtime: RuntimeSession,
  key: string | undefined,
  work: () => Promise<object>,
): Promise<object> {
  if (!key) return work();
  const answers = kept.get(runtime) ?? new Map<string, Promise<object>>();
  kept.set(runtime, answers);
  const answer = answers.get(key) ?? work();
  answers.set(key, answer);
  for (const oldest of answers.keys()) if (answers.size > MOST_KEPT) answers.delete(oldest);
  return answer;
}

/** What a person does, or their giving control back. */
export async function liveInput({ req, requestId, open }: LiveCall, isReturn: boolean): Promise<Response> {
  if (!open().viewer.isInteractive)
    throw new HttpError(403, "forbidden", "live_view_watch_only", undefined, { retryable: false });
  const body = await readJson(req, MAX_INPUT_BYTES);
  const { viewer, runtime } = open();
  const input = isReturn ? undefined : decodeLiveViewInput(body);
  if (input && !input.ok) throw badRequest(input.reason);
  const work = async () => {
    if (input)
      return runtime
        .dispatchHumanInput(input.value, { id: viewer.id, turn: liveInputTurn(body) })
        .catch((error) => {
          if (error instanceof PageNotRespondingError || !(error instanceof ActionRefusalError))
            unanswered.add(runtime);
          throw error;
        });
    const last = inTurn(runtime.control, async () => {
      if (!unanswered.has(runtime)) return;
      // Input goes before a timer, so once this is back the page has taken what was sent.
      await runtime.control.evaluateIsolated("new Promise((done) => setTimeout(done))");
      unanswered.delete(runtime);
    });
    if (!(await settlesWithin(last, LAST_INPUT_MS)) || unanswered.has(runtime))
      throw new HttpError(409, "bad_request", "last_input_in_flight");
    return { interval: runtime.writers.returnControl(viewer.id), turn: runtime.writers.turn };
  };
  try {
    const key = isPlainObject(body) && body.once ? `${viewer.id} ${body.once}` : undefined;
    return jsonReply(200, { ok: true, ...(await answerOnce(runtime, key, work)) }, requestId);
  } catch (error) {
    if (!(error instanceof ActionRefusalError)) throw error;
    const status = error.reason === "unknown_key" ? 400 : 409;
    throw new HttpError(status, "bad_request", `action_refused:${error.reason}`);
  }
}

interface LocalView extends LiveViewer {
  readonly token: string;
  /** The person gave control back. */
  readonly onReturn?: () => void;
}

/** A local session's live views, served on this machine from the first one until the session ends. */
export class LiveServer {
  readonly #views = new Set<LocalView>();
  readonly #server = http.createServer((req, res) => this.#serve(req, res));
  readonly #path: string;
  #listening?: Promise<string>;

  constructor(
    private readonly runtime: RuntimeSession,
    private readonly returnLabel: string,
  ) {
    this.#path = `/live-view/${runtime.control.leaseId}`;
  }

  async #listen(): Promise<string> {
    this.#server.listen(0, "127.0.0.1");
    await once(this.#server, "listening");
    return `http://127.0.0.1:${(this.#server.address() as net.AddressInfo).port}${this.#path}`;
  }

  /** `url` is the page. The token goes after it as `#token=`, which browsers do not send. */
  async open({
    mode,
    ...options
  }: Omit<LocalView, "id" | "token" | "isInteractive"> & { readonly mode: LiveViewMode }): Promise<{
    readonly url: string;
    readonly token: string;
    close(): void;
  }> {
    this.#listening ??= this.#listen();
    const url = await this.#listening;
    const token = `pblv_${randomBytes(32).toString("base64url")}`;
    const view: LocalView = { ...options, id: randomUUID(), token, isInteractive: mode === "interactive" };
    this.#views.add(view);
    // The person was asked, and may still come.
    const done = view.isInteractive ? this.runtime.control.use() : undefined;
    const close = () => {
      clearTimeout(expiry);
      done?.();
      if (this.#views.delete(view)) this.runtime.writers.revoke(view.id);
    };
    const expiry = setTimeout(close, Math.max(1, view.expiresAtMs - Date.now())).unref();
    return { url, token, close };
  }

  async #answer(req: Request, requestId: string): Promise<Response> {
    const { pathname } = new URL(req.url);
    const route = `${req.method} ${pathname.replace(this.#path, "")}`;
    if (route === "GET ") return livePage(this.returnLabel);
    const open = () => {
      const sent = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
      const viewer = [...this.#views].find(({ token }) => constantTimeEqualUtf8(sent, token));
      if (viewer) return { viewer, runtime: this.runtime };
      throw new HttpError(401, "unauthorized", "invalid_live_view_token");
    };
    const call = { req, requestId, open };
    switch (route) {
      case "GET /stream":
        return liveStream(call);
      case "GET /frame":
        return liveFrame(call);
      case "POST /input":
        return liveInput(call, false);
      case "POST /return": {
        const { viewer } = open();
        const returned = await liveInput(call, true);
        viewer.onReturn?.();
        return returned;
      }
    }
    throw new HttpError(404, "not_found", "route_not_found");
  }

  async #serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const { method = "GET", url = "/", headers } = req;
    const requestId = randomUUID();
    const body = method === "POST" ? Readable.toWeb(req) : undefined;
    const asked = new Request(new URL(url, "http://127.0.0.1"), {
      method,
      headers,
      body,
      duplex: "half",
    } as object);
    const reply = await this.#answer(asked, requestId).catch((error) =>
      replyToError(error, asked, requestId),
    );
    res.writeHead(reply.status, Object.fromEntries(reply.headers));
    if (!reply.body) return void res.end();
    // The viewer closing the page is not an error.
    await pipeline(Readable.fromWeb(reply.body as never), res).catch(log);
  }

  close(): void {
    for (const { id } of this.#views) this.runtime.writers.revoke(id);
    this.#views.clear();
    this.#server.close();
    // By then a viewer who reads has seen the stream end.
    setTimeout(() => this.#server.closeAllConnections(), 500).unref();
  }
}
