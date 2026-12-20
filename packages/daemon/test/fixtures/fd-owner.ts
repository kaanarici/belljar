// SPDX-License-Identifier: Apache-2.0
// Test owner: adopts client fds arriving on fd 3 and answers with its pid and a heap counter.
import { adoptFd, loadFdPass } from "../../src/fdpass.ts";

const fp = await loadFdPass();
let counter = 0;
const keep: unknown[] = [];
const poll = setInterval(() => {
  const msg = fp.recv(3, 16, 0);
  if (!msg) return;
  // Losing the agent ends the control channel only. The adopted client still owns the session.
  if (msg.payload.byteLength === 0) return clearInterval(poll);
  for (const fd of msg.fds) {
    fp.send(3, new Uint8Array([1]));
    if (!fp.recv(3, 1, 1_000)?.payload.length) throw new Error("agent did not release fd");
    keep.push(
      adoptFd({
        fd,
        socket: {
          open: (s) => void s.write(`${process.pid}:${counter}:adopted\n`),
          data: (s, buf) => void s.write(`${process.pid}:${++counter}:${buf.toString()}\n`),
        },
      }),
    );
  }
}, 5);
console.log(JSON.stringify({ pid: process.pid }));
