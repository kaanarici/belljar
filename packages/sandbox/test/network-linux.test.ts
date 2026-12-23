// SPDX-License-Identifier: Apache-2.0
// The network card of a machine on a real kernel. A second namespace stands in for the machine, and a third for
// the internet. All of it is inside a network of its own, so nothing on this machine changes. Needs root: `sudo env "PATH=$PATH" bun test packages/sandbox/test/network-linux.test.ts`.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Running, run, start } from "../src/host.ts";
import { Slots, slotAt } from "../src/slots.ts";
import { clearLeftNetworks, type NetnsTapConfig, TapNetwork } from "../src/tap-network.ts";
import { isApart, isRoot, runApart } from "./apart.ts";
import { inSite, SITE, sh, startInternet, TUNNEL_SERVER } from "./fake-internet.ts";

test.if(isRoot && !isApart)(
  "all of these pass in a network of their own, and this machine's stays as it was",
  async () => {
    const rules = () =>
      sh(
        "nft list ruleset | sed 's/counter packets [0-9]* bytes [0-9]*//'; ip -o link; ip netns; ls -ld /run/belljar || true",
      );
    const before = await rules();
    const { code, out } = await runApart(import.meta.path);
    if (code) console.error(out);
    expect(code).toBe(0);
    expect(out).toContain(" 0 fail");
    expect(await rules()).toBe(before);
  },
  240_000,
);

const slot = slotAt(3);
const slotsFrom3 = () => {
  const slots = new Slots();
  for (let i = 0; i < 3; i++) slots.take();
  return slots;
};
let dir = "";
let internet: Awaited<ReturnType<typeof startInternet>>;

beforeAll(async () => {
  if (!isApart) return;
  dir = mkdtempSync(join(tmpdir(), "belljar-net-"));
  internet = await startInternet(dir);
}, 30_000);
afterAll(async () => {
  await internet?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const cards: TapNetwork[] = [];
const guests: Running[] = [];
afterEach(async () => {
  for (const guest of guests.splice(0)) await guest.kill();
  for (const card of cards.splice(0)) await card.close();
  if (isApart) await sh("ip netns del bj-guest 2>/dev/null || true; rm -rf /etc/netns/bj-guest");
});

/** The card, and a machine that uses it. */
async function machine(config: NetnsTapConfig = {}) {
  const own = mkdtempSync(join(dir, "vm-"));
  const card = new TapNetwork(
    slotsFrom3(),
    { upstreamDns: internet.upstreamDns, ...config },
    { run, start },
    own,
  );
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

test.if(isApart)(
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

test.if(isApart)(
  "names nobody allowed lead nowhere",
  async () => {
    const { card, get } = await machine({ allowIpOnlyDomainPolicy: true });
    await card.open({ allowedHosts: ["site.test"] });
    expect(await get("http://other.test/")).toStartWith("failed");
    expect(await get("http://site.test/")).toStartWith("site for");
  },
  60_000,
);

test.if(isApart)(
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

test.if(isApart)(
  "clears what a killed daemon left behind",
  async () => {
    const before = await left();
    const at = (file: string) => JSON.stringify(join(import.meta.dir, "../src", file));
    const script = `const { TapNetwork } = await import(${at("tap-network.ts")});
    const { Slots } = await import(${at("slots.ts")});
    const { run, start } = await import(${at("host.ts")});
    const slots = new Slots();
    for (let i = 0; i < ${slot.slot}; i++) slots.take();
    await new TapNetwork(slots, {}, { run, start }, ${JSON.stringify(dir)}).start();
    start(["ip", "netns", "exec", "${slot.netns}", "sleep", "61"]);
    await run(["sh", "-c", "ip netns exec ${slot.netns} sleep 61 > /dev/null 2>&1 &"]);
    await Bun.sleep(300);
    console.log("up");
    setInterval(() => {}, 1000);`;
    const daemon = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "inherit" });
    await daemon.stdout.getReader().read();
    daemon.kill("SIGKILL");
    await daemon.exited;
    const running = async () => Number(await sh("pgrep -xfc 'sleep 61' || true"));
    for (let i = 0; i < 40 && (await running()) > 1; i++) await Bun.sleep(50);
    // One went with the daemon. The kernel had not been told of the other yet.
    expect(await running()).toBe(1);
    // Its network does not, and what others have is none of our business.
    await sh("ip netns add somebody; nft add table inet somebody");
    expect((await left()).length).toBeGreaterThan(before.length);
    await clearLeftNetworks({ run });
    expect(await left()).toEqual(before);
    expect(await running()).toBe(0);
    expect(await sh("ip netns list")).toContain("somebody");
    expect(await sh("nft list tables")).toContain("table inet somebody");
    await sh("ip netns del somebody; nft delete table inet somebody");
  },
  60_000,
);

test.if(isApart)(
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
      // What passes on this host meanwhile is counted, too.
      const own = async () =>
        (await sh("nft list table ip filter")).replace(/counter packets \d+ bytes \d+/g, "counter");
      const before = await own();
      const { card, get } = await machine();
      await card.open({ allowPublicInternet: true });
      expect(await get("http://site.test/")).toStartWith("site for");
      await card.close();
      expect(await own()).toBe(before);
    } finally {
      await sh("nft delete table ip filter");
    }
  },
  60_000,
);

test.if(isApart)(
  "sends everything through a WireGuard tunnel when told to",
  async () => {
    const key = async () => {
      const own = (await sh("wg genkey")).trim();
      return { own, pub: (await sh("wg pubkey", own)).trim() };
    };
    const [here, there] = [await key(), await key()];
    const peer = `[Interface]\nPrivateKey = ${there.own}\nListenPort = 51820\n[Peer]\nPublicKey = ${here.pub}\nAllowedIPs = 10.66.0.2/32\n`;
    await inSite("ip link add wg0 type wireguard");
    await sh("ip netns exec bj-site sh -c 'cat | wg setconf wg0 /dev/stdin'", peer);
    await inSite("ip addr add 10.66.0.1/24 dev wg0; ip link set wg0 up");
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
