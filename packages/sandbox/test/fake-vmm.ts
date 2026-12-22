// SPDX-License-Identifier: Apache-2.0
// A Firecracker that is nothing but its API, with a guest that says what a test has it say. All that talks to it
// is real, over the same Unix sockets.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeChrome } from "../../engine/test/fake-chrome.ts";
import { GUEST_INIT_PROTOCOL } from "../src/guest.ts";
import type { Running } from "../src/host.ts";
import {
  type CohortManifestPayload,
  generateManifestSigningKeyPair,
  signCohortManifest,
} from "../src/manifest.ts";
import type { VmmRequest } from "../src/microvm.ts";

export const CHROME_DIGEST = `sha256:${"c".repeat(64)}`;

export interface Behavior {
  /** Laid over what the guest answers. */
  readonly ready?: object;
  readonly prewarmed?: object;
  readonly bound?: object;
  readonly version?: string;
  /** How often it survives being killed. */
  survives?: number;
  /** Awaited before a machine starts, however it is started. */
  readonly beforeStart?: () => Promise<unknown>;
  /** Whether the tab a waiting Chrome has open can be used. */
  readonly isTabBroken?: boolean;
}

// biome-ignore lint/suspicious/noExplicitAny: a test knows what it sent
type Message = Record<string, any>;
let lastPid = 900_000;

export class FakeVm implements Running {
  readonly pid = ++lastPid;
  /** `PUT /drives/root` and the like. */
  readonly calls: string[] = [];
  readonly bodies: Record<string, Message> = {};
  readonly chrome: FakeChrome;
  prewarm?: Message;
  binding?: Message;
  #isAlive = true;
  #isCopy = false;
  #hasChrome = false;
  #cards = 0;
  readonly #links = new Set<net.Socket>();
  readonly #guest = net.createServer((link) => this.#talk(link));
  readonly #api = http.createServer((req, res) => void this.#answer(req, res));

  constructor(
    readonly request: VmmRequest,
    private readonly behavior: Behavior,
  ) {
    this.chrome = new FakeChrome({
      "Target.createTarget": { targetId: "new" },
      "Target.attachToTarget": { sessionId: "sess-new" },
      "Emulation.setUserAgentOverride": ({ sessionId }) => {
        if (behavior.isTabBroken && sessionId === "sess-waiting") throw new Error("Session not found");
        return {};
      },
    });
  }

  async listen(): Promise<this> {
    this.#api.listen(this.request.apiSocketPath);
    await once(this.#api, "listening");
    return this;
  }
  isAlive = () => this.#isAlive;
  async kill(): Promise<boolean> {
    if ((this.behavior.survives ?? 0) > 0) {
      this.behavior.survives = (this.behavior.survives ?? 0) - 1;
      return false;
    }
    this.die();
    return true;
  }
  /** As when the kernel kills it. */
  die(): void {
    this.#isAlive = false;
    this.hangUp();
    this.#api.close();
    this.#guest.close();
  }
  hangUp(): void {
    for (const link of this.#links) link.destroy();
  }

  get #vsock(): string {
    return join(this.request.workDir, this.bodies["PUT /vsock"]?.uds_path);
  }
  /** A request of its Chrome, by the way out it was given. */
  fetch(url: string): Promise<{ status?: number; body: string }> {
    const { promise, resolve, reject } = Promise.withResolvers<{ status?: number; body: string }>();
    const headers = { host: new URL(url).host, connection: "close" };
    const request = http.request({ socketPath: `${this.#vsock}_5002`, path: url, headers }, async (reply) =>
      resolve({ status: reply.statusCode, body: Buffer.concat(await reply.toArray()).toString() }),
    );
    request.on("error", reject).end();
    return promise;
  }

  async #answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const raw = Buffer.concat(await req.toArray()).toString();
    const call = `${req.method} ${req.url}`;
    const body: Message = raw ? JSON.parse(raw) : {};
    this.calls.push(call);
    this.bodies[call] = body;
    const { version = "1.18.0", beforeStart } = this.behavior;
    switch (call) {
      case "GET /version":
        return void res.end(JSON.stringify({ firecracker_version: version }));
      case "PUT /boot-source":
        this.#hasChrome = body.boot_args.includes("BELLJAR_WARM_CHROME=1");
        break;
      case "PUT /network-interfaces/eth0":
        this.#cards += 1;
        break;
      case "PUT /snapshot/create":
        writeFileSync(body.snapshot_path, JSON.stringify(this.bodies["PUT /vsock"]));
        writeFileSync(body.mem_file_path, "memory");
        // Every connection into a machine breaks when it is frozen.
        this.hangUp();
        break;
      case "PUT /snapshot/load":
        this.bodies["PUT /vsock"] = JSON.parse(readFileSync(body.snapshot_path, "utf8"));
        this.#isCopy = true;
        await beforeStart?.();
        this.#guest.listen(this.#vsock);
        break;
      case "PUT /actions":
        await beforeStart?.();
        this.#guest.listen(this.#vsock);
        break;
    }
    res.writeHead(204).end();
  }

  #talk(link: net.Socket): void {
    const { ready, prewarmed, bound } = this.behavior;
    this.#links.add(link.on("close", () => this.#links.delete(link)).on("error", () => {}));
    const say = (message: string | Message) =>
      link.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`);
    const facts = () => ({
      protocol: GUEST_INIT_PROTOCOL,
      vmgenidForkCount: this.#isCopy ? 1 : 0,
      crngReseeded: true,
      nicCount: this.#cards,
      chromePrewarmed: this.#hasChrome,
    });
    let hear = (line: string): unknown => {
      if (line === "CONNECT 5001") {
        say("OK 1073741824");
        return say({ type: "GUEST_READY", ...facts(), prewarmCapable: true, ...ready });
      }
      const message: Message = JSON.parse(line);
      if (message.type === "PREWARM") {
        this.prewarm = message;
        this.#hasChrome = true;
        return say({ type: "PREWARMED", ...facts(), chromeReady: true, ...prewarmed });
      }
      this.binding = message;
      const { leaseId, generation, nonce, imageDigest } = message;
      say({
        type: "BOUND",
        ...facts(),
        leaseId,
        generation,
        nonce,
        imageDigest,
        engineDigest: CHROME_DIGEST,
        engineVersion: "159.0.8154.58",
        chromeReady: true,
        preattachedSessionId: this.#hasChrome ? "sess-waiting" : undefined,
        ...bound,
      });
      hear = this.chrome.over(say);
    };
    let rest = "";
    link.on("data", (chunk) => {
      const lines = `${rest}${chunk}`.split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) hear(line);
    });
  }
}

/** Starts such machines and keeps them for a test to look at. */
export function fakeFirecracker(behavior: Behavior = {}) {
  const vms: FakeVm[] = [];
  const spawnVmm = async (request: VmmRequest) => {
    const vm = await new FakeVm(request, behavior).listen();
    vms.push(vm);
    return vm;
  };
  return { vms, spawnVmm };
}

/** A kernel and a disk, signed. */
export function fakeImage(more: Partial<CohortManifestPayload> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "belljar-image-"));
  const [kernelPath, rootfsPath] = [join(dir, "vmlinux"), join(dir, "rootfs.ext4")];
  const file = (path: string) => {
    const content = randomBytes(1_024);
    writeFileSync(path, content);
    return new Bun.CryptoHasher("sha256").update(content).digest("hex");
  };
  const payload: CohortManifestPayload = {
    version: "1.0",
    cohortId: "test",
    hostArch: "x86_64",
    firecrackerVersion: "1.18.0",
    kernelPath,
    kernelSha256: file(kernelPath),
    rootfsPath,
    rootfsSha256: file(rootfsPath),
    chromeDigest: CHROME_DIGEST,
    chromeVersion: "159.0.8154.58",
    renderProfileDigest: "any",
    guestInitProtocol: GUEST_INIT_PROTOCOL,
    issuedAt: "2026-12-22T00:00:00.000Z",
    ...more,
  };
  const keys = generateManifestSigningKeyPair();
  return {
    payload,
    keys,
    manifest: signCohortManifest(payload, keys.privateKeyPem),
    manifestPublicKeyPem: keys.publicKeyPem,
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}
