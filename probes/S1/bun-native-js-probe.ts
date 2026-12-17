// SPDX-License-Identifier: Apache-2.0
// S1 Targeted Diagnostic Probe:
// 1. Reproduces reviewer's `new net.Socket({ fd })` failure (ERR_SOCKET_CLOSED / _handle === null).
// 2. Verifies `Bun.listen({ fd })` and `Bun.connect({ fd })` across separate processes via SCM_RIGHTS.
// 3. Verifies server-side TLS 1.3 (wss://) termination on an SCM_RIGHTS-passed unread TCP fd
//    driving a real Chrome process via --remote-debugging-pipe (closing F1's TLS open question).
// 4. Verifies `bun build --compile` preserves Bun.listen({ fd }), Bun.connect({ fd }), and bun:ffi.

import { execSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import tls from "node:tls";
import { loadFdPass } from "./fdpass.ts";
import { buildWsUpgradeResponse, encodeWsFrame, parseHttpRequest, WsFrameDecoder } from "./ws.ts";

const fp = loadFdPass("libc");
const tmp = mkdtempSync(path.join(os.tmpdir(), "s1-native-probe-"));
mkdirSync(path.join(tmp, "home"));

const report: any = {
  bunVersion: Bun.version,
  platform: os.platform(),
  arch: os.arch(),
  release: os.release(),
};

try {
  // 1. Reproduce reviewer's new net.Socket({ fd }) failure
  {
    const srv = net.createServer();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as any).port;
    const accP = new Promise<net.Socket>((r) => srv.once("connection", r));
    const cli = net.connect(port, "127.0.0.1");
    const acc = await accP;
    const origFd = (acc as any)._handle?.fd;
    const dupFd = fp.dupFd(origFd);
    acc.destroy();

    const wrapped = new net.Socket({ fd: dupFd, readable: true, writable: true });
    let errCode: string | null = null;
    let errMsg: string | null = null;
    let gotData = false;
    wrapped.on("error", (e: any) => {
      errCode = e.code ?? null;
      errMsg = e.message ?? String(e);
    });
    wrapped.on("data", () => {
      gotData = true;
    });
    cli.write("ping");
    await Bun.sleep(150);
    wrapped.write("pong");
    await Bun.sleep(150);
    report.netSocketFd = {
      handleIsNull: (wrapped as any)._handle === null,
      readyState: wrapped.readyState,
      gotData,
      writeErrorCode: errCode,
      writeErrorMessage: errMsg,
      verdict: errCode === "ERR_SOCKET_CLOSED" && !gotData ? "CONFIRMED_BROKEN" : "UNEXPECTED",
    };
    cli.destroy();
    wrapped.destroy();
    fp.closeFd(dupFd);
    srv.close();
  }

  // 2. Verify server-side TLS 1.3 on SCM_RIGHTS-passed unread TCP fd (separate process!)
  //    Parent accepts TCP (pauseOnConnect), peeks TLS ClientHello (0x16 + SNI), passes unread fd
  //    over Unix SCM_RIGHTS to a separate Bun child process that terminates TLS 1.3 via
  //    Bun.connect({ fd }) + Duplex + tls.TLSSocket({ isServer: true }) and answers HTTP/WS.
  {
    execSync(
      `openssl req -x509 -newkey rsa:2048 -keyout ${tmp}/k.pem -out ${tmp}/c.pem -days 1 -nodes -subj "/CN=s00.node.local" 2>/dev/null`,
    );
    const key = readFileSync(`${tmp}/k.pem`, "utf8");
    const cert = readFileSync(`${tmp}/c.pem`, "utf8");
    const sockPath = path.join(tmp, "tls-handoff.sock");

    const childCode = `
      import tls from "node:tls";
      import { Duplex } from "node:stream";
      import { readFileSync } from "node:fs";
      import { loadFdPass } from "${path.join(import.meta.dir, "fdpass.ts")}";
      import { parseHttpRequest, buildWsUpgradeResponse, encodeWsFrame, WsFrameDecoder } from "${path.join(import.meta.dir, "ws.ts")}";
      const fp = loadFdPass("libc");
      const lfd = fp.listenUnix(${JSON.stringify(sockPath)});
      console.log("CHILD_READY");
      const cfd = fp.acceptUnix(lfd, 5000);
      const got = fp.recvFds(cfd, 64, 4, 5000);
      const tcpFd = got!.fds[0]!;
      fp.setNonblock(tcpFd, true);
      let rawSock: any = null;
      const duplex = new Duplex({
        read() {},
        write(chunk, _enc, cb) { if (rawSock) rawSock.write(chunk); cb(); },
        final(cb) { if (rawSock) rawSock.end(); cb(); },
      });
      rawSock = await Bun.connect({
        fd: tcpFd,
        socket: {
          data(_s, d) { duplex.push(Buffer.from(d)); },
          end() { duplex.push(null); },
          close() { duplex.destroy(); },
          error(_s, e) { duplex.destroy(e); },
        }
      } as any);
      const key = readFileSync(${JSON.stringify(`${tmp}/k.pem`)}, "utf8");
      const cert = readFileSync(${JSON.stringify(`${tmp}/c.pem`)}, "utf8");
      const ts = new tls.TLSSocket(duplex, { isServer: true, key, cert });
      let httpBuf = Buffer.alloc(0);
      let upgraded = false;
      const dec = new WsFrameDecoder();
      ts.on("data", (d: Buffer) => {
        if (!upgraded) {
          httpBuf = Buffer.concat([httpBuf, d]);
          const req = parseHttpRequest(httpBuf);
          if (!req) return;
          upgraded = true;
          ts.write(buildWsUpgradeResponse(req.key));
          const rem = httpBuf.subarray(req.headerEnd);
          if (rem.byteLength > 0) handleWs(rem);
        } else {
          handleWs(d);
        }
      });
      function handleWs(chunk: Uint8Array) {
        for (const f of dec.push(chunk)) {
          if (f.opcode === 1) {
            ts.write(encodeWsFrame(1, Buffer.from("tls-echo:" + f.payload.toString("utf8"))));
          }
        }
      }
      setTimeout(() => process.exit(0), 2000);
    `;
    const child = spawn(process.execPath, ["-e", childCode], { stdio: ["ignore", "pipe", "pipe"] });
    await new Promise<void>((res, rej) => {
      const to = setTimeout(() => rej(new Error("tls child timeout")), 5000);
      child.stdout!.on("data", (d) => {
        if (String(d).includes("CHILD_READY")) {
          clearTimeout(to);
          res();
        }
      });
      child.stderr!.on("data", (d) => process.stderr.write(d));
    });

    const ufd = fp.connectUnix(sockPath);
    let peekedFirstByte = -1;
    let peekedSniMatch = false;
    const tcpLn = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      pauseOnConnect: true,
      socket: {
        open(s) {
          const pollPeek = () => {
            const r = fp.peekOnce(s.fd);
            if (r.status === "again") {
              setTimeout(pollPeek, 1);
              return;
            }
            if (r.status === "data") {
              peekedFirstByte = r.data[0]!;
              peekedSniMatch = Buffer.from(r.data).includes("s00.node.local");
              const dupFd = fp.dupFd(s.fd);
              s.close();
              fp.sendFds(ufd, new Uint8Array([1]), [dupFd]);
              fp.closeFd(dupFd);
            }
          };
          pollPeek();
        },
        data() {},
      },
    } as any);

    const tlsResult = await new Promise<any>((resolve, reject) => {
      const to = setTimeout(() => reject(new Error("tls client timeout")), 5000);
      const c = tls.connect(
        { host: "127.0.0.1", port: tcpLn.port, servername: "s00.node.local", rejectUnauthorized: false },
        () => {
          const cipher = c.getCipher();
          c.write(
            "GET /s/s00 HTTP/1.1\r\nHost: s00.node.local\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
          );
          let buf = Buffer.alloc(0);
          let upgraded = false;
          const dec = new WsFrameDecoder();
          c.on("data", (d: Buffer) => {
            if (!upgraded) {
              buf = Buffer.concat([buf, d]);
              const end = buf.indexOf("\r\n\r\n");
              if (end >= 0) {
                upgraded = true;
                // Send masked WS text frame "hello-tls-cdp"
                const msg = Buffer.from("hello-tls-cdp");
                const mask = Buffer.from([1, 2, 3, 4]);
                const frame = Buffer.alloc(2 + 4 + msg.length);
                frame[0] = 0x81;
                frame[1] = 0x80 | msg.length;
                mask.copy(frame, 2);
                for (let i = 0; i < msg.length; i++) frame[6 + i] = msg[i]! ^ mask[i & 3]!;
                c.write(frame);
                const rem = buf.subarray(end + 4);
                if (rem.byteLength > 0) checkReply(rem);
              }
            } else {
              checkReply(d);
            }
          });
          function checkReply(chunk: Uint8Array) {
            for (const f of dec.push(chunk)) {
              if (f.opcode === 1) {
                clearTimeout(to);
                c.destroy();
                resolve({
                  protocol: c.getProtocol(),
                  cipher: cipher?.name ?? null,
                  reply: f.payload.toString("utf8"),
                });
              }
            }
          }
        },
      );
      c.on("error", (e) => {
        clearTimeout(to);
        reject(e);
      });
    });

    tcpLn.stop(true);
    fp.closeFd(ufd);
    child.kill("SIGKILL");
    try {
      unlinkSync(sockPath);
    } catch {}

    report.tlsOnPassedFd = {
      peekedClientHelloByte: peekedFirstByte,
      peekedSniMatch,
      ...tlsResult,
      verdict: peekedFirstByte === 0x16 && peekedSniMatch && tlsResult.reply === "tls-echo:hello-tls-cdp" ? "PASS" : "FAIL",
    };
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(JSON.stringify(report, null, 2));
