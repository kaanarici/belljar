// SPDX-License-Identifier: Apache-2.0
// Dedicated Bun Worker for non-blocking poll/recvmsg on Unix control & handoff sockets.
// Shares the same OS fd table with the main Bun thread, so received fds are directly adoptable
// via Bun.connect({ fd }) / Bun.listen({ fd }) without ever letting uSockets read() strip SCM_RIGHTS.
import { loadFdPass, type BackendKind } from "./fdpass.ts";

declare var self: Worker;

const enc = new TextEncoder();
const dec = new TextDecoder();

self.onmessage = (ev: MessageEvent) => {
  const msg = ev.data;
  if (msg.role === "session-ctl") {
    runSessionCtl(msg);
  } else if (msg.role === "agent-handoff") {
    runAgentHandoff(msg);
  }
};

function runSessionCtl(cfg: {
  backend: BackendKind;
  ctlPath: string;
  id: string;
  pid: number;
  chromePid: number;
  started: number;
  statsSab: SharedArrayBuffer;
}) {
  const fp = loadFdPass(cfg.backend);
  const stats = new Int32Array(cfg.statsSab); // [0]=hasClient, [1]=clientsSeen
  const listenFd = fp.listenUnix(cfg.ctlPath);
  self.postMessage({ type: "ctl_ready" });

  // Track accepted agent control connections
  const conns = new Map<number, { greeted: boolean }>();

  for (;;) {
    const fds = [listenFd, ...conns.keys()];
    const readyIdx = fp.pollMany(fds, 100);
    for (const idx of readyIdx) {
      const fd = fds[idx]!;
      if (fd === listenFd) {
        const cfd = fp.acceptUnix(listenFd, 0);
        if (cfd >= 0) {
          conns.set(cfd, { greeted: false });
        }
        continue;
      }
      const st = conns.get(fd);
      if (!st) continue;
      const got = fp.recvFds(fd, 4096, 8, 0);
      if (!got) {
        fp.closeFd(fd);
        conns.delete(fd);
        continue;
      }
      if (!st.greeted) {
        st.greeted = true;
        const hello = JSON.stringify({
          id: cfg.id,
          pid: cfg.pid,
          chromePid: cfg.chromePid,
          started: cfg.started,
          client: Atomics.load(stats, 0) !== 0,
          clientsSeen: Atomics.load(stats, 1),
        });
        try {
          fp.writeAll(fd, enc.encode(hello + "\n"));
        } catch {
          fp.closeFd(fd);
          conns.delete(fd);
          continue;
        }
      }
      if (got.fds.length > 0) {
        for (const cfd of got.fds) {
          self.postMessage({ type: "client_fd", fd: cfd });
        }
      }
    }
  }
}

function runAgentHandoff(cfg: { backend: BackendKind; handoffPath: string }) {
  const fp = loadFdPass(cfg.backend);
  const listenFd = fp.listenUnix(cfg.handoffPath);
  self.postMessage({ type: "handoff_ready", listenFd });

  for (;;) {
    const cfd = fp.acceptUnix(listenFd, 200);
    if (cfd < 0) continue;
    const got = fp.recvFds(cfd, 128, 4, 5000);
    if (!got) {
      fp.closeFd(cfd);
      continue;
    }
    const cmd = dec.decode(got.payload).trim();
    if (cmd === "TAKEOVER") {
      self.postMessage({ type: "takeover", connFd: cfd, listenFd });
      return;
    }
    fp.closeFd(cfd);
  }
}
