// SPDX-License-Identifier: Apache-2.0
// The name server of a machine with a network card. It answers only for names its lease may reach, and has the
// firewall opened for an address before it says it.
import dns from "node:dns/promises";
import { type EgressPolicy, ignored, ipBytes, isPrivateOrReservedIp } from "@belljar/contracts";
import { evaluateTargetPolicy, parseTargetUrl } from "@belljar/engine/internal";

const HEAD_BYTES = 12;
const [A, IN] = [1, 1];
const [OK, MALFORMED, FAILED, NO_SUCH_NAME, NOT_IMPLEMENTED, REFUSED] = [0, 1, 2, 3, 4, 5];
const MIN_TTL_S = 30;
const MAX_TTL_S = 300;
const NAME = /^(?:[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?(?:\.(?!$)|$))+$/;
const NOT_PUBLIC = /(?:^|\.)(?:localhost|local|internal|localdomain|home\.arpa|\d+|0x[0-9a-f]*)$/;

export type DnsResolver = Pick<typeof dns, "resolve4">;

interface Question {
  readonly name: string;
  readonly type: number;
  readonly classCode: number;
  readonly end: number;
}

/** The one question of a query. Anything else is not worth an answer. */
function questionIn(packet: Buffer): Question | undefined {
  if (packet.readUInt16BE(4) !== 1) return undefined;
  const labels: string[] = [];
  let at = HEAD_BYTES;
  for (let size = packet[at++]; size !== 0; size = packet[at++]) {
    // Above 63 it is a pointer to an earlier name, and there is none.
    if (size === undefined || size > 63) return undefined;
    labels.push(packet.toString("latin1", at, at + size));
    at += size;
  }
  const end = at + 4;
  if (end > packet.length || !labels.every((label) => /^[!-~]+$/.test(label) && !label.includes(".")))
    return undefined;
  const name = labels.join(".").toLowerCase();
  return { name, type: packet.readUInt16BE(at), classCode: packet.readUInt16BE(at + 2), end };
}

/** Repeats the question, so that the asker can tell what this answers. */
function reply(
  query: Buffer,
  code: number,
  end = HEAD_BYTES,
  ttl = 0,
  addresses: readonly Uint8Array[] = [],
) {
  const head = Buffer.alloc(HEAD_BYTES);
  query.copy(head, 0, 0, 2);
  // An answer, by one who looks further if asked to. The kind of query and that wish stay as they were.
  head.writeUInt16BE(0x8080 | (query.readUInt16BE(2) & 0x7900) | code, 2);
  head.writeUInt16BE(Math.sign(end - HEAD_BYTES), 4);
  head.writeUInt16BE(addresses.length, 6);
  const answers = addresses.map((address) => {
    const record = Buffer.alloc(12);
    // The name is the one in the question.
    record.writeUInt16BE(0xc000 | HEAD_BYTES, 0);
    record.writeUInt16BE(A, 2);
    record.writeUInt16BE(IN, 4);
    record.writeUInt32BE(ttl, 6);
    record.writeUInt16BE(address.length, 10);
    return Buffer.concat([record, address]);
  });
  return Buffer.concat([head, query.subarray(HEAD_BYTES, end), ...answers]);
}

/** Never an address written as a name, nor a name of the local network. */
function isAllowed(name: string, policy: EgressPolicy): boolean {
  if (name.length > 253 || !NAME.test(name) || NOT_PUBLIC.test(name)) return false;
  return ["https", "http"].some((protocol) => {
    const target = parseTargetUrl(`${protocol}://${name}`);
    return target !== null && evaluateTargetPolicy(target, policy, false).allowed;
  });
}

export interface DnsPolicyProxyOptions {
  readonly hostname: string;
  readonly port?: number;
  readonly resolver?: DnsResolver;
  /** Lets the machine reach these addresses. No address is told before that. */
  readonly allow: (addresses: readonly string[], ttlSeconds: number) => Promise<void>;
}

export class DnsPolicyProxy {
  /** What the lease may reach. Without it nothing is answered. */
  policy?: EgressPolicy;
  #socket?: Bun.udp.Socket<"buffer">;

  constructor(private readonly options: DnsPolicyProxyOptions) {}

  async start(): Promise<number> {
    const { hostname, port = 53 } = this.options;
    this.#socket = await Bun.udpSocket({
      hostname,
      port,
      socket: {
        data: (socket, packet, askerPort, asker) =>
          // The buffer is used again for the next one.
          void this.answer(Buffer.from(packet)).then(
            (answer) => answer && !socket.closed && socket.send(answer, askerPort, asker),
            ignored("dns: answer"),
          ),
        // Linux says so when the asker of an earlier answer had gone already.
        error: (_socket, error) => ignored("dns: socket")(error),
      },
    });
    return this.#socket.port;
  }

  close(): void {
    this.policy = undefined;
    this.#socket?.close();
  }

  async answer(query: Buffer): Promise<Buffer | undefined> {
    // An answer to an answer could go on forever.
    if (query.length < HEAD_BYTES || query.readUInt16BE(2) & 0x8000) return undefined;
    const question = questionIn(query);
    if (!question) return reply(query, MALFORMED);
    const { name, type, classCode, end } = question;
    const { policy } = this;
    if (query.readUInt16BE(2) & 0x7800) return reply(query, NOT_IMPLEMENTED, end);
    if (!policy || classCode !== IN || !isAllowed(name, policy)) return reply(query, REFUSED, end);
    // There is nothing else to know about it. The machine has no IPv6, and Chrome goes on without the rest.
    if (type !== A) return reply(query, OK, end);
    const { resolver = dns, allow } = this.options;
    try {
      const found = await resolver.resolve4(name, { ttl: true });
      if (!found.length) return reply(query, OK, end);
      const usable = found.filter(({ address }) => !isPrivateOrReservedIp(address));
      if (!usable.length || !this.policy) return reply(query, REFUSED, end);
      const ttl = Math.max(MIN_TTL_S, Math.min(MAX_TTL_S, ...usable.map((one) => one.ttl)));
      await allow(
        usable.map(({ address }) => address),
        ttl,
      );
      if (!this.policy) return reply(query, REFUSED, end);
      return reply(
        query,
        OK,
        end,
        ttl,
        usable.flatMap(({ address }) => ipBytes(address) ?? []),
      );
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (!this.policy) return reply(query, REFUSED, end);
      return reply(query, code === "ENOTFOUND" ? NO_SUCH_NAME : code === "ENODATA" ? OK : FAILED, end);
    }
  }
}
