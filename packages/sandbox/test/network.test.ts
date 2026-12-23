// SPDX-License-Identifier: Apache-2.0
// The network card of a machine: the names it may ask for, the rules around it, and what is left when it goes.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import dgram from "node:dgram";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EgressPolicy } from "@belljar/contracts";
import { DnsPolicyProxy, type DnsPolicyProxyOptions } from "../src/dns.ts";
import { HostLockHeldError, lockHost, run, start } from "../src/host.ts";
import { Slots, slotAt } from "../src/slots.ts";
import {
  assertEnforceable,
  clearLeftNetworks,
  NetnsPolicyIncompatibleError,
  type NetnsTapConfig,
  NetnsTeardownError,
  TapNetwork,
} from "../src/tap-network.ts";

let root = "";
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "belljar-network-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const [A, AAAA, HTTPS] = [1, 28, 65];
const CODES = ["ok", "malformed", "failed", "no such name", "not implemented", "refused"];
function query(name: string, type = A, { id = 7, flags = 0x0100, classCode = 1 } = {}): Buffer {
  const head = Buffer.alloc(12);
  head.writeUInt16BE(id, 0);
  head.writeUInt16BE(flags, 2);
  head.writeUInt16BE(1, 4);
  const labels = name
    .split(".")
    .map((label) => Buffer.from(`${String.fromCharCode(label.length)}${label}`, "latin1"));
  return Buffer.concat([head, ...(name ? labels : []), Buffer.from([0, 0, type, 0, classCode])]);
}
/** What an answer says, and nothing else than this may be in it. */
function read(answer: Buffer | undefined, asked: Buffer) {
  if (!answer) return "nothing";
  expect(answer.readUInt16BE(0)).toBe(asked.readUInt16BE(0));
  expect(answer.readUInt16BE(2) & 0xf900).toBe(0x8000 | (asked.readUInt16BE(2) & 0x7900));
  const code = CODES[answer.readUInt16BE(2) & 15];
  const count = answer.readUInt16BE(6);
  if (!count) return code;
  let at = asked.length;
  expect(answer.subarray(12, at).equals(asked.subarray(12))).toBe(true);
  const addresses: string[] = [];
  for (let i = 0; i < count; i++) {
    expect(answer.readUInt16BE(at)).toBe(0xc00c);
    const size = answer.readUInt16BE(at + 10);
    const address = answer.subarray(at + 12, at + 12 + size);
    const ttl = answer.readUInt32BE(at + 6);
    addresses.push(`${size === 4 ? address.join(".") : address.toString("hex")} ${ttl}s`);
    at += 12 + size;
  }
  expect(at).toBe(answer.length);
  return addresses;
}

/** Addresses, or how looking the name up fails. */
const RECORDS: Record<string, string[] | string> = {
  "public.example.com": ["93.184.216.34"],
  "example.com": ["93.184.216.34"],
  "mixed.example.com": ["127.0.0.1", "169.254.169.254", "1.1.1.1"],
  "loopback.example.com": ["127.0.0.1"],
  "metadata.example.com": ["169.254.169.254"],
  "inside.example.com": ["10.0.0.1"],
  "empty.example.com": "ENODATA",
  "missing.example.com": "ENOTFOUND",
  "broken.example.com": "ESERVFAIL",
  "other.org": ["1.0.0.1"],
};
const look = (ttl: number) => async (name: string) => {
  const found = RECORDS[name] ?? "ENOTFOUND";
  if (typeof found === "string") throw Object.assign(new Error(name), { code: found });
  return found.map((address) => ({ address, ttl }));
};
const resolver = (ttl = 90) =>
  ({ resolve4: look(ttl) }) as unknown as NonNullable<DnsPolicyProxyOptions["resolver"]>;

function names(policy?: EgressPolicy, options: Partial<DnsPolicyProxyOptions> = {}) {
  const allowed: string[] = [];
  const allow = async (addresses: readonly string[]) => void allowed.push(...addresses);
  const proxy = new DnsPolicyProxy({
    hostname: "127.0.0.1",
    port: 0,
    resolver: resolver(),
    allow,
    ...options,
  });
  proxy.policy = policy;
  const ask = async (name: string, type = A, more = {}) => {
    const asked = query(name, type, more);
    return read(await proxy.answer(asked), asked);
  };
  return { proxy, allowed, ask };
}

describe("names", () => {
  const open: EgressPolicy = { allowPublicInternet: true };

  test("are answered only where the lease may go", async () => {
    const answers = async (policy: EgressPolicy | undefined, ...asked: string[]) => {
      const { ask } = names(policy);
      return Promise.all(asked.map(async (name) => (await ask(name)) !== "refused"));
    };
    expect(await answers(undefined, "example.com")).toEqual([false]);
    expect(await answers({}, "example.com")).toEqual([false]);
    expect(await answers(open, "example.com", "other.org")).toEqual([true, true]);
    const hosts = { allowedHosts: ["*.example.com"] };
    expect(await answers(hosts, "public.example.com", "example.com", "other.org")).toEqual([
      true,
      true,
      false,
    ]);
    const origins = { allowedOrigins: ["https://public.example.com"] };
    expect(await answers(origins, "public.example.com", "PUBLIC.Example.com", "example.com")).toEqual([
      true,
      true,
      false,
    ]);
    expect(await answers({ allowedOrigins: ["*"] }, "other.org")).toEqual([true]);
  });

  test("of this host, its network, or that are addresses are never answered", async () => {
    const { ask, allowed } = names({ ...open, allowedHosts: ["*"], allowedOrigins: ["*"] });
    for (const name of [
      "127.0.0.1",
      "169.254.169.254",
      "2130706433",
      "1.1.1.1",
      "16843009",
      "0x01010101",
      "0x7f.1",
      "localhost",
      "sub.localhost",
      "printer.local",
      "metadata.google.internal",
      "host.localdomain",
      "router.home.arpa",
      "-bad.example.com",
      `${"a".repeat(60)}.`.repeat(4).concat("example.com"),
    ])
      expect([name, await ask(name)]).toEqual([name, "refused"]);
    expect(allowed).toEqual([]);
  });

  test("that lead to a private address lead nowhere", async () => {
    const { ask, allowed } = names(open);
    for (const name of ["loopback.example.com", "metadata.example.com", "inside.example.com"])
      expect([name, await ask(name)]).toEqual([name, "refused"]);
    expect(allowed).toEqual([]);
    expect(await ask("mixed.example.com")).toEqual(["1.1.1.1 90s"]);
    expect(allowed).toEqual(["1.1.1.1"]);
  });

  test("are told once the firewall lets their address through, and not at all if it does not", async () => {
    const steps: string[] = [];
    const allow = async (addresses: readonly string[], ttl: number) => {
      await Bun.sleep(10);
      steps.push(`allowed ${addresses} for ${ttl}s`);
    };
    const { ask } = names(open, { allow });
    expect(await ask("public.example.com")).toEqual(["93.184.216.34 90s"]);
    steps.push("told");
    expect(steps).toEqual(["allowed 93.184.216.34 for 90s", "told"]);
    const failing = names(open, { allow: () => Promise.reject(new Error("nft")) });
    expect(await failing.ask("public.example.com")).toBe("failed");
  });

  test("are remembered neither too briefly nor too long", async () => {
    for (const [ttl, told] of [
      [1, 30],
      [90, 90],
      [86_400, 300],
    ] as const)
      expect(await names(open, { resolver: resolver(ttl) }).ask("example.com")).toEqual([
        `93.184.216.34 ${told}s`,
      ]);
  });

  test("say what is wrong with them", async () => {
    const { ask, proxy } = names(open);
    expect(await ask("missing.example.com")).toBe("no such name");
    expect(await ask("empty.example.com")).toBe("ok");
    expect(await ask("broken.example.com")).toBe("failed");
    // The machine has no use for them.
    expect(await ask("example.com", AAAA)).toBe("ok");
    expect(await ask("example.com", HTTPS)).toBe("ok");
    expect(await ask("example.com", A, { classCode: 3 })).toBe("refused");
    expect(await ask("example.com", A, { flags: 0x2000 })).toBe("not implemented");
    // Two that answered each other would never stop.
    expect(await ask("example.com", A, { flags: 0x8000 })).toBe("nothing");
    const broken = (change: (packet: Buffer) => Buffer) => proxy.answer(change(query("example.com")));
    const patched = (at: number, value: number) => (packet: Buffer) => {
      packet[at] = value;
      return packet;
    };
    for (const change of [
      (packet: Buffer) => packet.subarray(0, 20),
      (packet: Buffer) => packet.subarray(0, packet.length - 1),
      patched(5, 2),
      patched(5, 0),
      patched(12, 0xc0),
      patched(13, 0xff),
      patched(14, ".".charCodeAt(0)),
    ])
      expect((await broken(change))?.readUInt16BE(2)).toBe(0x8181);
    expect(await proxy.answer(Buffer.alloc(11))).toBeUndefined();
  });

  test("are answered after someone has asked and gone", async () => {
    const { proxy } = names(open);
    const port = await proxy.start();
    const ask = async (waits: boolean) => {
      const socket = dgram.createSocket("udp4");
      const answered = once(socket, "message");
      socket.send(query("example.com"), port, "127.0.0.1", () => waits || socket.close());
      return waits ? answered.then(([answer]) => read(answer, query("example.com"))) : Bun.sleep(30);
    };
    await ask(false);
    expect(await ask(true)).toEqual(["93.184.216.34 90s"]);
    proxy.close();
  });

  test("asked for while the lease ends are not answered any more", async () => {
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
    const looking = names(open);
    looking.proxy.close();
    const slow = names(open, {
      resolver: {
        ...resolver(),
        resolve4: (async (name: string) => {
          await gates[0].promise;
          return look(90)(name);
        }) as never,
      },
    });
    const first = slow.ask("example.com");
    slow.proxy.policy = undefined;
    gates[0].resolve();
    expect(await first).toBe("refused");
    expect(slow.allowed).toEqual([]);
    const late = names(open, { allow: () => gates[1].promise });
    const second = late.ask("example.com");
    await Bun.sleep(5);
    late.proxy.policy = undefined;
    gates[1].resolve();
    expect(await second).toBe("refused");
  });

  test("come and go over UDP, also when many ask at once", async () => {
    const { proxy } = names(open);
    const port = await proxy.start();
    const socket = dgram.createSocket("udp4");
    const got = new Map<number, Buffer>();
    socket.on("message", (message) => got.set(message.readUInt16BE(0), message));
    const asked = Array.from({ length: 20 }, (_, id) => query("example.com", A, { id }));
    for (const packet of asked) socket.send(packet, port, "127.0.0.1");
    while (got.size < asked.length) await once(socket, "message");
    for (const [id, packet] of asked.entries())
      expect(read(got.get(id), packet)).toEqual(["93.184.216.34 90s"]);
    socket.close();
    proxy.close();
  });
});

test("rules that only HTTP can keep are refused", () => {
  const isKept = (policy: EgressPolicy, config?: NetnsTapConfig) => {
    try {
      assertEnforceable(policy, config);
      return true;
    } catch (error) {
      expect(error).toBeInstanceOf(NetnsPolicyIncompatibleError);
      return false;
    }
  };
  const byName = { allowIpOnlyDomainPolicy: true };
  for (const policy of [{}, { allowPublicInternet: true }, { allowedOrigins: ["*"] }])
    expect(isKept(policy)).toBe(true);
  for (const policy of [
    { allowedOrigins: ["https://api.example.com"] },
    { allowedHosts: ["*.example.com"] },
  ]) {
    expect(isKept(policy)).toBe(false);
    expect(isKept(policy, byName)).toBe(true);
  }
  const never: EgressPolicy[] = [
    { allowedOrigins: ["https://api.example.com:8443"] },
    { allowedOrigins: ["http://api.example.com:443"] },
    { allowedOrigins: ["https://api.example.com/only-this-path"] },
    { allowedOrigins: ["ws://api.example.com"] },
    { allowedHosts: ["api.example.com:80"] },
    { allowLoopbackOrigins: ["http://127.0.0.1:8080"] },
    { allowPrivateIps: true },
    { spkiPins: ["sha256/AAAA"] },
    { stripResourceTypes: ["image"] },
    { maxBytes: 1024 },
    { followOffsiteRedirects: false },
  ];
  for (const policy of never) expect([policy, isKept(policy, byName)]).toEqual([policy, false]);
});

test("slots go round, and none is used twice at a time", () => {
  const slots = new Slots();
  const [first, second] = [slots.take(), slots.take()];
  slots.give(first);
  expect([first.slot, second.slot, slots.take().slot]).toEqual([0, 1, 2]);
  expect(slotAt(0)).toMatchObject({
    guestIp: "10.200.0.2",
    hostIp: "10.201.0.1",
    guestMac: "02:50:45:4c:00:00",
  });
  expect(slotAt(300)).toMatchObject({
    gatewayIp: "10.200.44.5",
    innerIp: "10.201.44.6",
    guestMac: "02:50:45:4c:01:2c",
  });
  const all = Array.from({ length: 16_384 }, (_, slot) => slotAt(slot).guestIp);
  expect(new Set(all).size).toBe(16_384);
});

/** What the host would do, written down. */
function fakeHost(failing = new Set<string>()) {
  const commands: string[] = [];
  const files: string[] = [];
  const inputs: string[] = [];
  let filter = "";
  const host = {
    nameServer: { hostname: "127.0.0.1", port: 0 },
    tunnels: [] as string[],
    async run(command: readonly string[], input?: string) {
      if (input) inputs.push(input);
      const file = command.at(-1) ?? "";
      if (existsSync(file)) files.push(readFileSync(file, "utf8"));
      const line = command.join(" ").replaceAll(root, "");
      commands.push(line);
      for (const part of failing)
        if (line.includes(part)) throw Object.assign(new Error(`failed: ${line}`), { code: 1 });
      if (line.startsWith("sysctl -n")) return "1\n";
      if (line === "nft list tables") return filter && "table inet other\ntable ip filter\n";
      return line.includes("table ip filter") ? filter : "";
    },
    start(command: readonly string[]) {
      host.tunnels.push(command.join(" "));
      return { pid: 5, isAlive: () => true, kill: async () => !failing.has("tunnel") };
    },
  };
  return { host, commands, files, inputs, failing, setFilter: (rules: string) => (filter = rules) };
}
async function network(config: NetnsTapConfig = {}, fake = fakeHost()) {
  const dir = mkdtempSync(join(root, "vm-"));
  const slots = new Slots();
  for (let i = 0; i < 3; i++) slots.take();
  const card = new TapNetwork(slots, config, fake.host, dir);
  await card.start();
  return { card, dir, slots, ...fake };
}
const removals = (commands: string[]) => commands.filter((line) => / (?:del|delete) /.test(line));

describe("a network card", () => {
  test("lets nothing through until it is opened, and nothing once it is shut, for good", async () => {
    const { card, files, commands, dir } = await network();
    const [, inside = ""] = files;
    expect(inside).toMatch(
      /chain seal_gate \{\s+type filter hook forward priority -10; policy accept;\s+counter drop/,
    );
    await card.open({ allowPublicInternet: true });
    expect(files.at(-1)).toBe("flush chain inet belljar_vm_3 seal_gate\n");
    await card.shut();
    expect(files.at(-1)).toStartWith(
      "flush chain inet belljar_vm_3 seal_gate\nadd rule inet belljar_vm_3 seal_gate counter drop\n",
    );
    await expect(card.open({ allowPublicInternet: true })).rejects.toThrow("is shut");
    expect(files.at(-1)).toContain("counter drop");
    // The rules reach `nft` as files only the owner can read, and none stays.
    expect(commands.filter((line) => line.includes("nft -f"))).toHaveLength(4);
    expect(readdirSync(dir)).toEqual([]);
    await card.close();
  });

  test("that is shut while it opens stays shut", async () => {
    const { card, files } = await network();
    const opening = card.open({ allowPublicInternet: true });
    const shutting = card.shut();
    await expect(opening).rejects.toThrow("is shut");
    await shutting;
    expect(files.at(-1)).toContain("seal_gate counter drop");
    await card.close();
  });

  test("is taken off the host piece by piece, as often as it takes", async () => {
    const { card, commands, failing, slots } = await network();
    failing.add("link del").add("netns del");
    await expect(card.close()).rejects.toThrow(NetnsTeardownError);
    expect(removals(commands)).toEqual([
      "nft delete table inet belljar_host_3",
      "ip link del pvh3",
      // The name stays as long as anything else does.
    ]);
    // Its names and addresses are not used again before it is gone, and only given back once.
    const nextSlots = () => Array.from({ length: 16_384 - 3 }, () => slots.take().slot);
    expect(nextSlots).toThrow("slots are taken");
    failing.clear();
    await card.close();
    expect(slots.take().slot).toBe(3);
    const before = commands.length;
    await card.close();
    expect(commands).toHaveLength(before);
    expect(() => slots.take()).toThrow("slots are taken");
  });

  test("what is gone already is no failure, but a host without the programs is", async () => {
    const fake = fakeHost();
    const { card } = await network({}, fake);
    const run = fake.host.run;
    let code: number | string = 1;
    fake.host.run = (command) =>
      / del(?:ete)? /.test(command.join(" "))
        ? Promise.reject(Object.assign(new Error('Cannot find device "pvh3"'), { code }))
        : run(command);
    code = "ENOENT";
    await expect(card.close()).rejects.toThrow(NetnsTeardownError);
    code = 1;
    await card.close();
  });

  test("a killed daemon left behind makes way for the next", async () => {
    const fake = fakeHost();
    const run = fake.host.run;
    let isLeft = true;
    fake.host.run = async (command) => {
      const line = command.join(" ");
      if (line.startsWith("ip netns del")) isLeft = false;
      if (line.startsWith("ip netns add") && isLeft)
        throw Object.assign(new Error('Cannot create namespace file "belljar-vm-3": File exists'), {
          code: 1,
        });
      return run(command);
    };
    const { card, commands } = await network({}, fake);
    expect(commands).toContain("ip netns pids belljar-vm-3");
    expect(commands.filter((line) => line.startsWith("ip netns add"))).toHaveLength(1);
    await card.close();
  });

  test("the next daemon clears all networks of a killed one, and only those", async () => {
    const commands: string[] = [];
    const run = async (command: readonly string[]) => {
      const line = command.join(" ");
      commands.push(line);
      if (line === "ip netns list") return "belljar-vm-7 (id: 2)\nsomebody\nbelljar-vm-12\nmy-belljar-vm-3\n";
      if (line === "nft -a list table ip filter")
        return `chain FORWARD {\n accept comment "belljar-vm-7" # handle 4\n accept comment "mine" # handle 5\n}`;
      return "";
    };
    await clearLeftNetworks({ run });
    expect(commands.filter((line) => /delete|del /.test(line))).toEqual([
      "nft delete rule ip filter FORWARD handle 4",
      "nft delete table inet belljar_host_7",
      "ip link del pvh7",
      "ip netns del belljar-vm-7",
      "nft delete table inet belljar_host_12",
      "ip link del pvh12",
      "ip netns del belljar-vm-12",
    ]);
  });

  test("gets through a host's own firewall, whose rules it leaves as they were", async () => {
    const fake = fakeHost();
    const chains = (rules = "") => `table ip filter {
      chain INPUT { type filter hook input priority filter; policy drop; }
      chain FORWARD {
        type filter hook forward priority filter; policy drop;
        ${rules}
      }
    }`;
    fake.setFilter(chains());
    const { card, files, commands } = await network({}, fake);
    const inserted =
      files
        .find((rules) => rules.includes("insert rule"))
        ?.trim()
        .split("\n") ?? [];
    expect(inserted).toHaveLength(4);
    for (const rule of inserted) expect(rule).toEndWith('accept comment "belljar-vm-3"');
    fake.setFilter(
      chains(`iifname "docker0" accept comment "docker" # handle 7
        iifname "pvh3" accept comment "belljar-vm-3" # handle 8
        iifname "pvh33" accept comment "belljar-vm-33" # handle 9`),
    );
    await card.close();
    expect(commands.filter((line) => line.startsWith("nft delete rule"))).toEqual([
      "nft delete rule ip filter FORWARD handle 8",
    ]);
  });

  test("where the host has no firewall to ask changes nothing", async () => {
    const fake = fakeHost();
    const run = fake.host.run;
    fake.host.run = (command) =>
      command[0] === "nft"
        ? Promise.reject(Object.assign(new Error("spawn nft"), { code: "ENOENT" }))
        : run(command);
    const slots = new Slots();
    const card = new TapNetwork(slots, {}, fake.host, root);
    await expect(card.start()).rejects.toThrow("spawn nft");
    await card.close();
    expect(fake.commands).toEqual([]);
  });

  test("asks nothing of a firewall that lets it through", async () => {
    const fake = fakeHost();
    fake.setFilter("table ip filter { chain FORWARD { policy accept; } }");
    const { card, files } = await network({}, fake);
    expect(files.some((rules) => rules.includes("insert rule"))).toBe(false);
    await card.close();
  });
});

describe("a tunnel", () => {
  const keys =
    "[Interface]\nPrivateKey = c2VjcmV0\n[Peer]\nEndpoint = 203.0.113.9:51820 # home\nAllowedIPs = 0.0.0.0/0\n";

  test("of WireGuard gets its keys through a pipe, and all packets", async () => {
    const configFilePath = join(root, "wg.conf");
    writeFileSync(configFilePath, keys);
    const upstreamExit = { mode: "wireguard", configFilePath, interfaceAddress: "10.9.0.2/32" } as const;
    const { card, commands, files, inputs, dir } = await network({ upstreamExit });
    expect(inputs).toEqual([keys.replace(" # home", "")]);
    expect(readdirSync(dir)).toEqual([]);
    expect([...commands, ...files].join("\n")).not.toContain("c2VjcmV0");
    const inside = "ip netns exec belljar-vm-3 ip";
    expect(commands).toContain(`${inside} route replace 203.0.113.9/32 via 10.201.3.1 dev pvn3`);
    expect(commands).toContain(`${inside} addr add 10.9.0.2/32 dev tunnel0`);
    expect(commands).toContain(`${inside} route replace default dev tunnel0`);
    const outside = files.find((rules) => rules.includes("belljar_host_3")) ?? "";
    expect(outside).toContain(
      'iifname "pvh3" ip saddr 10.201.3.2 ip daddr 203.0.113.9 udp dport 51820 accept',
    );
    expect(outside).not.toContain("ip saddr 10.201.3.2 accept");
    await card.close();
  });

  for (const implementation of ["hev-socks5-tunnel", "tun2proxy"] as const)
    test(`of ${implementation} gets the login from a file that goes with it`, async () => {
      const password = "p'\n  injected: true";
      const { card, host, dir, failing } = await network({
        upstreamExit: {
          mode: "socks5_tunnel",
          implementation,
          proxyHost: "203.0.113.9",
          proxyPort: 1080,
          username: "me",
          password,
        },
      });
      const [command = ""] = host.tunnels;
      expect(command).toContain(`ip netns exec belljar-vm-3 ${implementation}`);
      expect(command).not.toContain("injected");
      const [file = ""] = readdirSync(dir);
      const written = JSON.parse(readFileSync(join(dir, file), "utf8"));
      if (implementation === "hev-socks5-tunnel")
        expect(written).toMatchObject({
          socks5: { address: "203.0.113.9", port: 1080, username: "me", password },
        });
      else expect(written.proxy).toBe(`socks5://me:${encodeURIComponent(password)}@203.0.113.9:1080`);
      failing.add("tunnel");
      await expect(card.close()).rejects.toThrow("process 5 does not end");
      failing.clear();
      await card.close();
      expect(readdirSync(dir)).toEqual([]);
    });

  test("without a server it can reach changes nothing on the host", async () => {
    const configFilePath = join(root, "bad.conf");
    for (const endpoint of ["", "Endpoint = [2001:db8::1]:51820", "Endpoint = 203.0.113.9:0"]) {
      writeFileSync(configFilePath, `[Peer]\n${endpoint}\n`);
      const fake = fakeHost();
      const config = { upstreamExit: { mode: "wireguard", configFilePath } } as const;
      await expect(network(config, fake)).rejects.toThrow("needs an IPv4 address and a port");
      expect(fake.commands).toEqual([]);
    }
  });
});

describe("programs of the host", () => {
  test("say what they wrote, or why they failed", async () => {
    expect(await run(["cat"], "secret\n")).toBe("secret\n");
    await expect(run(["sh", "-c", "echo no such device >&2; exit 3"])).rejects.toThrow("no such device");
    await expect(run(["belljar-no-such-program"])).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("that run on are killed", async () => {
    const running = start(["sleep", "30"]);
    expect(running.isAlive()).toBe(true);
    expect(await running.kill()).toBe(true);
    expect(running.isAlive()).toBe(false);
    const missing = start(["belljar-no-such-program"]);
    expect(await missing.kill()).toBe(true);
  });

  test("one daemon has the networks of a host, until it is gone", async () => {
    const dir = mkdtempSync(join(root, "lock-"));
    const unlock = lockHost(dir);
    expect(() => lockHost(dir)).toThrow(HostLockHeldError);
    const script = `const { lockHost } = await import(${JSON.stringify(join(import.meta.dir, "../src/host.ts"))});
      try { lockHost(${JSON.stringify(dir)}); console.log("mine"); } catch (error) { console.log(error.code); }
      setInterval(() => {}, 1000);`;
    const other = async () => {
      const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe" });
      const { value } = await child.stdout.getReader().read();
      return { child, said: new TextDecoder().decode(value).trim() };
    };
    const refused = await other();
    expect(refused.said).toBe("HOST_LOCK_HELD");
    refused.child.kill();
    unlock();
    const second = await other();
    expect(second.said).toBe("mine");
    expect(() => lockHost(dir)).toThrow(HostLockHeldError);
    second.child.kill("SIGKILL");
    await second.child.exited;
    lockHost(dir)();
  });
});
