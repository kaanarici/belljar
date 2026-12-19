// P03 model: independent placement + resource epochs vs one renewable lease.
// Time is a fake clock. Owner and viewer connections are real loopback TCP sockets,
// so a "drop" is an observed client-side close, not a flag.
import type { Socket } from "bun";

export type Arm = {
  name: string;
  kind: "epochs" | "lease";
  ttlMs?: number; // lease only: one grant covers socket, reads, input, commits, viewers
  inputOnLapse?: "continue" | "hold"; // epochs only: input after placement contact is lost
  storeChecksGen?: boolean; // false = negative control (no resource fence at the store)
  wallClockExpiry?: boolean; // true = negative control (lease checked against local wall clock)
};

export const T = {
  heartbeat: 2_000,
  epochFenceAfter: 13_000, // control fences placement 13 s after last contact (I5: fenced by 15 s)
  inputHoldAfter: 10_000, // epochs/hold: node stops input before control can fence
  driftMarginMs: 1_000, // grantor waits ttl + margin before re-granting
  viewerTtl: 750,
  viewerRenew: 250,
  restoreMs: 1_000, // checkpoint restore on the replacement node (assumption, C2 failover 361-678 ms)
  monitorTick: 500,
  maxJoinSkewMs: 5_000,
  sessionTtl: 3_600_000,
};

type Ev = { t: number; seq: number; fn: () => void | Promise<void>; dead?: boolean };
export function must<T>(v: T | undefined, what = "value"): T {
  if (v === undefined) throw new Error(`missing ${what}`);
  return v;
}
export type Msg = {
  id?: number;
  op?: string;
  ok?: boolean;
  err?: string;
  commit?: string;
  seq?: number;
  hello?: boolean;
  bye?: string;
  sid?: string;
  role?: "owner" | "viewer";
  connId?: string;
};
const yieldIO = () => new Promise<void>((r) => setImmediate(r));

export class Clock {
  now = 0;
  op = 0; // global order for oracle comparisons at equal timestamps
  private q: Ev[] = [];
  private seq = 0;
  at(t: number, fn: Ev["fn"]): Ev {
    const ev = { t, seq: this.seq++, fn };
    let i = this.q.length;
    while (i > 0 && (this.q[i - 1].t > t || (this.q[i - 1].t === t && this.q[i - 1].seq > ev.seq))) i--;
    this.q.splice(i, 0, ev);
    return ev;
  }
  after(d: number, fn: Ev["fn"]) {
    return this.at(this.now + d, fn);
  }
  every(period: number, fn: () => boolean | undefined | Promise<boolean | undefined>) {
    const loop = async () => {
      if ((await fn()) === false) return;
      this.after(period, loop);
    };
    this.after(period, loop);
  }
  async runUntil(end: number) {
    while (this.q.length && this.q[0].t <= end) {
      const ev = must(this.q.shift());
      this.now = ev.t;
      if (!ev.dead) await ev.fn();
      await yieldIO();
    }
    this.now = end;
  }
}

export class Net {
  cut = new Set<string>();
  ok(a: string, b: string) {
    return !this.cut.has(`${a}|${b}`) && !this.cut.has(`${b}|${a}`);
  }
}

export type CommitResult = "accepted" | "stale" | "unavailable";

export class Store {
  up = true;
  heads = new Map<string, { gen: number; seq: number }>();
  accepted: { t: number; op: number; sid: string; node: string; gen: number; seq: number }[] = [];
  rejected = 0;
  constructor(
    private clock: Clock,
    private checksGen: boolean,
  ) {}
  create(sid: string, gen: number) {
    this.heads.set(sid, { gen, seq: 0 });
  }
  commit(sid: string, node: string, gen: number, seq: number): CommitResult {
    if (!this.up) return "unavailable";
    const h = must(this.heads.get(sid));
    if (this.checksGen && gen !== h.gen) {
      this.rejected++;
      return "stale";
    }
    h.seq = Math.max(h.seq, seq);
    this.accepted.push({ t: this.clock.now, op: this.clock.op++, sid, node, gen, seq });
    return "accepted";
  }
  // Conditional head write: the only place a writer generation advances.
  fence(sid: string, gen: number) {
    if (!this.up) return false;
    const h = must(this.heads.get(sid));
    if (gen <= h.gen) return false;
    h.gen = gen;
    return true;
  }
}

type CSession = { sid: string; node: string; gen: number; lastSeen: number; deadline: number; held: boolean };

export class Control {
  up = true;
  sessions = new Map<string, CSession>();
  history: { t: number; op: number; sid: string; node: string; gen: number }[] = [];
  events: { t: number; kind: string; sid?: string; node?: string; detail?: string }[] = [];
  revokedViewers = new Set<string>();
  nodes = new Map<string, NodeHost>();
  constructor(
    private clock: Clock,
    private net: Net,
    private store: Store,
    private arm: Arm,
  ) {
    clock.every(T.monitorTick, () => {
      this.monitor();
      return undefined;
    });
  }
  get fenceAfter() {
    return this.arm.kind === "lease" ? (this.arm.ttlMs ?? 0) + T.driftMarginMs : T.epochFenceAfter;
  }
  wall() {
    return 1_800_000_000_000 + this.clock.now;
  }
  join(node: NodeHost): { ok: true } | { ok: false; code: "clock_skew"; skewMs: number } {
    const skewMs = node.wall() - this.wall();
    if (Math.abs(skewMs) > T.maxJoinSkewMs) {
      this.events.push({
        t: this.clock.now,
        kind: "join_rejected",
        node: node.id,
        detail: `clock_skew ${skewMs}`,
      });
      return { ok: false, code: "clock_skew", skewMs };
    }
    this.nodes.set(node.id, node);
    return { ok: true };
  }
  create(sid: string, nodeId: string) {
    const deadline = this.clock.now + T.sessionTtl;
    this.store.create(sid, 1);
    this.sessions.set(sid, { sid, node: nodeId, gen: 1, lastSeen: this.clock.now, deadline, held: false });
    this.history.push({ t: this.clock.now, op: this.clock.op++, sid, node: nodeId, gen: 1 });
    must(this.nodes.get(nodeId)).adopt(sid, 1, T.sessionTtl);
  }
  stop() {
    this.up = false;
    this.events.push({ t: this.clock.now, kind: "control_stop" });
  }
  start() {
    this.up = true;
    // Restart lost in-memory liveness: give every placement a full grace period (no false fencing).
    for (const s of this.sessions.values()) s.lastSeen = this.clock.now;
    this.events.push({ t: this.clock.now, kind: "control_start" });
  }
  route(sid: string) {
    return this.up ? this.sessions.get(sid)?.node : undefined;
  }
  // Heartbeat (epochs) or renewal (lease). Kept in memory: no DB write per beat.
  beat(nodeId: string, held: { sid: string; gen: number }[]) {
    const ok: string[] = [];
    if (this.arm.kind === "lease" && (!this.store.up || !this.net.ok("control", "store")))
      return { ok, superseded: [] };
    const superseded: string[] = [];
    for (const h of held) {
      const s = this.sessions.get(h.sid);
      if (s && s.node === nodeId && s.gen === h.gen) {
        s.lastSeen = this.clock.now;
        ok.push(h.sid);
      } else superseded.push(h.sid);
    }
    return { ok, superseded };
  }
  viewerGrant(viewerId: string) {
    return !this.revokedViewers.has(viewerId);
  }
  async revokeViewer(viewerId: string, nodeId: string) {
    this.revokedViewers.add(viewerId);
    this.events.push({ t: this.clock.now, kind: "viewer_revoke", detail: viewerId });
    if (this.up && this.net.ok("control", nodeId)) await this.nodes.get(nodeId)?.revokeViewer(viewerId);
  }
  private monitor() {
    if (!this.up) return;
    for (const s of this.sessions.values()) {
      if (this.clock.now >= s.deadline) continue;
      if (this.clock.now - s.lastSeen < this.fenceAfter) continue;
      if (!s.held) this.events.push({ t: this.clock.now, kind: "detected", sid: s.sid, node: s.node });
      // Fence durable heads first. Without the store there is no safe replacement: hold.
      const next = [...this.nodes.values()].find(
        (n) => n.id !== s.node && n.up && this.net.ok("control", n.id),
      );
      if (!next || !this.net.ok("control", "store") || !this.store.fence(s.sid, s.gen + 1)) {
        if (!s.held) this.events.push({ t: this.clock.now, kind: "held", sid: s.sid });
        s.held = true;
        continue;
      }
      s.held = false;
      s.gen += 1;
      s.node = next.id;
      s.lastSeen = this.clock.now + T.restoreMs;
      this.history.push({ t: this.clock.now, op: this.clock.op++, sid: s.sid, node: next.id, gen: s.gen });
      this.events.push({ t: this.clock.now, kind: "fenced", sid: s.sid, node: next.id });
      const gen = s.gen;
      const remaining = s.deadline - this.clock.now;
      this.clock.after(T.restoreMs, () => {
        next.adopt(s.sid, gen, remaining - T.restoreMs);
        this.events.push({ t: this.clock.now, kind: "resumed", sid: s.sid, node: next.id });
      });
    }
  }
}

type Conn = { id: string; sid: string; role: "owner" | "viewer"; sock: Socket<{ connId: string }> };
type NSession = {
  sid: string;
  gen: number;
  deadline: number; // local monotonic
  leaseUntil: number; // local monotonic (lease arm)
  leaseUntilWall: number; // control wall clock (negative control only)
  lastAck: number;
  seq: number;
  pending: number[];
  dead: boolean;
};

export class NodeHost {
  up = true;
  wallOffset = 0;
  frozenUntil = 0;
  sessions = new Map<string, NSession>();
  conns = new Map<string, Conn>();
  viewerUntil = new Map<string, number>();
  inputs: { t: number; op: number; sid: string; node: string }[] = [];
  discardedPending = 0; // owner was told "pending", the node then died or was superseded
  closes: { t: number; connId: string; role: string; reason: string }[] = [];
  server!: { port: number; stop(closeActive?: boolean): void };
  onClientClosed = new Map<string, () => void>();
  constructor(
    public id: string,
    private clock: Clock,
    private net: Net,
    private store: Store,
    private arm: Arm,
    private control: () => Control,
  ) {}

  wall() {
    return 1_800_000_000_000 + this.clock.now + this.wallOffset;
  }
  frozen() {
    return this.clock.now < this.frozenUntil;
  }

  listen() {
    this.server = Bun.listen<{ connId: string }>({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open: (s) => {
          s.data = { connId: "" };
        },
        data: (s, buf) => {
          for (const line of buf.toString().split("\n")) if (line) this.onMessage(s, JSON.parse(line));
        },
      },
    });
    this.clock.every(T.heartbeat, () => this.beat());
    if (this.arm.kind === "epochs") this.clock.every(T.viewerRenew, () => this.renewViewers());
    return this.server.port;
  }

  adopt(sid: string, gen: number, ttl: number) {
    if (!this.up) return;
    const now = this.clock.now;
    const ttlMs = this.arm.ttlMs ?? 0;
    this.sessions.set(sid, {
      sid,
      gen,
      deadline: now + ttl,
      leaseUntil: now + ttlMs,
      leaseUntilWall: this.control().wall() + ttlMs,
      lastAck: now,
      seq: this.store.heads.get(sid)?.seq ?? 0,
      pending: [],
      dead: false,
    });
    if (this.arm.kind === "lease") this.scheduleLeaseCheck(sid, now + ttlMs);
    if (this.arm.wallClockExpiry) this.watchWallClock(sid);
  }

  private leaseValid(s: NSession) {
    if (this.arm.wallClockExpiry) return this.wall() < s.leaseUntilWall;
    return this.clock.now < s.leaseUntil;
  }
  private canRead(s: NSession) {
    if (s.dead || this.clock.now >= s.deadline) return false;
    return this.arm.kind === "lease" ? this.leaseValid(s) : true;
  }
  private canInput(s: NSession) {
    if (!this.canRead(s)) return false;
    if (this.arm.kind === "epochs" && this.arm.inputOnLapse === "hold")
      return this.clock.now - s.lastAck < T.inputHoldAfter;
    return true;
  }

  private scheduleLeaseCheck(sid: string, at: number) {
    this.clock.at(Math.max(at, this.clock.now), async () => {
      const s = this.sessions.get(sid);
      if (!this.up || !s || s.dead) return;
      if (this.frozen()) return this.scheduleLeaseCheck(sid, this.frozenUntil);
      if (!this.leaseValid(s)) await this.endSession(s, "lease_expired");
    });
  }

  // Wall-clock arm re-checks every second: a clock step can expire it at any time.
  private watchWallClock(sid: string) {
    this.clock.every(1_000, async () => {
      const s = this.sessions.get(sid);
      if (!this.up || !s || s.dead) return false;
      if (!this.frozen() && !this.leaseValid(s)) {
        await this.endSession(s, "lease_expired");
        return false;
      }
    });
  }

  private async beat() {
    if (!this.up) return false;
    if (this.frozen()) return;
    const live = [...this.sessions.values()].filter((s) => !s.dead);
    const ctl = this.control();
    const sentAt = this.clock.now;
    if (ctl.up && this.net.ok(this.id, "control")) {
      const r = ctl.beat(
        this.id,
        live.map((s) => ({ sid: s.sid, gen: s.gen })),
      );
      for (const sid of r.ok) {
        const s = must(this.sessions.get(sid));
        s.lastAck = sentAt;
        if (this.arm.kind === "lease") {
          s.leaseUntil = sentAt + (this.arm.ttlMs ?? 0);
          s.leaseUntilWall = ctl.wall() + (this.arm.ttlMs ?? 0);
          this.scheduleLeaseCheck(sid, s.leaseUntil);
        }
      }
      for (const sid of r.superseded) await this.endSession(must(this.sessions.get(sid)), "superseded");
    } else if (this.store.up && this.net.ok(this.id, "store")) {
      for (const s of live)
        if (must(this.store.heads.get(s.sid)).gen > s.gen) await this.endSession(s, "superseded");
    }
    for (const s of live) if (!s.dead) await this.flush(s);
  }

  private renewViewers() {
    if (!this.up) return false;
    if (this.frozen()) return;
    const ctl = this.control();
    if (!ctl.up || !this.net.ok(this.id, "control")) return;
    for (const c of this.conns.values()) {
      if (c.role !== "viewer" || !ctl.viewerGrant(c.id)) continue;
      const until = this.clock.now + T.viewerTtl;
      this.viewerUntil.set(c.id, until);
      this.clock.at(until, async () => {
        if (this.conns.has(c.id) && (this.viewerUntil.get(c.id) ?? 0) <= this.clock.now)
          await this.closeConn(c, "viewer_grant_expired");
      });
    }
  }

  async revokeViewer(viewerId: string) {
    const c = this.conns.get(viewerId);
    if (c) await this.closeConn(c, "viewer_revoked");
  }

  private async flush(s: NSession) {
    while (s.pending.length && !s.dead) {
      if (this.arm.kind === "lease" && !this.leaseValid(s)) return;
      const r = this.sendCommit(s, s.pending[0]);
      if (r === "unavailable") return;
      s.pending.shift();
      if (r === "stale") return this.endSession(s, "superseded");
    }
  }

  sendCommit(s: NSession, seq: number): CommitResult {
    if (!this.net.ok(this.id, "store")) return "unavailable";
    return this.store.commit(s.sid, this.id, s.gen, seq);
  }

  // Classic check-then-act: authorize now, freeze, send the commit after waking.
  pausedWrite(sid: string, pauseMs: number) {
    const s = must(this.sessions.get(sid));
    const authorized = this.arm.kind === "lease" ? this.leaseValid(s) : this.canInput(s);
    if (!authorized) return;
    const seq = ++s.seq;
    this.frozenUntil = this.clock.now + pauseMs;
    this.clock.after(pauseMs, async () => {
      const r = this.sendCommit(s, seq);
      if (r === "stale") await this.endSession(s, "superseded");
    });
  }

  private onMessage(sock: Socket<{ connId: string }>, m: Msg) {
    if (m.hello) {
      const s = this.sessions.get(m.sid ?? "");
      sock.data.connId = m.connId ?? "";
      if (!this.up || !s || !this.canRead(s) || (m.role === "owner" && this.ownerOf(s.sid))) {
        sock.write(`${JSON.stringify({ hello: false })}\n`);
        return;
      }
      const c: Conn = { id: sock.data.connId, sid: s.sid, role: m.role ?? "viewer", sock };
      this.conns.set(c.id, c);
      if (c.role === "viewer" && this.arm.kind === "epochs") this.renewViewers();
      sock.write(`${JSON.stringify({ hello: true })}\n`);
      return;
    }
    const c = this.conns.get(sock.data.connId);
    const s = c && this.sessions.get(c.sid);
    const reply = (r: object) => sock.write(`${JSON.stringify({ id: m.id, ...r })}\n`);
    if (!c || !s || this.frozen()) return reply({ ok: false, err: "unavailable" });
    if (m.op === "read")
      return reply(this.canRead(s) ? { ok: true, seq: s.seq } : { ok: false, err: "unauthorized" });
    if (m.op === "write" && c.role === "owner") {
      if (!this.canInput(s)) return reply({ ok: false, err: "authority_unconfirmed" });
      this.inputs.push({ t: this.clock.now, op: this.clock.op++, sid: s.sid, node: this.id });
      const seq = ++s.seq;
      let commit: string = "pending";
      if (!s.pending.length) {
        const r = this.sendCommit(s, seq);
        if (r === "accepted") commit = "accepted";
        else if (r === "stale") {
          reply({ ok: true, commit: "rejected_stale" });
          void this.endSession(s, "superseded");
          return;
        } else s.pending.push(seq);
      } else s.pending.push(seq);
      return reply({ ok: true, commit });
    }
    reply({ ok: false, err: "bad_op" });
  }

  private ownerOf(sid: string) {
    return [...this.conns.values()].some((c) => c.sid === sid && c.role === "owner");
  }

  async closeConn(c: Conn, reason: string) {
    if (!this.conns.delete(c.id)) return;
    this.closes.push({ t: this.clock.now, connId: c.id, role: c.role, reason });
    const seen = new Promise<void>((r) => this.onClientClosed.set(c.id, r));
    c.sock.write(`${JSON.stringify({ bye: reason })}\n`);
    c.sock.end();
    await Promise.race([seen, Bun.sleep(2_000)]);
  }

  async endSession(s: NSession, reason: string) {
    if (s.dead) return;
    s.dead = true; // kill the (orphan) browser and every connection to it
    this.discardedPending += s.pending.length;
    s.pending.length = 0;
    for (const c of [...this.conns.values()]) if (c.sid === s.sid) await this.closeConn(c, reason);
  }

  async kill() {
    this.up = false;
    for (const s of this.sessions.values()) {
      s.dead = true;
      this.discardedPending += s.pending.length;
    }
    for (const c of [...this.conns.values()]) await this.closeConn(c, "host_lost");
  }

  stop() {
    this.server.stop(true);
  }
}

export class Client {
  closed?: { t: number; reason: string };
  private sock!: Socket<undefined>;
  private waiters = new Map<number, (v: Msg) => void>();
  private nextId = 1;
  private buf = "";
  private helloWait?: (ok: boolean) => void;
  private reason = "transport";
  constructor(
    public connId: string,
    private clock: Clock,
    private onClose: (connId: string) => void,
  ) {}
  async connect(port: number, sid: string, role: "owner" | "viewer") {
    const hello = new Promise<boolean>((r) => {
      this.helloWait = r;
    });
    this.sock = await Bun.connect({
      hostname: "127.0.0.1",
      port,
      socket: {
        data: (_s, b) => {
          this.buf += b.toString();
          let i = this.buf.indexOf("\n");
          while (i >= 0) {
            const m = JSON.parse(this.buf.slice(0, i));
            this.buf = this.buf.slice(i + 1);
            if ("hello" in m) this.helloWait?.(m.hello);
            else if (m.bye) this.reason = m.bye;
            else this.waiters.get(m.id)?.(m);
            i = this.buf.indexOf("\n");
          }
        },
        close: () => {
          if (!this.closed) this.closed = { t: this.clock.now, reason: this.reason };
          this.onClose(this.connId);
          for (const w of this.waiters.values()) w({ ok: false, err: "closed" });
        },
      },
    });
    this.sock.write(`${JSON.stringify({ hello: true, sid, role, connId: this.connId })}\n`);
    return Promise.race([hello, Bun.sleep(2_000).then(() => false)]);
  }
  req(op: string): Promise<Msg> {
    if (this.closed) return Promise.resolve({ ok: false, err: "closed" });
    const id = this.nextId++;
    const p = new Promise<Msg>((r) => this.waiters.set(id, r));
    this.sock.write(`${JSON.stringify({ id, op })}\n`);
    return Promise.race([p, Bun.sleep(2_000).then((): Msg => ({ ok: false, err: "timeout" }))]);
  }
  end() {
    this.closed ??= { t: this.clock.now, reason: "client_end" };
    this.sock.end();
  }
}
