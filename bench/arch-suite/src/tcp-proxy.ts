// SPDX-License-Identifier: Apache-2.0
import { createServer, type Server, Socket } from "node:net";

export type ProxyFaultMode = "pass" | "blackhole" | "reset";

export interface TcpProxyStats {
  readonly txBytes: number;
  readonly rxBytes: number;
  readonly totalConnections: number;
  readonly activeConnections: number;
  readonly mode: ProxyFaultMode;
}

/**
 * Transparent local TCP proxy for wire-byte metering and real local network partition injection.
 * - `pass`: forwards traffic transparently while counting exact TX/RX bytes.
 * - `blackhole`: pauses all sockets and stops forwarding without sending TCP RST (silent drop).
 * - `reset`: destroys all active sockets and immediately resets incoming connections.
 */
export class TcpFaultProxy {
  private readonly server: Server;
  private readonly pairs = new Set<{ client: Socket; upstream: Socket }>();
  private mode: ProxyFaultMode = "pass";
  private txBytes = 0;
  private rxBytes = 0;
  private totalConnections = 0;
  private listenPort = 0;

  constructor(
    private readonly targetHost: string,
    private readonly targetPort: number,
  ) {
    this.server = createServer((client) => this.handleClient(client));
  }

  async start(): Promise<{ host: string; port: number; origin: string }> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        const addr = this.server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("TcpFaultProxy failed to bind ephemeral port"));
          return;
        }
        this.listenPort = addr.port;
        resolve();
      });
    });
    return { host: "127.0.0.1", port: this.listenPort, origin: `http://127.0.0.1:${this.listenPort}` };
  }

  get port(): number {
    return this.listenPort;
  }

  get origin(): string {
    return `http://127.0.0.1:${this.listenPort}`;
  }

  setMode(next: ProxyFaultMode): void {
    this.mode = next;
    if (next === "reset") {
      for (const pair of [...this.pairs]) {
        pair.client.destroy();
        pair.upstream.destroy();
      }
      this.pairs.clear();
    } else if (next === "blackhole") {
      for (const pair of this.pairs) {
        pair.client.pause();
        pair.upstream.pause();
      }
    } else if (next === "pass") {
      for (const pair of this.pairs) {
        if (!pair.client.destroyed) pair.client.resume();
        if (!pair.upstream.destroyed) pair.upstream.resume();
      }
    }
  }

  getStats(): TcpProxyStats {
    return {
      txBytes: this.txBytes,
      rxBytes: this.rxBytes,
      totalConnections: this.totalConnections,
      activeConnections: this.pairs.size,
      mode: this.mode,
    };
  }

  private handleClient(client: Socket): void {
    this.totalConnections += 1;
    if (this.mode === "reset") {
      client.destroy();
      return;
    }
    if (this.mode === "blackhole") {
      // Accept the TCP handshake and silently swallow/pause all data so caller hits timeout.
      const dummy = new Socket();
      const pair = { client, upstream: dummy };
      this.pairs.add(pair);
      client.pause();
      client.once("close", () => this.pairs.delete(pair));
      client.once("error", () => this.pairs.delete(pair));
      return;
    }

    const upstream = new Socket();
    const pair = { client, upstream };
    this.pairs.add(pair);

    const cleanup = () => {
      this.pairs.delete(pair);
      if (!client.destroyed) client.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };

    client.on("data", (chunk: Buffer) => {
      if (this.mode !== "pass") return;
      this.txBytes += chunk.byteLength;
      if (!upstream.destroyed) {
        if (!upstream.write(chunk)) client.pause();
      }
    });
    upstream.on("drain", () => {
      if (this.mode === "pass" && !client.destroyed) client.resume();
    });

    upstream.on("data", (chunk: Buffer) => {
      if (this.mode !== "pass") return;
      this.rxBytes += chunk.byteLength;
      if (!client.destroyed) {
        if (!client.write(chunk)) upstream.pause();
      }
    });
    client.on("drain", () => {
      if (this.mode === "pass" && !upstream.destroyed) upstream.resume();
    });

    client.on("end", () => {
      if (!upstream.destroyed) upstream.end();
    });
    upstream.on("end", () => {
      if (!client.destroyed) client.end();
    });
    client.on("error", cleanup);
    upstream.on("error", cleanup);
    client.on("close", cleanup);
    upstream.on("close", cleanup);

    upstream.connect(this.targetPort, this.targetHost);
  }

  async close(): Promise<void> {
    this.setMode("reset");
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }
}
