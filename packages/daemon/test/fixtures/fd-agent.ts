// SPDX-License-Identifier: Apache-2.0
// Test agent: accepts TCP with unread bytes and passes each socket to the owner on fd 3, keeping no copy.
import { loadFdPass } from "../../src/fdpass.ts";

const fp = await loadFdPass();
const listener = Bun.listen({
  hostname: "127.0.0.1",
  port: 0,
  socket: {
    open(sock) {
      const fd = fp.dup((sock as unknown as { fd: number }).fd);
      sock.close();
      fp.send(3, new TextEncoder().encode("c"), [fd]);
      // A queued SCM_RIGHTS message alone cannot keep the TCP receive side alive on Darwin.
      if (!fp.recv(3, 1, 1_000)?.payload.length) throw new Error("owner did not receive fd");
      fp.close(fd);
      fp.send(3, new Uint8Array([1]));
    },
    data() {},
  },
});
console.log(JSON.stringify({ port: listener.port, pid: process.pid }));
