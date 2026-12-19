// Chrome over --remote-debugging-pipe with wire byte counters. Shared by both arms.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
type Ev = { method: string; params: any; sessionId?: string };

export class Pipe {
  proc: ChildProcess;
  tx = 0;
  rx = 0;
  private buf = Buffer.alloc(0);
  private id = 1;
  private pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  private subs = new Set<(e: Ev) => void>();

  constructor(home: string, extensions: boolean) {
    const profile = join(home, "profile");
    mkdirSync(profile, { recursive: true });
    this.proc = spawn(
      CHROME,
      [
        "--headless=new",
        "--remote-debugging-pipe",
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--use-mock-keychain",
        ...(extensions ? ["--enable-unsafe-extension-debugging"] : []),
        "about:blank",
      ],
      { env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: home }, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
    );
    (this.proc.stdio[4] as NodeJS.ReadableStream).on("data", (c: Buffer) => {
      this.rx += c.length;
      this.buf = this.buf.length ? Buffer.concat([this.buf, c]) : c;
      let i: number;
      while ((i = this.buf.indexOf(0)) !== -1) {
        const m = JSON.parse(this.buf.subarray(0, i).toString("utf8"));
        this.buf = this.buf.subarray(i + 1);
        if (m.id !== undefined) {
          const p = this.pending.get(m.id);
          this.pending.delete(m.id);
          if (m.error) p?.rej(new Error(`${m.error.message}`));
          else p?.res(m.result);
        } else for (const s of this.subs) s(m);
      }
    });
    this.proc.on("exit", () => {
      for (const p of this.pending.values()) p.rej(new Error("chrome exited"));
    });
  }

  on(f: (e: Ev) => void) {
    this.subs.add(f);
    return () => this.subs.delete(f);
  }

  send<T = any>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    const id = this.id++;
    const s = JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0";
    this.tx += Buffer.byteLength(s);
    (this.proc.stdio[3] as NodeJS.WritableStream).write(s);
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }

  async evaluate<T = any>(expression: string, sessionId: string, contextId?: number): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression, contextId, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  async openPage(): Promise<string> {
    const { targetInfos } = await this.send("Target.getTargets");
    const page = targetInfos.find((t: any) => t.type === "page");
    const { sessionId } = await this.send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
    await this.send("Page.enable", {}, sessionId);
    return sessionId;
  }

  async navigate(sessionId: string, url: string) {
    const loaded = this.waitFor((e) => e.method === "Page.loadEventFired" && e.sessionId === sessionId);
    await this.send("Page.navigate", { url }, sessionId);
    await loaded;
  }

  waitFor(pred: (e: Ev) => boolean, ms = 15000): Promise<Ev> {
    return new Promise((res, rej) => {
      const t = setTimeout(() => (off(), rej(new Error("waitFor timeout"))), ms);
      const off = this.on((e) => {
        if (pred(e)) {
          clearTimeout(t);
          off();
          res(e);
        }
      });
    });
  }

  kill() {
    this.proc.kill("SIGKILL");
  }
}
