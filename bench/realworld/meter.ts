// SPDX-License-Identifier: Apache-2.0
import { subscribe } from "node:diagnostics_channel";
import { writeFileSync } from "node:fs";
import { ClientRequest } from "node:http";
import net, { type Socket } from "node:net";
import { join } from "node:path";
import { isLoopbackHost } from "@belljar/contracts";

const sockets = new Set<Socket>();
function flush() {
  let received = 0;
  let sent = 0;
  for (const socket of sockets) {
    received += socket.bytesRead;
    sent += socket.bytesWritten;
  }
  writeFileSync(
    join(process.env.HOME ?? "", "traffic.json"),
    JSON.stringify({ received, sent, sockets: sockets.size }),
  );
}

if (process.argv[2] === "fetch") {
  subscribe("http.client.request.start", (event) => {
    if (event && typeof event === "object" && "request" in event && event.request instanceof ClientRequest) {
      const request = event.request;
      if (request.socket) sockets.add(request.socket);
      else request.once("socket", (s) => sockets.add(s));
    }
  });
  process.on("exit", flush);
}
// Not `daemon status` or `daemon stop`.
if (process.argv[2] === "daemon" && process.argv[3]?.startsWith("--")) {
  // Bun lacks a net.client.socket diagnostic event. Observe the broker's TCP dials,
  // preserving the original arguments, socket, listeners and egress decisions.
  net.connect = new Proxy(net.connect, {
    apply(dial, receiver, args) {
      const socket: Socket = Reflect.apply(dial, receiver, args);
      socket.once("connect", () => {
        if (socket.remoteAddress && !isLoopbackHost(socket.remoteAddress)) {
          sockets.add(socket);
          socket.once("close", flush);
        }
      });
      return socket;
    },
  });
  process.on("exit", flush);
}
