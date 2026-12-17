// Shared browser runtime used by both contract alternatives. One Chrome per node process,
// one browser context + page per session, state (refs, controller, journal) kept next to the browser.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHROME = process.env.P06_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export class OpError extends Error {
  constructor(readonly code: string, message = code) {
    super(message);
  }
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

class Chrome {
  private proc: ChildProcess;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buf = Buffer.alloc(0);
  private dir = mkdtempSync(join(tmpdir(), "p06-chrome-"));
  rawListeners = new Set<(msg: any) => void>();

  constructor() {
    this.proc = spawn(
      CHROME,
      [
        "--headless=new",
        "--remote-debugging-pipe",
        `--user-data-dir=${join(this.dir, "profile")}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--use-mock-keychain",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], env: { ...process.env, HOME: this.dir }, detached: true },
    );
    (this.proc.stdio[4] as NodeJS.ReadableStream).on("data", (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      for (let i = this.buf.indexOf(0); i !== -1; i = this.buf.indexOf(0)) {
        const msg = JSON.parse(this.buf.subarray(0, i).toString("utf8"));
        this.buf = this.buf.subarray(i + 1);
        const p = msg.id !== undefined ? this.pending.get(msg.id) : undefined;
        if (p) {
          this.pending.delete(msg.id);
          msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
        } else for (const l of this.rawListeners) l(msg);
      }
    });
  }

  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      (this.proc.stdio[3] as NodeJS.WritableStream).write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }

  // Raw passthrough for an authenticated CDP upgrade: remap ids into a disjoint range.
  sendRaw(msg: { id: number; method: string; params?: object }, reply: (m: object) => void): void {
    this.send(msg.method, msg.params ?? {}).then(
      (result) => reply({ id: msg.id, result }),
      (e: Error) => reply({ id: msg.id, error: { message: e.message } }),
    );
  }

  close(): void {
    try {
      process.kill(-(this.proc.pid ?? 0), "SIGKILL");
    } catch {}
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export type Event = { seq: number; type: string; data: Record<string, unknown> };

type Session = {
  id: string;
  context: string;
  target: string;
  cdp: string;
  revision: number;
  controller: "agent" | "human";
  epoch: number;
  journal: Event[];
  waiters: Set<() => void>;
};

const SNAPSHOT_JS = `(() => {
  const els = [...document.querySelectorAll('button, input, a')];
  return { url: location.href, title: document.title, elements: els.map((el, i) => {
    el.setAttribute('data-bj-ref', 'e' + i);
    const role = el.tagName === 'A' ? 'link' : el.tagName === 'BUTTON' ? 'button' : el.type === 'file' ? 'file' : 'textbox';
    return { ref: 'e' + i, role, name: (el.getAttribute('aria-label') || el.textContent || '').trim() };
  }) };
})()`;

export class Engine {
  private chrome?: Chrome;
  private sessions = new Map<string, Session>();
  private files = mkdtempSync(join(tmpdir(), "p06-files-"));

  private browser(): Chrome {
    this.chrome ??= new Chrome();
    return this.chrome;
  }

  async create(id: string, url: string): Promise<void> {
    const c = this.browser();
    const { browserContextId: context } = await c.send("Target.createBrowserContext", { disposeOnDetach: false });
    const { targetId: target } = await c.send("Target.createTarget", { url: "about:blank", browserContextId: context });
    const { sessionId: cdp } = await c.send("Target.attachToTarget", { targetId: target, flatten: true });
    await c.send("Page.navigate", { url }, cdp);
    for (let i = 0; i < 200; i++) {
      const r = await c.send("Runtime.evaluate", { expression: "document.readyState + '|' + (typeof window.__pending)", returnByValue: true }, cdp);
      if (r.result.value === "complete|object") break;
      await Bun.sleep(25);
    }
    const s: Session = { id, context, target, cdp, revision: 0, controller: "agent", epoch: 0, journal: [], waiters: new Set() };
    this.sessions.set(id, s);
    this.emit(s, "session.created", {});
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  get(id: string): Session {
    const s = this.sessions.get(id);
    if (!s) throw new OpError("not_found", `session ${id} not found`);
    return s;
  }

  private emit(s: Session, type: string, data: Record<string, unknown>): void {
    s.journal.push({ seq: s.journal.length + 1, type, data });
    for (const w of s.waiters) w();
  }

  private async evaluate(s: Session, expression: string): Promise<any> {
    const r = await this.browser().send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, s.cdp);
    if (r.exceptionDetails) throw new OpError("internal", r.exceptionDetails.text);
    return r.result.value;
  }

  async snapshot(id: string) {
    const s = this.get(id);
    const snap = await this.evaluate(s, SNAPSHOT_JS);
    return { ...snap, revision: s.revision };
  }

  requireAgentControl(id: string): void {
    if (this.get(id).controller !== "agent") throw new OpError("control_held", "a human holds control of this session");
  }

  async act(id: string, ref: string, action: string) {
    const s = this.get(id);
    const res = await this.evaluate(
      s,
      `(async () => { const el = document.querySelector('[data-bj-ref=${JSON.stringify(ref)}]'); if (!el) return 'missing'; el.${action}(); await window.__pending; return 'ok'; })()`,
    );
    if (res === "missing") throw new OpError("stale_ref", `ref ${ref} is not in the page`);
    s.revision++;
    this.emit(s, "act", { ref, action, revision: s.revision });
    return { revision: s.revision };
  }

  async upload(id: string, ref: string, name: string, data: Buffer) {
    const s = this.get(id);
    const c = this.browser();
    const path = join(this.files, `${id}-${name}`);
    writeFileSync(path, data);
    const { root } = await c.send("DOM.getDocument", {}, s.cdp);
    const { nodeId } = await c.send("DOM.querySelector", { nodeId: root.nodeId, selector: `[data-bj-ref="${ref}"]` }, s.cdp);
    if (!nodeId) throw new OpError("stale_ref", `ref ${ref} is not in the page`);
    await c.send("DOM.setFileInputFiles", { files: [path], nodeId }, s.cdp);
    await this.evaluate(s, "window.__pending");
    const sha256 = createHash("sha256").update(data).digest("hex");
    s.revision++;
    this.emit(s, "upload", { ref, name, bytes: data.length, sha256 });
    return { bytes: data.length, sha256, revision: s.revision };
  }

  handoff(id: string, to: "agent" | "human", reason?: string) {
    const s = this.get(id);
    s.controller = to;
    s.epoch++;
    this.emit(s, "handoff", { controller: to, epoch: s.epoch, ...(reason ? { reason } : {}) });
    return { controller: to, epoch: s.epoch };
  }

  async *watch(id: string, after: number, limit: number, waitMs: number): AsyncIterable<Event> {
    const s = this.get(id);
    let sent = 0;
    let cursor = after;
    const deadline = Date.now() + waitMs;
    while (sent < limit) {
      const next = s.journal[cursor];
      if (next) {
        cursor++;
        sent++;
        yield next;
        continue;
      }
      const left = deadline - Date.now();
      if (left <= 0) return;
      await new Promise<void>((r) => {
        const done = () => (s.waiters.delete(done), r());
        s.waiters.add(done);
        setTimeout(done, left);
      });
    }
  }

  async close(id: string) {
    const s = this.get(id);
    this.sessions.delete(id);
    await this.browser().send("Target.disposeBrowserContext", { browserContextId: s.context });
    return { closed: true };
  }

  cdp(): Chrome {
    return this.browser();
  }

  shutdown(): void {
    this.chrome?.close();
    rmSync(this.files, { recursive: true, force: true });
  }
}
