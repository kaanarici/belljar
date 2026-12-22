// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import dns from "node:dns/promises";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { evaluateTargetPolicy, HostEgressBroker, parseTargetUrl, SecretVault } from "../src/egress.ts";

const seen: http.IncomingHttpHeaders[] = [];
const site = http.createServer((req, res) => {
  seen.push(req.headers);
  res.end("hello");
});
let port = 0;
beforeAll(async () => {
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  port = (site.address() as net.AddressInfo).port;
});
afterAll(() => site.close());

/** What the broker answers to these bytes, until it or the site closes. */
async function say(broker: HostEgressBroker, text: string): Promise<string> {
  const socket = net.connect(broker.port, "127.0.0.1");
  let answer = "";
  socket.on("data", (chunk) => {
    answer += chunk;
  });
  socket.on("error", () => {});
  socket.write(text);
  await once(socket, "close");
  return answer;
}

async function withBroker(
  options: Parameters<typeof HostEgressBroker.start>[0],
  use: (broker: HostEgressBroker) => Promise<void>,
) {
  const broker = await HostEgressBroker.start(options);
  try {
    await use(broker);
  } finally {
    await broker.close();
  }
}

test("an origin named as this machine may not turn out to be another", async () => {
  const lookup = spyOn(dns, "lookup").mockResolvedValue([{ address: "10.0.0.5", family: 4 }] as never);
  try {
    await withBroker({}, async (broker) => {
      broker.bind("lease", 1, { allowLoopbackOrigins: ["http://dev.internal"] });
      const answer = await say(broker, "GET http://dev.internal/ HTTP/1.1\r\nHost: dev.internal\r\n\r\n");
      expect(answer).toContain("ssrf_non_loopback_resolved");
    });
  } finally {
    lookup.mockRestore();
  }
});

test("an allowed https:// origin does not allow http:// on the same port", () => {
  const policy = { allowedOrigins: ["https://shop.test:8443"] };
  const decide = (url: string, isConnect: boolean) => {
    const target = parseTargetUrl(url);
    if (!target) throw new Error(url);
    return evaluateTargetPolicy(target, policy, isConnect).allowed;
  };
  expect(decide("https://shop.test:8443/", false)).toBe(true);
  expect(decide("http://shop.test:8443/", false)).toBe(false);
  // A CONNECT names only host and port.
  expect(decide("https://shop.test:8443/", true)).toBe(true);
  expect(decide("https://shop.test/", true)).toBe(false);
});

test("a login meant for the proxy never reaches the site", async () => {
  await withBroker({}, async (broker) => {
    broker.bind("lease", 1, { allowLoopbackOrigins: [`http://127.0.0.1:${port}`] });
    seen.length = 0;
    const head = [
      `GET http://127.0.0.1:${port}/ HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      "Proxy-Authorization: Basic c2VjcmV0",
      "Proxy-Connection: keep-alive",
      "X-Mine: 1",
      "Connection: close\r\n\r\n",
    ];
    expect(await say(broker, head.join("\r\n"))).toContain("hello");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.["x-mine"]).toBe("1");
    expect(JSON.stringify(seen)).not.toContain("proxy-");
  });
});

test("a tunnel that is not encrypted cannot go where a secret may not", async () => {
  const vault = new SecretVault();
  vault.register("pw", "Tr0ub4dor&3>x", { allowedOrigins: ["https://app.test"] });
  await withBroker({}, async (broker) => {
    const policy = { allowLoopbackOrigins: [`http://127.0.0.1:${port}`] };
    const tunnel = `CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: x\r\n\r\nGET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`;
    broker.bind("open", 1, policy);
    expect(await say(broker, tunnel)).toContain("hello");
    broker.revoke();
    broker.bind("guarded", 2, policy, undefined, vault);
    seen.length = 0;
    expect(await say(broker, tunnel)).not.toContain("hello");
    expect(seen).toEqual([]);
    expect(broker.getReceipts().at(-1)?.blockedReason).toBe("secret_websocket_blocked");
  });
});

test("what is being connected when the proxy changes, or the lease ends, goes nowhere", async () => {
  for (const change of ["rotate", "revoke"] as const) {
    let greeted: () => void = () => {};
    const isGreeted = new Promise<void>((resolve) => {
      greeted = resolve;
    });
    const silent = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", greeted);
    });
    let fallbackUses = 0;
    const fallback = net.createServer((socket) => {
      fallbackUses += 1;
      socket.destroy();
    });
    for (const server of [silent, fallback]) {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
    }
    const at = (server: net.Server) => `127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    const proxy = {
      url: `socks5://${at(silent)}`,
      tier: "isp" as const,
      fallbackProxies: [{ url: `http://${at(fallback)}`, tier: "isp" as const }],
    };
    await withBroker({ upstreamProxy: proxy }, async (broker) => {
      const policy = { allowLoopbackOrigins: [`https://127.0.0.1:${port}`] };
      broker.bind("lease", 1, policy);
      const asked = say(broker, `CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: x\r\n\r\n`);
      await isGreeted;
      if (change === "rotate") broker.rotateProxy(null);
      else {
        broker.revoke();
        broker.bind("next", 2, policy);
      }
      expect(await asked).not.toContain("200");
      await Bun.sleep(30);
      expect(fallbackUses).toBe(0);
      expect(broker.getMeteringStats().proxyFailovers).toBeUndefined();
      if (change === "revoke") expect(broker.getTotalBytes()).toBe(0);
    });
    silent.close();
    fallback.close();
  }
});
