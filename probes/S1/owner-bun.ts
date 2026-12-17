// SPDX-License-Identifier: Apache-2.0
// S1 Bun Owner: implements L1's session + pre-started successor agent architecture in Bun.
// Modes:
//   fd-prestart       : pre-started successor adopts sessions + receives listener fd via SCM_RIGHTS;
//                       agent peeks incoming HTTP line with MSG_PEEK and passes unread TCP fd to session.
//   clientfd-prestart : pre-started successor receives listener fd + all active (clientFd, sessFd) pairs
//                       via SCM_RIGHTS and adopts all of them via Bun.listen({ fd }) + Bun.connect({ fd }).
//   per-owner-bind    : reviewer's fallback (pure Bun JS, zero FFI) - each session owner binds its own
//                       TCP port directly and advertises it in HELLO; agent runs pure-JS directory/control.
// Backends (for fd-prestart and clientfd-prestart):
//   libc   : pure TS + bun:ffi directly against system libc (no custom native code/library)
//   helper : bun:ffi against tiny C shared library (libfdpass.dylib / libfdpass.so)

import { spawn } from "node:child_process";
import { existsSync, readdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { loadFdPass, type BackendKind, type FdPassBackend } from "./fdpass.ts";
import { buildWsUpgradeResponse, encodeWsFrame, parseHttpRequest, WsFrameDecoder } from "./ws.ts";

type Mode = "fd-prestart" | "clientfd-prestart" | "per-owner-bind";

const enc = new TextEncoder();
const dec = new TextDecoder();

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("-")) {
      const k = a.replace(/^-+/, "");
      const v = argv[i + 1];
      if (v !== undefined && !v.startsWith("-")) {
        out[k] = v;
        i++;
      } else {
        out[k] = "true";
      }
    }
  }
  return out;
}

const role = process.argv[2];
const args = parseArgs(process.argv.slice(3));

if (role === "session") {
  await runSession(args);
} else if (role === "agent") {
  await runAgent(args);
} else {
  console.error("usage: owner-bun.ts <session|agent> [flags]");
  process.exit(2);
}

// ============================================================
// SESSION ROLE
// ============================================================

interface ClientState {
  sock: any;
  upgraded: boolean;
  httpBuf: Buffer;
  decoder: WsFrameDecoder;
  frag: Buffer[];
  writeQueue: Buffer[];
  closed: boolean;
}

async function runSession(a: Record<string, string>) {
  const id = a.id!;
  const dir = a.dir!;
  const mode = (a.mode ?? "fd-prestart") as Mode;
  const backend = (a.backend ?? "libc") as BackendKind;
  const chromeBin = a.chrome ?? "/usr/bin/chromium";

  const udd = path.join(dir, `chrome-${id}`);
  const chromeArgs = [
    "--headless=new",
    "--remote-debugging-pipe",
    `--user-data-dir=${udd}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
  ];
  if (process.platform === "darwin") {
    chromeArgs.push("--use-mock-keychain");
  }
  chromeArgs.push("about:blank");

  const chromeProc = spawn(chromeBin, chromeArgs, {
    env: process.env,
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
  });
  const chromePid = chromeProc.pid!;
  const started = Date.now();
  const toChrome = chromeProc.stdio[3] as NodeJS.WritableStream;
  const fromChrome = chromeProc.stdio[4] as NodeJS.ReadableStream;

  const killChrome = () => {
    try {
      process.kill(-chromePid, "SIGKILL");
    } catch {}
  };
  chromeProc.once("exit", () => process.exit(3));

  const statsSab = new SharedArrayBuffer(16);
  const stats = new Int32Array(statsSab); // [0]=hasClient, [1]=clientsSeen

  let curClient: ClientState | null = null;

  function sendToClient(st: ClientState, frame: Buffer) {
    if (st.closed) return;
    if (st.writeQueue.length > 0) {
      st.writeQueue.push(frame);
      return;
    }
    const written = st.sock.write(frame);
    if (written < frame.byteLength) {
      st.writeQueue.push(frame.subarray(written));
    }
  }

  function flushClientQueue(st: ClientState) {
    while (!st.closed && st.writeQueue.length > 0) {
      const head = st.writeQueue[0]!;
      const written = st.sock.write(head);
      if (written < head.byteLength) {
        st.writeQueue[0] = head.subarray(written);
        return;
      }
      st.writeQueue.shift();
    }
  }

  // Read null-delimited CDP messages from Chrome fd 4
  let chromeBuf = Buffer.alloc(0);
  fromChrome.on("data", (chunk: Buffer) => {
    chromeBuf = chromeBuf.byteLength === 0 ? chunk : Buffer.concat([chromeBuf, chunk]);
    let start = 0;
    for (;;) {
      const nul = chromeBuf.indexOf(0, start);
      if (nul < 0) break;
      const msg = chromeBuf.subarray(start, nul);
      start = nul + 1;
      if (curClient && !curClient.closed) {
        sendToClient(curClient, encodeWsFrame(1, msg));
      }
    }
    chromeBuf = start === chromeBuf.byteLength ? Buffer.alloc(0) : chromeBuf.subarray(start);
  });
  fromChrome.on("end", () => {
    killChrome();
    process.exit(4);
  });
  fromChrome.on("error", () => {
    killChrome();
    process.exit(4);
  });

  function makeSocketHandlers() {
    const states = new WeakMap<any, ClientState>();
    const getOrInit = (sock: any): ClientState => {
      let st = states.get(sock);
      if (!st) {
        st = {
          sock,
          upgraded: false,
          httpBuf: Buffer.alloc(0),
          decoder: new WsFrameDecoder(),
          frag: [],
          writeQueue: [],
          closed: false,
        };
        states.set(sock, st);
      }
      return st;
    };

    return {
      open(sock: any) {
        getOrInit(sock);
      },
      drain(sock: any) {
        const st = states.get(sock);
        if (st) flushClientQueue(st);
      },
      data(sock: any, chunk: Uint8Array) {
        const st = getOrInit(sock);
        if (st.closed) return;
        let payloadAfterHttp: Uint8Array | null = null;
        if (!st.upgraded) {
          st.httpBuf = st.httpBuf.byteLength === 0 ? Buffer.from(chunk) : Buffer.concat([st.httpBuf, chunk]);
          const req = parseHttpRequest(st.httpBuf);
          if (!req) return;
          if (!req.path.startsWith(`/s/${id}`)) {
            sock.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
            sock.end();
            st.closed = true;
            return;
          }
          sock.write(buildWsUpgradeResponse(req.key));
          if (curClient !== null && !curClient.closed) {
            sendToClient(st, encodeWsFrame(8, new Uint8Array([0x03, 0xf0])));
            sock.end();
            st.closed = true;
            return;
          }
          st.upgraded = true;
          curClient = st;
          Atomics.store(stats, 0, 1);
          Atomics.add(stats, 1, 1);
          if (req.headerEnd < st.httpBuf.byteLength) {
            payloadAfterHttp = st.httpBuf.subarray(req.headerEnd);
          }
          st.httpBuf = Buffer.alloc(0);
        } else {
          payloadAfterHttp = chunk;
        }
        if (!payloadAfterHttp || payloadAfterHttp.byteLength === 0) return;

        const frames = st.decoder.push(payloadAfterHttp);
        for (const f of frames) {
          if (f.opcode === 8) {
            sendToClient(st, encodeWsFrame(8, f.payload));
            sock.end();
            st.closed = true;
            return;
          }
          if (f.opcode === 9) {
            sendToClient(st, encodeWsFrame(10, f.payload));
            continue;
          }
          if (f.opcode === 10) continue;
          st.frag.push(f.payload);
          if (!f.fin) continue;
          const full = st.frag.length === 1 ? st.frag[0]! : Buffer.concat(st.frag);
          st.frag.length = 0;
          toChrome.write(Buffer.concat([full, Buffer.from([0])]));
        }
      },
      close(sock: any) {
        const st = states.get(sock);
        if (st) {
          st.closed = true;
          if (curClient === st) {
            curClient = null;
            Atomics.store(stats, 0, 0);
          }
        }
      },
      end(sock: any) {
        const st = states.get(sock);
        if (st) {
          st.closed = true;
          if (curClient === st) {
            curClient = null;
            Atomics.store(stats, 0, 0);
          }
        }
      },
      error(sock: any) {
        const st = states.get(sock);
        if (st) {
          st.closed = true;
          if (curClient === st) {
            curClient = null;
            Atomics.store(stats, 0, 0);
          }
        }
      },
    };
  }

  const clientHandlers = makeSocketHandlers();

  if (mode === "per-owner-bind") {
    // ZERO FFI, pure Bun JS: bind own TCP port + pure JS Unix .ctl socket
    const tcpLn = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: clientHandlers,
    });
    const ctlSock = path.join(dir, `${id}.ctl`);
    try {
      unlinkSync(ctlSock);
    } catch {}
    const ctlLn = Bun.listen({
      unix: ctlSock,
      socket: {
        data(s, d) {
          const txt = dec.decode(d).trim();
          if (txt.startsWith("HELLO")) {
            const hello = JSON.stringify({
              id,
              pid: process.pid,
              chromePid,
              started,
              port: tcpLn.port,
              client: Atomics.load(stats, 0) !== 0,
              clientsSeen: Atomics.load(stats, 1),
            });
            s.write(hello + "\n");
          } else if (txt === "DROP_CLIENT") {
            if (curClient && !curClient.closed) {
              const c = curClient;
              curClient = null;
              c.closed = true;
              Atomics.store(stats, 0, 0);
              c.sock.end();
            }
            s.write("DROPPED\n");
          }
        },
      },
    });
    (globalThis as any).__keep = [tcpLn, ctlLn];
    return;
  }

  // fd-prestart & clientfd-prestart modes
  const fp = loadFdPass(backend);

  // .data Unix socket (used by clientfd-prestart)
  const dataSock = path.join(dir, `${id}.data`);
  try {
    unlinkSync(dataSock);
  } catch {}
  Bun.listen({
    unix: dataSock,
    socket: clientHandlers,
  });

  // .ctl Unix socket on dedicated Bun Worker for HELLO + SCM_RIGHTS client fd reception
  const ctlSock = path.join(dir, `${id}.ctl`);
  const worker = new Worker(new URL("./ctl-worker.ts", import.meta.url).href);
  worker.onmessage = async (ev: MessageEvent) => {
    const m = ev.data;
    if (m.type === "client_fd") {
      try {
        fp.setNonblock(m.fd, true);
        await Bun.connect({
          fd: m.fd,
          socket: clientHandlers,
        } as any);
      } catch {
        fp.closeFd(m.fd);
      }
    }
  };
  worker.postMessage({
    role: "session-ctl",
    backend,
    ctlPath: ctlSock,
    id,
    pid: process.pid,
    chromePid,
    started,
    statsSab,
  });
}

// ============================================================
// AGENT ROLE
// ============================================================

interface RelayPair {
  id: string;
  clientSock: any;
  sessSock: any;
  c2s: Buffer[];
  s2c: Buffer[];
  closed: boolean;
}

interface PairMeta {
  id: string;
  c2s?: string;
  s2c?: string;
}

function sendFdsSync(fp: FdPassBackend, sockFd: number, payload: Uint8Array, fds: number[]) {
  fp.sendFds(sockFd, payload, fds);
  const ack = fp.readExact(sockFd, 1, 10000);
  if (ack.byteLength !== 1) {
    throw new Error("missing sync ack byte during SCM_RIGHTS handoff");
  }
}

function recvFdsSync(fp: FdPassBackend, sockFd: number, maxFds: number): { payload: Uint8Array; fds: number[] } {
  const got = fp.recvFds(sockFd, 256 * 1024, maxFds, 10000);
  if (!got) throw new Error("recvFdsSync returned null");
  fp.writeAll(sockFd, new Uint8Array([78])); // 'N'
  return got;
}

async function runAgent(a: Record<string, string>) {
  const t0 = performance.now();
  const dir = a.dir!;
  const mode = (a.mode ?? "fd-prestart") as Mode;
  const backend = (a.backend ?? "libc") as BackendKind;
  const port = Number(a.port ?? "0");
  const spawnN = Number(a.spawn ?? "0");
  const chromeBin = a.chrome ?? "/usr/bin/chromium";
  const epoch = Number(a.epoch ?? "0");
  const version = a.version ?? "v1";
  const handoffFrom = a["handoff-from"] ?? "";
  const isCompiled = a.compiled === "true";

  // Spawn detached (setsid) session processes if spawnN > 0
  for (let i = 0; i < spawnN; i++) {
    const id = `s${String(i).padStart(2, "0")}`;
    const sessArgs = [
      ...(isCompiled ? [] : [import.meta.filename]),
      "session",
      "--id",
      id,
      "--dir",
      dir,
      "--mode",
      mode,
      "--backend",
      backend,
      "--chrome",
      chromeBin,
    ];
    const child = spawn(process.execPath, sessArgs, {
      env: process.env,
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  }
  for (let i = 0; i < spawnN; i++) {
    const p = path.join(dir, `s${String(i).padStart(2, "0")}.ctl`);
    while (!existsSync(p)) {
      await Bun.sleep(5);
    }
  }

  // ---- MODE: per-owner-bind (ZERO FFI, PURE BUN JS) ----
  if (mode === "per-owner-bind") {
    const tAdopt = performance.now();
    const ctlFiles = readdirSync(dir)
      .filter((f) => f.endsWith(".ctl"))
      .sort();
    const hellos: any[] = [];
    const lost: string[] = [];
    const portMap = new Map<string, number>();

    await Promise.all(
      ctlFiles.map(async (f) => {
        const id = f.slice(0, -4);
        const p = path.join(dir, f);
        try {
          const hello = await new Promise<any>((resolve, reject) => {
            let buf = "";
            let done = false;
            const to = setTimeout(() => {
              if (!done) {
                done = true;
                reject(new Error("hello timeout"));
              }
            }, 5000);
            Bun.connect({
              unix: p,
              socket: {
                open(s) {
                  s.write(`HELLO ${epoch}\n`);
                },
                data(s, d) {
                  buf += dec.decode(d);
                  const nl = buf.indexOf("\n");
                  if (nl >= 0 && !done) {
                    done = true;
                    clearTimeout(to);
                    const parsed = JSON.parse(buf.slice(0, nl));
                    s.end();
                    resolve(parsed);
                  }
                },
                error(_, e) {
                  if (!done) {
                    done = true;
                    clearTimeout(to);
                    reject(e);
                  }
                },
                close() {
                  if (!done) {
                    done = true;
                    clearTimeout(to);
                    reject(new Error("ctl closed before hello"));
                  }
                },
              },
            }).catch((e) => {
              if (!done) {
                done = true;
                clearTimeout(to);
                reject(e);
              }
            });
          });
          hellos.push(hello);
          portMap.set(id, hello.port);
        } catch {
          lost.push(id);
        }
      }),
    );
    const adoptOnlyMs = +(performance.now() - tAdopt).toFixed(2);

    // Stop predecessor cleanly before rebinding control/directory port (no SCM_RIGHTS)
    let handoffMs = 0;
    if (handoffFrom) {
      const tH = performance.now();
      await new Promise<void>((resolve, reject) => {
        let done = false;
        Bun.connect({
          unix: handoffFrom,
          socket: {
            open(s) {
              s.write("STOP\n");
            },
            data(s, d) {
              if (dec.decode(d).includes("STOPPED") && !done) {
                done = true;
                s.end();
                resolve();
              }
            },
            close() {
              if (!done) {
                done = true;
                resolve();
              }
            },
            error(_, e) {
              if (!done) {
                done = true;
                reject(e);
              }
            },
          },
        }).catch(reject);
      });
      handoffMs = +(performance.now() - tH).toFixed(2);
    }

    // Bind directory/health HTTP listener on agent port (rebind after predecessor stops)
    let dirLn: any = null;
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        dirLn = Bun.listen({
          hostname: "127.0.0.1",
          port,
          socket: {
            data(s, d) {
              const txt = dec.decode(d);
              const first = txt.split("\r\n")[0] ?? "";
              const reqPath = first.split(" ")[1] ?? "/";
              if (reqPath.startsWith("/route/")) {
                const sid = reqPath.slice("/route/".length);
                const ownerPort = portMap.get(sid);
                if (ownerPort) {
                  const body = JSON.stringify({ id: sid, port: ownerPort });
                  s.write(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
                } else {
                  s.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                }
              } else {
                s.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
              }
              s.end();
            },
          },
        });
        break;
      } catch {
        await Bun.sleep(2);
      }
    }
    if (!dirLn) throw new Error(`failed to bind per-owner-bind directory port ${port}`);

    const myHandoffSock = path.join(dir, `handoff-${epoch}.sock`);
    try {
      unlinkSync(myHandoffSock);
    } catch {}
    const hLn = Bun.listen({
      unix: myHandoffSock,
      socket: {
        data(s, d) {
          if (dec.decode(d).trim() === "STOP") {
            dirLn.stop(true);
            s.write("STOPPED\n");
            s.end();
            hLn.stop(true);
            try {
              unlinkSync(myHandoffSock);
            } catch {}
            setTimeout(() => process.exit(0), 5);
          }
        },
      },
    });

    const totalMs = +(performance.now() - t0).toFixed(2);
    console.log(
      JSON.stringify({
        event: "ready",
        version,
        mode,
        backend: "none",
        epoch,
        pid: process.pid,
        handoffSock: myHandoffSock,
        adoptOnlyMs,
        handoffMs,
        totalMs,
        transferredPairs: 0,
        sessions: hellos,
        lost,
      }),
    );
    return;
  }

  // ---- MODES: fd-prestart & clientfd-prestart (SCM_RIGHTS) ----
  const fp = loadFdPass(backend);

  // Adopt all sessions over .ctl
  const tAdopt = performance.now();
  const ctlFiles = readdirSync(dir)
    .filter((f) => f.endsWith(".ctl"))
    .sort();
  const ctls = new Map<string, number>();
  const hellos: any[] = [];
  const lost: string[] = [];

  for (const f of ctlFiles) {
    const id = f.slice(0, -4);
    const p = path.join(dir, f);
    try {
      const cfd = fp.connectUnix(p);
      fp.writeAll(cfd, enc.encode(`HELLO ${epoch}\n`));
      const got = fp.recvFds(cfd, 4096, 4, 5000);
      if (!got || got.payload.byteLength === 0) {
        fp.closeFd(cfd);
        lost.push(id);
        continue;
      }
      ctls.set(id, cfd);
      hellos.push(JSON.parse(dec.decode(got.payload).trim()));
    } catch {
      lost.push(id);
    }
  }
  const adoptOnlyMs = +(performance.now() - tAdopt).toFixed(2);

  // Relay state for clientfd-prestart
  const activePairs = new Set<RelayPair>();
  let pausedForHandoff = false;

  function flushBufList(sock: any, list: Buffer[]): boolean {
    while (list.length > 0) {
      const head = list[0]!;
      const n = sock.write(head);
      if (n < head.byteLength) {
        list[0] = head.subarray(n);
        return false;
      }
      list.shift();
    }
    return true;
  }

  function closePair(pair: RelayPair) {
    if (pair.closed || pausedForHandoff) return;
    pair.closed = true;
    activePairs.delete(pair);
    try {
      pair.clientSock?.close();
    } catch {}
    try {
      pair.sessSock?.close();
    } catch {}
  }

  function forwardTo(pair: RelayPair, dst: "sess" | "client", chunk: Uint8Array) {
    if (pair.closed) return;
    const buf = Buffer.from(chunk);
    const q = dst === "sess" ? pair.c2s : pair.s2c;
    const target = dst === "sess" ? pair.sessSock : pair.clientSock;
    if (pausedForHandoff || !target || q.length > 0) {
      q.push(buf);
      return;
    }
    const n = target.write(buf);
    if (n < buf.byteLength) {
      q.push(buf.subarray(n));
    }
  }

  async function adoptRelayPair(id: string, cFd: number, sFd: number, initC2S?: Buffer, initS2C?: Buffer) {
    fp.setNonblock(cFd, true);
    fp.setNonblock(sFd, true);
    const pair: RelayPair = {
      id,
      clientSock: null,
      sessSock: null,
      c2s: initC2S && initC2S.byteLength > 0 ? [initC2S] : [],
      s2c: initS2C && initS2C.byteLength > 0 ? [initS2C] : [],
      closed: false,
    };
    const [cSock, sSock] = await Promise.all([
      Bun.connect({
        fd: cFd,
        socket: {
          data(_s, d) {
            forwardTo(pair, "sess", d);
          },
          drain(s) {
            if (!pausedForHandoff) flushBufList(s, pair.s2c);
          },
          close() {
            closePair(pair);
          },
          end() {
            closePair(pair);
          },
          error() {
            closePair(pair);
          },
        },
      } as any),
      Bun.connect({
        fd: sFd,
        socket: {
          data(_s, d) {
            forwardTo(pair, "client", d);
          },
          drain(s) {
            if (!pausedForHandoff) flushBufList(s, pair.c2s);
          },
          close() {
            closePair(pair);
          },
          end() {
            closePair(pair);
          },
          error() {
            closePair(pair);
          },
        },
      } as any),
    ]);
    pair.clientSock = cSock;
    pair.sessSock = sSock;
    activePairs.add(pair);
    if (pair.c2s.length > 0) flushBufList(sSock, pair.c2s);
    if (pair.s2c.length > 0) flushBufList(cSock, pair.s2c);
  }

  // Listener accept handlers
  let inFlightAccepts = 0;
  const pendingClients = new WeakMap<any, { pair?: RelayPair; initBuf?: Buffer }>();

  const listenerSocketHandlers =
    mode === "fd-prestart"
      ? {
          open(sock: any) {
            inFlightAccepts++;
            const fd = sock.fd;
            const deadline = performance.now() + 2000;
            const tryPeek = () => {
              const r = fp.peekOnce(fd);
              if (r.status === "again") {
                if (performance.now() < deadline) {
                  setTimeout(tryPeek, 1);
                  return;
                }
                sock.close();
                inFlightAccepts--;
                return;
              }
              if (r.status === "eof") {
                sock.close();
                inFlightAccepts--;
                return;
              }
              const crlf = Buffer.from(r.data).indexOf("\r\n");
              if (crlf < 0 && r.data.byteLength < 2048 && performance.now() < deadline) {
                setTimeout(tryPeek, 1);
                return;
              }
              const line = dec.decode(crlf >= 0 ? r.data.subarray(0, crlf) : r.data);
              const fields = line.split(" ");
              const reqPath = fields[1] ?? "";
              if (!reqPath.startsWith("/s/")) {
                sock.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
                sock.end();
                inFlightAccepts--;
                return;
              }
              const sid = reqPath.slice("/s/".length);
              const ctlFd = ctls.get(sid);
              if (ctlFd === undefined) {
                sock.close();
                inFlightAccepts--;
                return;
              }
              try {
                const dupFd = fp.dupFd(fd);
                sock.close();
                fp.sendFds(ctlFd, new Uint8Array([1]), [dupFd]);
                fp.closeFd(dupFd);
              } catch {
                try {
                  sock.close();
                } catch {}
              }
              inFlightAccepts--;
            };
            tryPeek();
          },
          data() {},
          close() {},
          error() {},
        }
      : {
          open(sock: any) {
            pendingClients.set(sock, {});
          },
          data(sock: any, chunk: Uint8Array) {
            const meta = pendingClients.get(sock);
            if (!meta) return;
            if (meta.pair) {
              forwardTo(meta.pair, "sess", chunk);
              return;
            }
            meta.initBuf = meta.initBuf ? Buffer.concat([meta.initBuf, chunk]) : Buffer.from(chunk);
            const crlf = meta.initBuf.indexOf("\r\n");
            if (crlf < 0) return;
            const line = meta.initBuf.subarray(0, crlf).toString("latin1");
            const reqPath = line.split(" ")[1] ?? "";
            if (!reqPath.startsWith("/s/")) {
              sock.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
              sock.end();
              pendingClients.delete(sock);
              return;
            }
            const sid = reqPath.slice("/s/".length);
            const firstBytes = meta.initBuf;
            meta.initBuf = undefined;
            const pair: RelayPair = {
              id: sid,
              clientSock: sock,
              sessSock: null,
              c2s: [firstBytes],
              s2c: [],
              closed: false,
            };
            meta.pair = pair;
            activePairs.add(pair);
            Bun.connect({
              unix: path.join(dir, `${sid}.data`),
              socket: {
                open(sSock) {
                  if (pair.closed) {
                    sSock.close();
                    return;
                  }
                  pair.sessSock = sSock;
                  if (!pausedForHandoff) flushBufList(sSock, pair.c2s);
                },
                data(_s, d) {
                  forwardTo(pair, "client", d);
                },
                drain(s) {
                  if (!pausedForHandoff) flushBufList(s, pair.c2s);
                },
                close() {
                  closePair(pair);
                },
                end() {
                  closePair(pair);
                },
                error() {
                  closePair(pair);
                },
              },
            }).catch(() => closePair(pair));
          },
          drain(sock: any) {
            const meta = pendingClients.get(sock);
            if (meta?.pair && !pausedForHandoff) flushBufList(sock, meta.pair.s2c);
          },
          close(sock: any) {
            const meta = pendingClients.get(sock);
            if (meta?.pair) closePair(meta.pair);
            pendingClients.delete(sock);
          },
          end(sock: any) {
            const meta = pendingClients.get(sock);
            if (meta?.pair) closePair(meta.pair);
            pendingClients.delete(sock);
          },
          error(sock: any) {
            const meta = pendingClients.get(sock);
            if (meta?.pair) closePair(meta.pair);
            pendingClients.delete(sock);
          },
        };

  let listener: any;
  let handoffMs = 0;
  let transferredPairs = 0;

  if (handoffFrom) {
    const tHandoff = performance.now();
    const hfd = fp.connectUnix(handoffFrom);
    fp.writeAll(hfd, enc.encode("TAKEOVER\n"));

    // Msg 1: listener fd + header
    const msg1 = recvFdsSync(fp, hfd, 4);
    if (msg1.fds.length !== 1) {
      throw new Error(`expected 1 listener fd, got ${msg1.fds.length}`);
    }
    const hdr = JSON.parse(dec.decode(msg1.payload)) as { pairs: number };
    const lnFd = msg1.fds[0]!;
    fp.setNonblock(lnFd, true);
    listener = Bun.listen({
      fd: lnFd,
      pauseOnConnect: mode === "fd-prestart",
      socket: listenerSocketHandlers,
    } as any);

    // Receive batched (clientFd, sessFd) pairs (clientfd-prestart)
    let remaining = hdr.pairs;
    const adoptPromises: Promise<void>[] = [];
    while (remaining > 0) {
      const batchMsg = recvFdsSync(fp, hfd, 64);
      const metas = JSON.parse(dec.decode(batchMsg.payload)) as PairMeta[];
      if (batchMsg.fds.length !== metas.length * 2) {
        throw new Error(`fd count mismatch: got ${batchMsg.fds.length}, want ${metas.length * 2}`);
      }
      for (let i = 0; i < metas.length; i++) {
        const bm = metas[i]!;
        const c2s = bm.c2s ? Buffer.from(bm.c2s, "base64") : undefined;
        const s2c = bm.s2c ? Buffer.from(bm.s2c, "base64") : undefined;
        adoptPromises.push(adoptRelayPair(bm.id, batchMsg.fds[i * 2]!, batchMsg.fds[i * 2 + 1]!, c2s, s2c));
        transferredPairs++;
      }
      remaining -= metas.length;
    }
    await Promise.all(adoptPromises);

    // Final ACK so predecessor can close its copies and exit
    fp.writeAll(hfd, enc.encode("ACK\n"));
    fp.closeFd(hfd);
    handoffMs = +(performance.now() - tHandoff).toFixed(2);
  } else {
    listener = Bun.listen({
      hostname: "127.0.0.1",
      port,
      pauseOnConnect: mode === "fd-prestart",
      socket: listenerSocketHandlers,
    } as any);
  }

  // Start dedicated worker listening on handoff-<epoch>.sock for future successor TAKEOVER
  const myHandoffSock = path.join(dir, `handoff-${epoch}.sock`);
  const handoffWorker = new Worker(new URL("./ctl-worker.ts", import.meta.url).href);
  await new Promise<void>((resolve) => {
    handoffWorker.onmessage = async (ev: MessageEvent) => {
      const m = ev.data;
      if (m.type === "handoff_ready") {
        resolve();
        return;
      }
      if (m.type === "takeover") {
        const connFd: number = m.connFd;
        const listenFd: number = m.listenFd;

        // 1. Dup listener fd BEFORE stopping our listener
        const lnDup = fp.dupFd(listener.fd);
        listener.stop(false); // stop accepting without closing active sockets!

        // Wait for any in-flight fd-prestart peeks
        while (inFlightAccepts > 0) {
          await Bun.sleep(1);
        }

        // 2. Quiesce active pairs (clientfd-prestart)
        const pairsToSend: Array<{ pair: RelayPair; cDup: number; sDup: number }> = [];
        if (mode === "clientfd-prestart") {
          pausedForHandoff = true;
          for (const p of activePairs) {
            if (p.closed || !p.clientSock || !p.sessSock) continue;
            try {
              p.clientSock.pause();
            } catch {}
            try {
              p.sessSock.pause();
            } catch {}
          }
          // Yield one tick so any queued microtask/data finishes buffering
          await new Promise<void>((r) => setImmediate(r));
          for (const p of activePairs) {
            if (p.closed || !p.clientSock || !p.sessSock) continue;
            flushBufList(p.sessSock, p.c2s);
            flushBufList(p.clientSock, p.s2c);
            const cDup = fp.dupFd(p.clientSock.fd);
            const sDup = fp.dupFd(p.sessSock.fd);
            pairsToSend.push({ pair: p, cDup, sDup });
          }
        }

        // 3. Send listener fd + header
        const hdr = enc.encode(JSON.stringify({ pairs: pairsToSend.length }));
        sendFdsSync(fp, connFd, hdr, [lnDup]);

        // 4. Send client+session fd pairs in batches of 16 (32 fds/msg)
        const batchSize = 16;
        for (let i = 0; i < pairsToSend.length; i += batchSize) {
          const chunk = pairsToSend.slice(i, i + batchSize);
          const metas: PairMeta[] = [];
          const fds: number[] = [];
          for (const item of chunk) {
            const pm: PairMeta = { id: item.pair.id };
            if (item.pair.c2s.length > 0) pm.c2s = Buffer.concat(item.pair.c2s).toString("base64");
            if (item.pair.s2c.length > 0) pm.s2c = Buffer.concat(item.pair.s2c).toString("base64");
            metas.push(pm);
            fds.push(item.cDup, item.sDup);
          }
          sendFdsSync(fp, connFd, enc.encode(JSON.stringify(metas)), fds);
        }

        // 5. Wait for final ACK\n from successor, then close our copies and exit 0
        try {
          fp.readExact(connFd, 4, 10000);
        } catch {}
        fp.closeFd(connFd);
        fp.closeFd(listenFd);
        try {
          unlinkSync(myHandoffSock);
        } catch {}
        fp.closeFd(lnDup);
        for (const item of pairsToSend) {
          fp.closeFd(item.cDup);
          fp.closeFd(item.sDup);
        }
        for (const cfd of ctls.values()) fp.closeFd(cfd);
        process.exit(0);
      }
    };
    handoffWorker.postMessage({ role: "agent-handoff", backend, handoffPath: myHandoffSock });
  });

  const totalMs = +(performance.now() - t0).toFixed(2);
  console.log(
    JSON.stringify({
      event: "ready",
      version,
      mode,
      backend,
      epoch,
      pid: process.pid,
      handoffSock: myHandoffSock,
      adoptOnlyMs,
      handoffMs,
      totalMs,
      transferredPairs,
      sessions: hellos,
      lost,
    }),
  );
}
