// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VsockEgressListener } from "../src/vsock-protocol.ts";

describe("VsockEgressListener large-response drain and seal teardown", () => {
  test("delivers a full 2 MiB Connection: close payload to a throttled guest socket without truncation", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "belljar-vsock-drain-"));
    const payloadSize = 2 * 1024 * 1024;
    const payload = Buffer.alloc(payloadSize);
    for (let i = 0; i < payloadSize; i++) payload[i] = (i * 31 + 17) & 0xff;
    const expectedSha = createHash("sha256").update(payload).digest("hex");

    // Fast local broker that immediately writes 2 MiB and closes (Connection: close).
    const broker = net.createServer((sock) => {
      sock.once("data", () => {
        sock.end(payload);
      });
    });
    broker.listen(0, "127.0.0.1");
    await once(broker, "listening");
    const port = (broker.address() as net.AddressInfo).port;
    const basePath = join(workDir, "vsock");
    const listener = await VsockEgressListener.start(basePath, port);
    listener.allowEgress();

    try {
      const guest = net.connect(listener.udsPath);
      await once(guest, "connect");
      // Pause guest reads for 80ms so brokerSocket finishes and closes while guestSocket still has buffered bytes.
      guest.pause();
      guest.write("GET /bundle.js HTTP/1.1\r\nConnection: close\r\n\r\n");

      const chunks: Buffer[] = [];
      const done = new Promise<void>((resolve, reject) => {
        guest.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          // Throttle reads in small intervals to force backpressure through the UDS pipe.
          guest.pause();
          setTimeout(() => guest.resume(), 1);
        });
        guest.once("end", () => resolve());
        guest.once("error", reject);
      });

      await new Promise((resolve) => setTimeout(resolve, 80));
      guest.resume();
      await done;

      const received = Buffer.concat(chunks);
      expect(received.byteLength).toBe(payloadSize);
      expect(createHash("sha256").update(received).digest("hex")).toBe(expectedSha);
      expect(listener.stats.acceptedConnections).toBe(1);
    } finally {
      await listener.close();
      await new Promise<void>((resolve) => broker.close(() => resolve()));
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("seal() still destroys active sockets immediately", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "belljar-vsock-seal-"));
    let brokerClosed = false;
    let resolveConnected: () => void = () => {};
    const brokerConnected = new Promise<void>((resolve) => {
      resolveConnected = resolve;
    });
    const broker = net.createServer((sock) => {
      resolveConnected();
      sock.once("close", () => {
        brokerClosed = true;
      });
    });
    broker.listen(0, "127.0.0.1");
    await once(broker, "listening");
    const port = (broker.address() as net.AddressInfo).port;
    const basePath = join(workDir, "vsock");
    const listener = await VsockEgressListener.start(basePath, port);
    listener.allowEgress();

    try {
      const guest = net.connect(listener.udsPath);
      await once(guest, "connect");
      await brokerConnected;
      const guestClosed = once(guest, "close");
      listener.seal();
      await guestClosed;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(brokerClosed).toBe(true);
    } finally {
      await listener.close();
      await new Promise<void>((resolve) => broker.close(() => resolve()));
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
