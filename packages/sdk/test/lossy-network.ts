// SPDX-License-Identifier: Apache-2.0
// A stretch of network between a client and a server. It cuts the connection where a test says so.
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface Asked {
  /** Such as `POST /v1/leases` or `DELETE /v1/leases/:id`. */
  readonly route: string;
  readonly key?: string;
  readonly body: string;
}
/**
 * `request`: the server never hears of it. `reply`: the server did it, and nobody is told. `crash`: that, and
 * nobody listens there any more.
 */
export type Loss = "request" | "reply" | "crash" | undefined;

export class LossyNetwork {
  readonly asked: Asked[] = [];
  lose: (asked: Asked) => Loss = () => undefined;
  /** The server did it, and the client has not heard yet. */
  onAnswer: (asked: Asked) => void = () => {};
  #server?: http.Server;
  #port = 0;

  constructor(private readonly to: string) {}
  #listener(): http.Server {
    return http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      const [path = ""] = (req.url ?? "").split("?");
      const asked = {
        route: `${req.method} ${path.replace(/leases\/[^/]+/, "leases/:id")}`,
        key: req.headers["idempotency-key"] as string | undefined,
        body: body.toString(),
      };
      this.asked.push(asked);
      const loss = this.lose(asked);
      if (loss === "request") return void req.socket.destroy();
      const headers = Object.entries(req.headers).filter(([name]) => !/^(host|connection)$/.test(name));
      const answer = await fetch(`${this.to}${req.url}`, {
        method: req.method,
        headers: headers as [string, string][],
        body: body.length ? body : undefined,
      }).catch(() => undefined);
      // The server went away before it answered.
      if (!answer) return void req.socket.destroy();
      const reply = Buffer.from(await answer.arrayBuffer());
      this.onAnswer(asked);
      if (loss === "crash") return void this.down();
      if (loss === "reply") return void req.socket.destroy();
      res.writeHead(answer.status, Object.fromEntries(answer.headers)).end(reply);
    });
  }
  async up(): Promise<string> {
    const server = this.#listener();
    this.#server = server;
    server.listen(this.#port, "127.0.0.1");
    await once(server, "listening");
    this.#port = (server.address() as AddressInfo).port;
    return `http://127.0.0.1:${this.#port}`;
  }
  /** Nobody answers at this address until it is `up` again. */
  async down(): Promise<void> {
    this.#server?.close();
    this.#server?.closeAllConnections();
    this.#server = undefined;
  }
  times = (route: string): number => this.asked.filter((one) => one.route === route).length;
}
