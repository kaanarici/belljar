// Separate-process TCP proxy in front of the store: injects one-way delay (RTT/2 each way),
// traces every HTTP request/response on every connection, and drops requests or responses on command.
// usage: bun proxy.ts <listenPort> <upstreamPort> <rttMs> <traceFile> <controlPort>
import { appendFileSync } from "node:fs";
import { now } from "./s3";

const [listenPort, upPort, rttMs, traceFile, ctlPort] = process.argv.slice(2);
const half = Number(rttMs) / 2;
let buf: string[] = [];
const out = (o: object) => {
  buf.push(JSON.stringify(o));
  if (buf.length > 2000) flush();
};
const flush = () => {
  if (buf.length) appendFileSync(traceFile, `${buf.join("\n")}\n`);
  buf = [];
};
setInterval(flush, 500);

type Fault = { kind: "dropReq" | "dropResp"; match: string; method: string; count: number };
let faults: Fault[] = [];
let rate = { dropReq: 0, dropResp: 0, seed: 1 };
const rnd = () => {
  rate.seed = (rate.seed * 1103515245 + 12345) & 0x7fffffff;
  return rate.seed / 0x7fffffff;
};
let connSeq = 0;
let reqSeq = 0;

type Req = { id: number; conn: number; method: string; path: string; inm: boolean; ifMatch: boolean; tIn: number; body?: string; dropResp?: boolean; tResp?: number; status?: number };

// Incremental HTTP/1.1 message framing (Content-Length or chunked).
function framer(onHead: (head: string, start: number) => { bodyLen: number | "chunked"; keepBody: boolean }, onDone: (body: Buffer | undefined) => void) {
  let acc = Buffer.alloc(0);
  let state: "head" | "body" | "chunk" = "head";
  let left = 0;
  let keep = false;
  let body: Buffer[] = [];
  return (chunk: Buffer, base: number) => {
    acc = Buffer.concat([acc, chunk]);
    let off = 0;
    const starts: number[] = [];
    for (;;) {
      if (state === "head") {
        const i = acc.indexOf("\r\n\r\n", off);
        if (i < 0) break;
        starts.push(base - (acc.length - chunk.length) + off);
        const r = onHead(acc.subarray(off, i).toString("latin1"), off);
        off = i + 4;
        keep = r.keepBody;
        body = [];
        if (r.bodyLen === "chunked") state = "chunk";
        else if (r.bodyLen > 0) {
          state = "body";
          left = r.bodyLen;
        } else onDone(undefined);
      } else if (state === "body") {
        const take = Math.min(left, acc.length - off);
        if (keep) body.push(acc.subarray(off, off + take));
        off += take;
        left -= take;
        if (left > 0) break;
        state = "head";
        onDone(keep ? Buffer.concat(body) : undefined);
      } else {
        // chunked: size line, data, CRLF; size 0 then trailer CRLF
        if (left > 0) {
          const take = Math.min(left, acc.length - off);
          off += take;
          left -= take;
          if (left > 0) break;
          continue;
        }
        const i = acc.indexOf("\r\n", off);
        if (i < 0) break;
        const size = Number.parseInt(acc.subarray(off, i).toString("latin1"), 16);
        if (size === 0) {
          const j = acc.indexOf("\r\n\r\n", off);
          if (j < 0) break;
          off = j + 4;
          state = "head";
          onDone(undefined);
        } else {
          off = i + 2;
          left = size + 2;
        }
      }
    }
    acc = acc.subarray(off);
    return starts;
  };
}

const header = (head: string, name: string) => new RegExp(`^${name}:\\s*(.*)$`, "im").exec(head)?.[1]?.trim();

type Pipe = { q: Buffer[]; sock?: import("bun").Socket<any>; closed: boolean };
const writeQ = (p: Pipe, b: Buffer) => {
  if (p.closed) return;
  p.q.push(b);
  pump(p);
};
const pump = (p: Pipe) => {
  while (p.sock && p.q.length) {
    const b = p.q[0];
    const n = p.sock.write(b);
    if (n < b.length) {
      p.q[0] = b.subarray(n);
      return;
    }
    p.q.shift();
  }
};

Bun.listen<{ id: number; up: Pipe; down: Pipe; pending: Req[]; reqFrame: ReturnType<typeof framer>; respFrame: ReturnType<typeof framer>; dead: boolean; upSock?: import("bun").Socket<any>; inBytes: number }>({
  hostname: "127.0.0.1",
  port: Number(listenPort),
  socket: {
    open(client) {
      const id = ++connSeq;
      const st: any = { id, up: { q: [], closed: false }, down: { q: [], closed: false, sock: client }, pending: [], dead: false, inBytes: 0 };
      client.data = st;
      out({ ev: "conn", conn: id, t: now() });
      let cur: Req | undefined;
      st.reqFrame = framer(
        (head) => {
          const [method, path] = head.split(" ");
          const clen = Number(header(head, "content-length") ?? 0);
          cur = { id: ++reqSeq, conn: id, method, path: path.split("?")[0], inm: header(head, "if-none-match") === "*", ifMatch: !!header(head, "if-match"), tIn: now() };
          if (path.includes("?")) (cur as any).q = path.split("?")[1].slice(0, 80);
          return { bodyLen: clen, keepBody: method === "PUT" && clen <= 65536 };
        },
        (body) => {
          if (!cur) return;
          if (body) cur.body = body.toString("utf8");
          st.pending.push(cur);
          cur = undefined;
        },
      );
      let curResp: Req | undefined;
      st.respFrame = framer(
        (head) => {
          st.inResp = true;
          curResp = st.pending.shift();
          const status = Number(head.split(" ")[1]);
          if (curResp) curResp.status = status;
          const te = header(head, "transfer-encoding");
          const noBody = curResp?.method === "HEAD" || status === 204 || status === 304;
          return { bodyLen: noBody ? 0 : te === "chunked" ? "chunked" : Number(header(head, "content-length") ?? 0), keepBody: false };
        },
        () => {
          st.inResp = false;
          const r = curResp;
          curResp = undefined;
          if (!r) return;
          // the last byte of this response is forwarded to the client after `half` ms
          const fin = () => {
            r.tResp = now();
            let rec: any;
            try {
              rec = r.body ? JSON.parse(r.body) : undefined;
            } catch {}
            out({ ev: "req", id: r.id, conn: r.conn, m: r.method, p: r.path, q: (r as any).q, inm: r.inm, ifMatch: r.ifMatch, st: r.status, tIn: r.tIn, tResp: r.tResp, lost: r.dropResp ? "resp" : undefined, kind: rec?.kind, prep: rec?.prepare?.key, conf: rec?.confirm?.key, seq: rec?.seq, w: rec?.writer, len: r.body?.length });
          };
          fin(); // already inside the delayed forward
        },
      );
      Bun.connect({
        hostname: "127.0.0.1",
        port: Number(upPort),
        socket: {
          open(up) {
            st.up.sock = up;
            st.upSock = up;
            up.data = st;
            pump(st.up);
          },
          data(up, chunk) {
            const b = Buffer.from(chunk);
            const go = () => {
              if (st.dead) return;
              // decide drops when a new response head starts: the store has already answered, the client never hears it
              const r = st.pending[0] as Req | undefined;
              if (!st.inResp && r) {
                const f = faults.find((x) => x.kind === "dropResp" && x.count > 0 && r.method === x.method && r.path.includes(x.match));
                if (f || (r.method === "PUT" && rate.dropResp > 0 && rnd() < rate.dropResp)) {
                  if (f) f.count--;
                  let rec: any;
                  try {
                    rec = r.body ? JSON.parse(r.body) : undefined;
                  } catch {}
                  out({ ev: "req", id: r.id, conn: r.conn, m: r.method, p: r.path, inm: r.inm, st: Number(b.toString("latin1", 0, 16).split(" ")[1]), tIn: r.tIn, tResp: now(), lost: "resp", kind: rec?.kind, prep: rec?.prepare?.key, conf: rec?.confirm?.key, seq: rec?.seq, w: rec?.writer });
                  kill(st, "dropResp");
                  return;
                }
              }
              st.respFrame(b, 0);
              writeQ(st.down, b);
            };
            half > 0 ? setTimeout(go, half) : go();
          },
          drain: (up) => pump(st.up),
          close() {
            if (!st.dead) setTimeout(() => kill(st, "upClose"), half);
          },
          error() {},
        },
      }).catch(() => kill(st, "connectFail"));
    },
    data(client, chunk) {
      const st = client.data;
      const b = Buffer.from(chunk);
      const before = st.pending.length;
      st.reqFrame(b, 0);
      // check newly started requests (pending + current) for request drops
      const fresh = st.pending.slice(before) as Req[];
      for (const r of fresh) {
        const f = faults.find((x) => x.kind === "dropReq" && x.count > 0 && r.method === x.method && r.path.includes(x.match));
        if (f || (r.method === "PUT" && rate.dropReq > 0 && rnd() < rate.dropReq)) {
          if (f) f.count--;
          out({ ev: "req", id: r.id, conn: r.conn, m: r.method, p: r.path, inm: r.inm, st: 0, tIn: r.tIn, lost: "req" });
          kill(st, "dropReq");
          return;
        }
      }
      const go = () => writeQ(st.up, b);
      half > 0 ? setTimeout(go, half) : go();
    },
    drain(client) {
      pump(client.data.down);
    },
    close(client) {
      const st = client.data;
      // let already-received bytes reach the store, as a real network would
      setTimeout(() => {
        if (!st.dead) {
          st.dead = true;
          st.upSock?.end();
        }
      }, half + 5);
    },
    error() {},
  },
});

function kill(st: any, why: string) {
  if (st.dead) return;
  st.dead = true;
  out({ ev: "kill", conn: st.id, why, t: now() });
  st.down.closed = st.up.closed = true;
  st.down.sock?.terminate?.() ?? st.down.sock?.end();
  st.upSock?.terminate?.() ?? st.upSock?.end();
}

Bun.serve({
  hostname: "127.0.0.1",
  port: Number(ctlPort),
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === "/fault") faults.push(await req.json());
    if (u.pathname === "/rate") rate = await req.json();
    if (u.pathname === "/clear") {
      faults = [];
      rate = { dropReq: 0, dropResp: 0, seed: 1 };
    }
    if (u.pathname === "/mark") out({ ev: "mark", label: u.searchParams.get("l"), t: now() });
    flush();
    return Response.json({ ok: true, faults });
  },
});
console.log("proxy ready");
