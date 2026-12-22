// SPDX-License-Identifier: Apache-2.0
// What the host and the first program inside a virtual machine say to each other: lines of JSON over a socket
// that Firecracker carries in and out. After the binding, the same lines are Chrome's.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import net from "node:net";
import { settlesWithin } from "@belljar/contracts";
import { type CdpTransport, createPipeTransport } from "@belljar/engine";

export const GUEST_INIT_PROTOCOL = "belljar-guest-v1";
const CONTROL_PORT = 5001;
const EGRESS_PORT = 5002;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
/** What a guest may say before anybody listens. */
const MAX_WAITING_CHARS = 8 * 1024 * 1024;
const DIAL_LIMIT_MS = 500;
const DIAL_PAUSE_MS = 5;

export class GuestRebindError extends Error {
  readonly code = "GUEST_REBIND_FAILED";
  constructor(
    readonly reason: string,
    detail: string,
  ) {
    super(`Guest rebind failed (${reason}): ${detail}`);
    this.name = "GuestRebindError";
  }
}

/** Whether the random numbers of a copy of a machine differ from those of the other copies. */
interface Reseeded {
  readonly crngReseeded: boolean;
  readonly vmgenidForkCount: number;
}
interface Ready extends Reseeded {
  readonly nicCount: number;
  /** It started a Chrome already. */
  readonly chromePrewarmed?: boolean;
  /** It can start a Chrome before it is bound. */
  readonly prewarmCapable?: boolean;
}
interface Bound extends Reseeded {
  readonly engineDigest: string;
  readonly engineVersion: string;
  readonly chromeReady: boolean;
  /** A tab of the Chrome that waited, attached already. */
  readonly preattachedSessionId?: string;
}

/** How Chrome is started. What is left out stays as the guest has it. */
export interface GuestLaunch {
  readonly userAgent?: string;
  readonly chromeScreenInfo?: string;
  readonly chromeWindowSize?: string;
  readonly chromeWindowPosition?: string;
  readonly chromeLocale?: string;
  readonly chromeAcceptLanguages?: string;
  readonly chromeTimeZone?: string;
  readonly disablePdfViewer?: boolean;
}

/** What the guest has to give back unchanged, so that an answer meant for another binding is never taken. */
interface Binding {
  readonly leaseId: string;
  readonly generation: number;
  readonly imageDigest: string;
  readonly nicCount: number;
  readonly engineDigest: string;
}

export class Guest {
  /** Its lines. Those nobody has listened to yet wait for whoever does first. */
  readonly transport: CdpTransport;
  ready?: Ready;
  readonly #waiting: string[] = [];
  #isClosed = false;
  #wake = () => {};

  private constructor(vsockPath: string) {
    const socket = net.connect(vsockPath);
    const transport = createPipeTransport(socket, socket, { maxFrameBytes: MAX_LINE_BYTES, end: "\n" });
    let size = 0;
    transport.onMessage((line) => {
      this.#waiting.push(line);
      size += line.length;
      if (size > MAX_WAITING_CHARS) transport.close();
      this.#wake();
    });
    transport.onClose(() => {
      this.#isClosed = true;
      this.#wake();
    });
    this.transport = {
      ...transport,
      onMessage: (handler) => {
        transport.onMessage(handler);
        for (const line of this.#waiting.splice(0)) handler(line);
      },
    };
  }

  get isClosed(): boolean {
    return this.#isClosed;
  }

  /** Asks for the guest until it answers. */
  static async reach(vsockPath: string, nicCount: number, isWanted: () => boolean): Promise<Guest> {
    for (;;) {
      const guest = new Guest(vsockPath);
      try {
        guest.ready = await guest.#greet(nicCount);
        return guest;
      } catch (error) {
        guest.transport.close();
        // It is there, but not what it should be.
        if (error instanceof GuestRebindError || !isWanted()) throw error;
        await new Promise((resolve) => setTimeout(resolve, DIAL_PAUSE_MS));
      }
    }
  }

  async #line(timeoutMs: number): Promise<string> {
    const said = new Promise<void>((resolve) => {
      this.#wake = resolve;
    });
    if (!this.#waiting.length && !this.#isClosed) await settlesWithin(said, timeoutMs);
    const line = this.#waiting.shift();
    if (line === undefined)
      throw new Error(this.#isClosed ? "The guest hung up" : `The guest said nothing for ${timeoutMs}ms`);
    return line;
  }

  async #answer<T>(type: string, timeoutMs: number): Promise<T> {
    const line = await this.#line(timeoutMs);
    const answer = JSON.parse(line);
    if (answer.type === "ERROR") throw new GuestRebindError(answer.code, answer.message);
    if (answer.type !== type || answer.protocol !== GUEST_INIT_PROTOCOL)
      throw new GuestRebindError(
        "protocol_mismatch",
        `expected ${type} of ${GUEST_INIT_PROTOCOL}, got ${line}`,
      );
    return answer;
  }

  async #greet(nicCount: number): Promise<Ready> {
    this.transport.send(`CONNECT ${CONTROL_PORT}`);
    const line = await this.#line(DIAL_LIMIT_MS);
    if (!line.startsWith("OK ")) throw new Error(`Firecracker did not connect the guest: ${line}`);
    const ready = await this.#answer<Ready>("GUEST_READY", DIAL_LIMIT_MS);
    if (ready.nicCount !== nicCount)
      throw new GuestRebindError(
        "nicCount_mismatch",
        `expected ${nicCount} network cards, got ${ready.nicCount}`,
      );
    return ready;
  }

  #ask<T>(type: string, answerType: string, message: object, timeoutMs: number): Promise<T> {
    const entropyHex = randomBytes(32).toString("hex");
    const common = { type, protocol: GUEST_INIT_PROTOCOL, hostTimeMs: Date.now(), entropyHex };
    this.transport.send(JSON.stringify({ ...common, ...message }));
    return this.#answer(answerType, timeoutMs);
  }

  /** Copies of one machine must not share their random numbers, or one tenant could guess another's keys. */
  #checkReseeded({ crngReseeded, vmgenidForkCount }: Reseeded): void {
    if (!crngReseeded || vmgenidForkCount < 1)
      throw new GuestRebindError(
        "vmgenid_reseed_required",
        `random numbers not renewed (forkCount=${vmgenidForkCount}, crngReseeded=${crngReseeded})`,
      );
  }

  /** Has it start a Chrome that waits for its lease. */
  async prewarm(userAgent: string | undefined, timeoutMs: number): Promise<void> {
    type Prewarmed = Reseeded & { chromeReady: boolean; error?: string };
    const prewarmed = await this.#ask<Prewarmed>("PREWARM", "PREWARMED", { userAgent }, timeoutMs);
    this.#checkReseeded(prewarmed);
    if (!prewarmed.chromeReady)
      throw new GuestRebindError("chrome_not_ready", `guest PREWARM failed: ${prewarmed.error}`);
  }

  /** Gives it to a lease. From here on `transport` leads to its Chrome. */
  async bind(
    { engineDigest, nicCount, ...binding }: Binding,
    launch: GuestLaunch,
    { mustReseed, timeoutMs }: { mustReseed: boolean; timeoutMs: number },
  ): Promise<Bound> {
    const asked = { ...binding, nonce: randomBytes(24).toString("hex") };
    const message = { ...asked, ...launch, requireVmgenidReseed: mustReseed };
    const bound = await this.#ask<Bound>("BIND", "BOUND", message, timeoutMs);
    const said = new Map(Object.entries(bound));
    for (const [field, wanted] of Object.entries({ ...asked, engineDigest, nicCount }))
      if (said.get(field) !== wanted)
        throw new GuestRebindError(`${field}_mismatch`, `expected ${wanted}, got ${said.get(field)}`);
    if (mustReseed) this.#checkReseeded(bound);
    if (!bound.chromeReady) throw new GuestRebindError("chrome_not_ready", "Chrome did not start after BIND");
    return bound;
  }
}

/** The way out of a machine without a network card: the connections it makes arrive here and go on to the proxy. */
export class EgressBridge {
  readonly #sockets = new Set<net.Socket>();
  readonly #server: net.Server;
  /** Undefined until it is opened. Once shut, it stays shut. */
  #isOpen?: boolean;

  private constructor(private readonly port: number) {
    this.#server = net.createServer((guest) => this.#join(guest));
  }

  static async start(vsockPath: string, port: number): Promise<EgressBridge> {
    const bridge = new EgressBridge(port);
    bridge.#server.listen(`${vsockPath}_${EGRESS_PORT}`);
    await once(bridge.#server, "listening");
    return bridge;
  }

  #join(guest: net.Socket): void {
    if (!this.#isOpen) return void guest.destroy();
    const proxy = net.connect(this.port, "127.0.0.1");
    for (const [socket, peer] of [
      [guest, proxy],
      [proxy, guest],
    ] as const) {
      this.#sockets.add(socket);
      socket.pipe(peer);
      socket.on("error", () => peer.destroy());
      // After a clean end, what was already received still has to arrive.
      socket.once("close", () => {
        this.#sockets.delete(socket);
        peer.end();
      });
    }
  }

  open(): void {
    this.#isOpen ??= true;
  }
  shut(): void {
    this.#isOpen = false;
    for (const socket of this.#sockets) socket.destroy();
  }
  async close(): Promise<void> {
    this.shut();
    await new Promise((resolve) => this.#server.close(resolve));
  }
}
