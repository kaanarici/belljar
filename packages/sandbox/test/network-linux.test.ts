// SPDX-License-Identifier: Apache-2.0
// The network card of a machine on a real kernel. A second namespace stands in for the machine, and a third for
// the internet. Needs root: `sudo env "PATH=$PATH" bun test packages/sandbox/test/network-linux.test.ts`.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import dgram from "node:dgram";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Running, run, start } from "../src/host.ts";
import { Slots, slotAt } from "../src/slots.ts";
import { type NetnsTapConfig, TapNetwork } from "../src/tap-network.ts";

const isRoot = process.platform === "linux" && process.getuid?.() === 0;
const SITE = "1.2.3.4";
const TUNNEL_SERVER = "1.2.3.5";
const slot = slotAt(3);
const slotsFrom3 = () => {
  const slots = new Slots();
  for (let i = 0; i < 3; i++) slots.take();
  return slots;
};
let dir = "";
let names: dgram.Socket;
let upstreamDns = "";
const running: Running[] = [];
const sh = (line: string, input?: string) => run(["sh", "-ec", line], input);
const inSite = (line: string) => sh(`ip netns exec bj-site sh -ec '${line}'`);

/** A name server that knows a few names. */
function answer(query: Buffer): Buffer {
  let at = 12;
  const labels: string[] = [];
  for (let size = query[at++] ?? 0; size; size = query[at++] ?? 0) {
    labels.push(query.toString("latin1", at, at + size));
    at += size;
  }
  const known: Record<string, string> = { "site.test": SITE, "other.test": SITE, "inside.test": "10.0.0.1" };
  const address = query.readUInt16BE(at) === 1 ? known[labels.join(".")] : undefined;
  const head = Buffer.from(query.subarray(0, 12));
  head.writeUInt16BE(address ? 0x8180 : 0x8183, 2);
  head.writeUInt16BE(address ? 1 : 0, 6);
  head.writeUInt32BE(0, 8);
  const record = [0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...(address ?? "").split(".").map(Number)];
  return Buffer.concat([head, query.subarray(12, at + 4), Buffer.from(address ? record : [])]);
}

beforeAll(async () => {
  if (!isRoot) return;
  dir = mkdtempSync(join(tmpdir(), "belljar-net-"));
  names = dgram.createSocket("udp4");
  names.on("message", (query, { port, address }) => names.send(answer(query), port, address));
  names.bind(0, "127.0.0.1");
  await once(names, "listening");
  upstreamDns = `127.0.0.1:${names.address().port}`;
  await sh(`ip netns add bj-site
    ip link add bjs0 type veth peer name bjs1 netns bj-site
    ip addr add 1.2.3.1/24 dev bjs0
    ip link set bjs0 up`);
  await inSite(
    `ip addr add ${SITE}/24 dev bjs1; ip addr add ${TUNNEL_SERVER}/24 dev bjs1; ip link set bjs1 up; ip link set lo up`,
  );
  writeFileSync(
    join(dir, "site.ts"),
    `for (const port of [80, 443, 8080]) Bun.serve({ port, hostname: "0.0.0.0", idleTimeout: 0,
       fetch(req, server) {
         const from = server.requestIP(req)?.address;
         if (new URL(req.url).pathname !== "/slow") return new Response("site for " + from);
         return new Response(async function* () { for (;;) { yield "x".repeat(1000); await Bun.sleep(20); } }());
       } });
     Bun.udpSocket({ port: 443, hostname: "0.0.0.0", socket: { data: (s, d, p, a) => void s.send("pong", p, a) } });
     Bun.udpSocket({ port: 53, hostname: "0.0.0.0", socket: { data: (s, d, p, a) => void s.send(d, p, a) } });
     console.log("up");`,
  );
  running.push(start(["ip", "netns", "exec", "bj-site", process.execPath, join(dir, "site.ts")]));
  for (let i = 0; i < 100 && !(await inSite("ss -ltn").catch(() => "")).includes(":8080"); i++)
    await Bun.sleep(50);
}, 30_000);

afterAll(async () => {
  if (!isRoot) return;
  for (const one of running) await one.kill();
  names.close();
  await sh("ip netns del bj-site; ip link del bjs0 2>/dev/null || true");
  rmSync(dir, { recursive: true, force: true });
});

const cards: TapNetwork[] = [];
const guests: Running[] = [];
afterEach(async () => {
  for (const guest of guests.splice(0)) await guest.kill();
  for (const card of cards.splice(0)) await card.close();
  if (isRoot) await sh("ip netns del bj-guest 2>/dev/null || true; rm -rf /etc/netns/bj-guest");
});

/** The card, and a machine that uses it. */
async function machine(config: NetnsTapConfig = {}) {
  const own = mkdtempSync(join(dir, "vm-"));
  const card = new TapNetwork(slotsFrom3(), { upstreamDns, ...config }, { run, start }, own);
  await card.start();
  cards.push(card);
  mkdirSync("/etc/netns/bj-guest", { recursive: true });
  writeFileSync(
    "/etc/netns/bj-guest/resolv.conf",
    `nameserver ${slot.gatewayIp}\noptions timeout:1 attempts:1\n`,
  );
  await sh("ip netns add bj-guest; ip netns exec bj-guest ip tuntap add dev eth0 mode tap");
  guests.push(
    start(["python3", join(import.meta.dir, "tap-relay.py"), "bj-guest", "eth0", slot.netns, slot.tap]),
  );
  await sh(`ip netns exec bj-guest sh -ec 'ip link set lo up; ip link set eth0 address ${slot.guestMac} mtu 1280 up
    ip addr add ${slot.guestIp}/30 dev eth0; ip route add default via ${slot.gatewayIp}'`);
  const guest = (line: string) =>
    run(["ip", "netns", "exec", "bj-guest", "sh", "-c", line]).catch((error) => `failed: ${error.code}`);
  const get = async (url: string) => (await guest(`curl -s -m 2 ${url}`)).trim();
  for (let i = 0; i < 100 && !(await guest(`ip neigh show ${slot.gatewayIp}`)).includes("lladdr"); i++)
    await guest(`ping -c1 -W1 ${slot.gatewayIp} >/dev/null 2>&1; true`);
  return { card, guest, get };
}
const left = () =>
  sh(`ip netns list; ip -o link show; nft list tables; nft list table ip filter 2>/dev/null || true`).then(
    (text) => text.split("\n").filter((line) => /belljar|pvh|pvn/.test(line)),
  );

test.if(isRoot)(
  "lets a machine reach what its lease allows, by name, on the ports of the web",
  async () => {
    const { card, guest, get } = await machine();
    expect(await get("http://site.test/")).toStartWith("failed");
    expect(await get(`http://${SITE}/`)).toStartWith("failed");

    await card.open({ allowPublicInternet: true });
    // No address is open before its name was asked for.
    expect(await get(`http://${SITE}/`)).toStartWith("failed");
    expect(await get("http://site.test/")).toBe("site for 1.2.3.1");
    expect(await get("http://site.test:443/")).toBe("site for 1.2.3.1");
    const udp = `python3 -c "import socket; s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(1)
s.sendto(b'ping', ('%s', %s)); print(s.recv(9).decode())"`;
    const ping = (address: string, port: number) =>
      guest(udp.replace("%s", address).replace("%s", `${port}`));
    expect(await ping(SITE, 443)).toBe("pong\n");

    expect(await get("http://site.test:8080/")).toStartWith("failed");
    expect(await get(`http://${TUNNEL_SERVER}/`)).toStartWith("failed");
    expect(await get("http://inside.test/")).toStartWith("failed");
    expect(await get(`http://${slot.hostIp}/`)).toStartWith("failed");
    expect(await get("http://169.254.169.254/")).toStartWith("failed");
    // Another name server would say addresses nobody checked.
    expect(await ping(SITE, 53)).toStartWith("failed");
  },
  60_000,
);

test.if(isRoot)(
  "names nobody allowed lead nowhere",
  async () => {
    const { card, get } = await machine({ allowIpOnlyDomainPolicy: true });
    await card.open({ allowedHosts: ["site.test"] });
    expect(await get("http://other.test/")).toStartWith("failed");
    expect(await get("http://site.test/")).toStartWith("site for");
  },
  60_000,
);

test.if(isRoot)(
  "cuts what is under way when the lease ends, and leaves nothing on the host",
  async () => {
    const before = await left();
    const { card, guest } = await machine();
    await card.open({ allowPublicInternet: true });
    const slow = guest("curl -s -m 6 http://site.test/slow | wc -c");
    await Bun.sleep(1_000);
    await card.shut();
    // About fifty pieces a second came before, and none after.
    const bytes = Number(await slow);
    expect(bytes).toBeGreaterThan(5_000);
    expect(bytes).toBeLessThan(100_000);
    expect((await left()).length).toBeGreaterThan(before.length);
    await card.close();
    expect(await left()).toEqual(before);
  },
  60_000,
);

test.if(isRoot)(
  "takes over what a killed daemon left behind",
  async () => {
    const at = (file: string) => JSON.stringify(join(import.meta.dir, "../src", file));
    const script = `const { TapNetwork } = await import(${at("tap-network.ts")});
    const { Slots } = await import(${at("slots.ts")});
    const { run, start } = await import(${at("host.ts")});
    const slots = new Slots();
    for (let i = 0; i < ${slot.slot}; i++) slots.take();
    await new TapNetwork(slots, {}, { run, start }, ${JSON.stringify(dir)}).start();
    start(["ip", "netns", "exec", "${slot.netns}", "sleep", "61"]);
    console.log("up");
    setInterval(() => {}, 1000);`;
    const daemon = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
    await daemon.stdout.getReader().read();
    daemon.kill("SIGKILL");
    await daemon.exited;
    const machinesLeft = () => sh("pgrep -xfc 'sleep 61' || true").then(Number);
    expect(await machinesLeft()).toBeGreaterThan(0);
    const { card, get } = await machine();
    expect(await machinesLeft()).toBe(0);
    await card.open({ allowPublicInternet: true });
    expect(await get("http://site.test/")).toStartWith("site for");
  },
  60_000,
);

test.if(isRoot)(
  "works on a host whose own firewall drops what it does not know",
  async () => {
    const rules = `table ip filter {
    chain INPUT { type filter hook input priority filter; policy drop; iifname "lo" accept; iifname "bjs0" accept; }
    chain FORWARD { type filter hook forward priority filter; policy drop; iifname "nobody0" accept comment "mine"; }
  }`;
    const file = join(dir, "ufw.nft");
    writeFileSync(file, rules);
    await sh(`nft -f ${file}`);
    try {
      const before = await sh("nft list table ip filter");
      const { card, get } = await machine();
      await card.open({ allowPublicInternet: true });
      expect(await get("http://site.test/")).toStartWith("site for");
      await card.close();
      expect(await sh("nft list table ip filter")).toBe(before);
    } finally {
      await sh("nft delete table ip filter");
    }
  },
  60_000,
);

test.if(isRoot)(
  "sends everything through a WireGuard tunnel when told to",
  async () => {
    const key = async () => {
      const own = (await sh("wg genkey")).trim();
      return { own, pub: (await sh("wg pubkey", own)).trim() };
    };
    const [here, there] = [await key(), await key()];
    const peer = join(dir, "peer.conf");
    writeFileSync(
      peer,
      `[Interface]\nPrivateKey = ${there.own}\nListenPort = 51820\n[Peer]\nPublicKey = ${here.pub}\nAllowedIPs = 10.66.0.2/32\n`,
    );
    await inSite(
      `ip link add wg0 type wireguard; wg setconf wg0 ${peer}; ip addr add 10.66.0.1/24 dev wg0; ip link set wg0 up`,
    );
    const configFilePath = join(dir, "exit.conf");
    writeFileSync(
      configFilePath,
      `[Interface]\nPrivateKey = ${here.own}\n[Peer]\nPublicKey = ${there.pub}\nEndpoint = ${TUNNEL_SERVER}:51820\nAllowedIPs = 0.0.0.0/0\n`,
    );
    const { card, get } = await machine({ upstreamExit: { mode: "wireguard", configFilePath } });
    await card.open({ allowPublicInternet: true });
    // The site sees the end of the tunnel, and not this host.
    expect(await get("http://site.test/")).toBe("site for 10.66.0.2");
    await inSite("ip link del wg0");
  },
  60_000,
);
