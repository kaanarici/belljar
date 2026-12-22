// SPDX-License-Identifier: Apache-2.0
// An internet that is only a namespace of this Linux: one site at two addresses, and a name server. Needs root.
import dgram from "node:dgram";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { run, start } from "../src/host.ts";

export const SITE = "1.2.3.4";
export const TUNNEL_SERVER = "1.2.3.5";
export const sh = (line: string, input?: string) => run(["sh", "-ec", line], input);
export const inSite = (line: string) => sh(`ip netns exec bj-site sh -ec '${line}'`);

/** A name server that knows a few names. */
function answer(query: Buffer): Buffer {
  let at = 12;
  const labels: string[] = [];
  for (let size = query[at++] ?? 0; size; size = query[at++] ?? 0) {
    labels.push(query.toString("latin1", at, at + size));
    at += size;
  }
  const known: Record<string, string> = { "site.test": SITE, "other.test": SITE, "inside.test": "10.0.0.1" };
  const address = known[labels.join(".")];
  // It has IPv4 addresses only. Chrome takes a "no such name" to an IPv6 question for the whole answer.
  const hasRecord = address !== undefined && query.readUInt16BE(at) === 1;
  const head = Buffer.from(query.subarray(0, 12));
  head.writeUInt16BE(address ? 0x8180 : 0x8183, 2);
  head.writeUInt16BE(hasRecord ? 1 : 0, 6);
  head.writeUInt32BE(0, 8);
  const record = [0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...(address ?? "").split(".").map(Number)];
  return Buffer.concat([head, query.subarray(12, at + 4), Buffer.from(hasRecord ? record : [])]);
}

/** Until `stop` is called, `site.test` and `other.test` lead there, and `inside.test` to a private address. */
export async function startInternet(
  dir: string,
): Promise<{ upstreamDns: string; stop: () => Promise<void> }> {
  const names = dgram.createSocket("udp4");
  names.on("message", (query, { port, address }) => names.send(answer(query), port, address));
  names.bind(0, "127.0.0.1");
  await once(names, "listening");
  await sh(`ip netns add bj-site
    ip link add bjs0 type veth peer name bjs1 netns bj-site
    ip addr add 1.2.3.1/24 dev bjs0
    ip link set bjs0 up`);
  await inSite(
    `ip addr add ${SITE}/24 dev bjs1; ip addr add ${TUNNEL_SERVER}/24 dev bjs1; ip link set bjs1 up; ip link set lo up`,
  );
  const program = join(dir, "site.ts");
  writeFileSync(
    program,
    `for (const port of [80, 443, 8080]) Bun.serve({ port, hostname: "0.0.0.0", idleTimeout: 0,
       fetch(req, server) {
         const from = server.requestIP(req)?.address;
         if (new URL(req.url).pathname !== "/slow") return new Response("site for " + from);
         return new Response(async function* () { for (;;) { yield "x".repeat(1000); await Bun.sleep(20); } }());
       } });
     Bun.udpSocket({ port: 443, hostname: "0.0.0.0", socket: { data: (s, d, p, a) => void s.send("pong", p, a) } });
     Bun.udpSocket({ port: 53, hostname: "0.0.0.0", socket: { data: (s, d, p, a) => void s.send(d, p, a) } });`,
  );
  const site = start(["ip", "netns", "exec", "bj-site", process.execPath, program]);
  for (let i = 0; i < 100 && !(await inSite("ss -ltn").catch(() => "")).includes(":8080"); i++)
    await Bun.sleep(50);
  return {
    upstreamDns: `127.0.0.1:${names.address().port}`,
    async stop() {
      await site.kill();
      names.close();
      await sh("ip netns del bj-site; ip link del bjs0 2>/dev/null || true");
    },
  };
}
