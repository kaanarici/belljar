// SPDX-License-Identifier: Apache-2.0
// Test owner: adopts client fds arriving on fd 3 and answers with its pid and a heap counter.
import { adoptFd, loadFdPass } from "../../src/fdpass.ts";

const fp = await loadFdPass();
let counter = 0;
const keep: unknown[] = [];
setInterval(() => {
  const msg = fp.recv(3, 16, 0);
  if (!msg) return;
  if (msg.payload.byteLength === 0) process.exit(0);
  for (const fd of msg.fds) {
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
