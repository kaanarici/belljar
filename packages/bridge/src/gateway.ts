// SPDX-License-Identifier: Apache-2.0
// Raw CDP for drivers such as Playwright. Each command passes the policy and the lease's one writer, and all a
// driver sees of the browser is this lease's own pages.
import {
  ActionRefusalError,
  CatalogOpError,
  type ControlRole,
  ignored,
  record,
  TabError,
  WIRE_LIMITS,
  WS_CLOSE_CODES,
} from "@belljar/contracts";
import { CdpProtocolError, type QuietBrowserControl } from "@belljar/engine";
import type { Writer } from "@belljar/engine/internal";
import { CommandRefused, isObserverEvent, type Params, READS, vetCommand } from "./policy.ts";

const log = ignored("cdp gateway");
const REFUSED = -32003;
const FAILED = -32000;
const FRAME_TOO_LARGE = { code: WS_CLOSE_CODES.BACKPRESSURE, reason: "frame_too_large" };

export interface GatewaySocket {
  send(data: string): void;
  close(code: number, reason: string): void;
}
interface Refusal {
  readonly code: number;
  readonly reason: string;
}

export interface CdpGatewayOptions {
  readonly control: QuietBrowserControl;
  readonly role: ControlRole;
  /** Whose writes these are. Every socket of one grant shares its turn, and ends with it. */
  readonly writerId: string;
  /** Who gave that grant: their next one may go on where a lost socket stopped. */
  readonly writerIssuer?: string;
  readonly allowRawRuntimeEnable?: boolean;
  readonly allowedDownloadDir?: string;
  /** Why it may no longer be used. Asked before every command, event and answer. */
  readonly refusal?: () => Refusal | undefined;
}

interface Client {
  readonly socket: GatewaySocket;
  /** The turn when it connected: its first write loses to whoever wrote since. */
  readonly turn: number;
  /** Told when pages come and go. */
  discovers: boolean;
  /** Attached to every page. Events then say which session they are from. */
  attaches: boolean;
  readonly toldTargets: Set<string>;
  readonly toldSessions: Set<string>;
  running: number;
  leave?: () => void;
}

type TargetInfo = Record<string, unknown> & { readonly targetId: string };
interface Page {
  info: TargetInfo;
  attached?: Promise<string>;
}

export class CdpGateway {
  readonly #control: QuietBrowserControl;
  readonly #writer: Writer;
  readonly #clients = new Map<GatewaySocket, Client>();
  readonly #pages = new Map<string, Page>();
  /** The page each CDP session is of. */
  readonly #sessions = new Map<string, string>();
  readonly #cleanups: readonly (() => void)[];
  #contextId: unknown;
  /** Pages being opened for a driver: whoever opens one also announces it. */
  #opening = 0;
  #isClosed = false;

  private constructor(private readonly options: CdpGatewayOptions) {
    const { control } = options;
    control.assertOpen();
    this.#control = control;
    this.#writer = { kind: "driver", id: options.writerId, issuer: options.writerIssuer };
    const end = () => this.close(WS_CLOSE_CODES.LEASE_ENDED, "lease_ended");
    this.#cleanups = [
      control.onEvent((method, params, sessionId) => this.#onEvent(method, params, sessionId), end),
      control.onClose(end),
    ];
  }

  static async open(options: CdpGatewayOptions): Promise<CdpGateway> {
    const gateway = new CdpGateway(options);
    try {
      await gateway.#adoptActivePage();
      await gateway.#askBrowser("Target.setDiscoverTargets", { discover: true });
    } catch (error) {
      gateway.close(WS_CLOSE_CODES.LEASE_ENDED, "lease_ended");
      throw error;
    }
    return gateway;
  }

  get isClosed(): boolean {
    return this.#isClosed;
  }
  get activeConnections(): number {
    return this.#clients.size;
  }

  // Talking to the browser

  async #askBrowser<T extends Record<string, unknown>>(method: string, params?: Params): Promise<T> {
    return this.#control.send<T>(method, params, { isForBrowser: true });
  }
  async #askPage<T extends Record<string, unknown>>(sessionId: string, method: string, params?: Params) {
    const { allowRawRuntimeEnable } = this.options;
    return this.#control.send<T>(method, params, { sessionId, allowRawRuntimeEnable, isRaw: true });
  }

  #adopt(info: TargetInfo, sessionId?: string): Page {
    const page: Page = this.#pages.get(info.targetId) ?? { info };
    page.info = info;
    if (sessionId) {
      page.attached = Promise.resolve(sessionId);
      this.#sessions.set(sessionId, info.targetId);
    }
    this.#pages.set(info.targetId, page);
    return page;
  }

  async #adoptActivePage(): Promise<Page> {
    const { sessionId } = this.#control;
    const { targetInfo } = await this.#askPage<{ targetInfo: TargetInfo }>(sessionId, "Target.getTargetInfo");
    this.#contextId ??= targetInfo.browserContextId;
    return this.#adopt(targetInfo, sessionId);
  }

  #isOurs({ targetId, type, browserContextId }: TargetInfo): boolean {
    return this.#pages.has(targetId) || (type === "page" && browserContextId === this.#contextId);
  }

  /** The lease's pages as the browser has them now. */
  async #listPages(): Promise<TargetInfo[]> {
    if (!this.#sessions.has(this.#control.sessionId)) await this.#adoptActivePage();
    const { targetInfos } = await this.#askBrowser<{ targetInfos: TargetInfo[] }>("Target.getTargets");
    const ours = targetInfos.filter((info) => this.#isOurs(info));
    for (const info of ours) this.#adopt(info);
    for (const targetId of this.#pages.keys())
      if (!ours.some((info) => info.targetId === targetId)) this.#forget(targetId);
    return ours;
  }

  /** The sessions of the page that is gone. */
  #forget(targetId: string): string[] {
    this.#pages.delete(targetId);
    const sessions = [...this.#sessions].filter(([, id]) => id === targetId).map(([sessionId]) => sessionId);
    for (const sessionId of sessions) this.#sessions.delete(sessionId);
    return sessions;
  }

  async #page(targetId: unknown): Promise<Page> {
    const id = String(targetId);
    if (!this.#pages.has(id)) await this.#listPages();
    const page = this.#pages.get(id);
    if (!page) throw new CommandRefused("Target is not owned by this lease");
    return page;
  }

  /** The page's CDP session, opened once. */
  #attach(page: Page): Promise<string> {
    const { targetId } = page.info;
    page.attached ??= this.#askBrowser<{ sessionId: string }>("Target.attachToTarget", {
      targetId,
      flatten: true,
    }).then(
      ({ sessionId }) => {
        this.#sessions.set(sessionId, targetId);
        return sessionId;
      },
      (error) => {
        page.attached = undefined;
        throw error;
      },
    );
    return page.attached;
  }

  #isOwnSession(sessionId: string): boolean {
    return sessionId === this.#control.sessionId || this.#sessions.has(sessionId);
  }

  // Talking to drivers

  #refusal(): Refusal | undefined {
    if (this.#isClosed) return { code: WS_CLOSE_CODES.LEASE_ENDED, reason: "lease_ended" };
    try {
      this.#control.assertOpen();
    } catch {
      return { code: WS_CLOSE_CODES.LEASE_ENDED, reason: "lease_ended" };
    }
    return this.options.refusal?.();
  }

  #drop(client: Client, { code, reason }: Refusal): void {
    if (this.#clients.get(client.socket) !== client) return;
    this.detach(client.socket);
    client.socket.close(code, reason);
  }

  #send(client: Client, message: object): void {
    const text = JSON.stringify(message);
    const refusal =
      this.#refusal() ??
      (Buffer.byteLength(text) > WIRE_LIMITS.MAX_CDP_FRAME_BYTES ? FRAME_TOO_LARGE : undefined);
    if (refusal) this.#drop(client, refusal);
    if (!this.#clients.has(client.socket)) return;
    try {
      client.socket.send(text);
    } catch (error) {
      log(error);
      this.#drop(client, { code: WS_CLOSE_CODES.BACKPRESSURE, reason: "backpressure" });
    }
  }

  #tellCreated(targetInfo: TargetInfo, clients: Iterable<Client> = this.#clients.values()): void {
    for (const client of clients) {
      if (!client.discovers || client.toldTargets.has(targetInfo.targetId)) continue;
      client.toldTargets.add(targetInfo.targetId);
      this.#send(client, { method: "Target.targetCreated", params: { targetInfo } });
    }
  }
  #tellAttached(sessionId: string, targetInfo: TargetInfo, only?: Client): void {
    for (const client of only ? [only] : this.#clients.values()) {
      if (!client.attaches || client.toldSessions.has(sessionId)) continue;
      client.toldSessions.add(sessionId);
      const params = { sessionId, targetInfo, waitingForDebugger: false };
      this.#send(client, { method: "Target.attachedToTarget", params });
    }
  }
  #tellDetached(sessionId: string, targetId: string | undefined): void {
    for (const client of this.#clients.values())
      if (client.toldSessions.delete(sessionId))
        this.#send(client, { method: "Target.detachedFromTarget", params: { sessionId, targetId } });
  }

  #onEvent(method: string, params: Params, sessionId: string | undefined): void {
    if (!sessionId) this.#onTargetEvent(method, params);
    if (!sessionId || !this.#isOwnSession(sessionId) || method.startsWith("Fetch.")) return;
    // Those are for people, with every secret in them.
    if (method === "Page.screencastFrame" && this.#control.hasSecrets) return;
    if (this.options.role === "observer" && !isObserverEvent(method)) return;
    for (const client of this.#clients.values()) {
      const isNamed = client.attaches || sessionId !== this.#control.sessionId;
      this.#send(client, { method, params, sessionId: isNamed ? sessionId : undefined });
    }
  }

  #onTargetEvent(method: string, params: Params): void {
    const info = params.targetInfo as TargetInfo | undefined;
    const targetId = String(params.targetId);
    switch (method) {
      case "Target.targetCreated": {
        if (!info || !this.#isOurs(info)) return;
        const page = this.#adopt(info);
        this.#tellCreated(info);
        if (!this.#opening && [...this.#clients.values()].some(({ attaches }) => attaches))
          this.#attach(page)
            .then((sessionId) => this.#tellAttached(sessionId, page.info))
            .catch(log);
        return;
      }
      case "Target.targetInfoChanged":
        if (!info || !this.#isOurs(info)) return;
        this.#adopt(info);
        for (const client of this.#clients.values())
          if (client.discovers || client.attaches) this.#send(client, { method, params });
        return;
      case "Target.targetDestroyed":
        if (!this.#pages.has(targetId)) return;
        for (const sessionId of this.#forget(targetId)) this.#tellDetached(sessionId, targetId);
        for (const client of this.#clients.values())
          if (client.toldTargets.delete(targetId) || client.discovers) this.#send(client, { method, params });
        return;
      case "Target.detachedFromTarget": {
        const sessionId = String(params.sessionId);
        const page = this.#pages.get(this.#sessions.get(sessionId) ?? "");
        if (!this.#sessions.delete(sessionId)) return;
        if (page) page.attached = undefined;
        this.#tellDetached(sessionId, page?.info.targetId);
      }
    }
  }

  // Commands

  /** Runs one message and answers it. Never rejects. */
  async handle(socket: GatewaySocket, message: string): Promise<void> {
    const client = this.#clients.get(socket);
    if (!client) return;
    const refusal = this.#refusal();
    if (refusal) return this.#drop(client, refusal);
    if (Buffer.byteLength(message) > WIRE_LIMITS.MAX_CDP_FRAME_BYTES)
      return this.#drop(client, FRAME_TOO_LARGE);
    let command: Params | undefined;
    let id: unknown = null;
    const fail = (code: number, reason: string) =>
      id !== undefined &&
      this.#send(client, { id, sessionId: command?.sessionId, error: { code, message: reason } });
    try {
      command = record(JSON.parse(message));
    } catch {
      fail(-32700, "Parse error");
      return;
    }
    const { method, sessionId } = command ?? {};
    if (command) id = typeof command.id === "number" ? command.id : undefined;
    if (typeof method !== "string") {
      id ??= null;
      fail(-32600, "Invalid Request: expected an object with a method");
      return;
    }
    if (client.running >= WIRE_LIMITS.MAX_CDP_IN_FLIGHT) {
      fail(FAILED, "Too many in-flight CDP commands");
      return;
    }
    client.running += 1;
    try {
      const session = typeof sessionId === "string" ? sessionId : undefined;
      const result = await this.#run(client, method, record(command?.params) ?? {}, session);
      if (id !== undefined) this.#send(client, { id, result, sessionId });
    } catch (error) {
      if (error instanceof CommandRefused) fail(REFUSED, error.message);
      else if (error instanceof ActionRefusalError) fail(REFUSED, `${error.reason}: ${error.message}`);
      else if (error instanceof CatalogOpError) fail(REFUSED, `${error.reason}: ${error.message}`);
      else if (error instanceof TabError) fail(REFUSED, "Cannot close foreign or last lease target");
      else if (error instanceof CdpProtocolError) fail(error.cdpCode, "cdp_protocol_error");
      else {
        log(error);
        fail(FAILED, "cdp_dispatch_failed");
      }
    } finally {
      client.running -= 1;
    }
  }

  async #run(client: Client, sent: string, given: Params, sessionId?: string): Promise<unknown> {
    const { method, params } = vetCommand(sent, given, this.options);
    const run = () => this.#dispatch(client, method, params, sessionId);
    if (this.options.role !== "owner" || READS.has(method)) return run();
    using ticket = this.#control.writers.enter(this.#writer, client.turn);
    ticket.wrote();
    // However many round trips it takes, nothing of it reaches the browser once someone else has control.
    return await ticket.run(run);
  }

  async #dispatch(client: Client, method: string, params: Params, sessionId?: string): Promise<unknown> {
    const session = sessionId ?? this.#control.sessionId;
    if (!this.#isOwnSession(session)) throw new CommandRefused("Session is not owned by this lease");
    switch (method) {
      case "Page.startScreencast":
        if (this.#control.hasSecrets)
          throw new CommandRefused("No screencast in a session with secrets: take PNG screenshots instead");
        break;
      case "Browser.getVersion":
      case "Browser.setDownloadBehavior":
        return this.#askBrowser(method, params);
      case "Target.getTargets":
        return { targetInfos: await this.#listPages() };
      case "Target.getTargetInfo": {
        const page = params.targetId === undefined ? undefined : await this.#page(params.targetId);
        const asked = page ? await page.attached : session;
        return asked ? this.#askPage(asked, method) : { targetInfo: page?.info };
      }
      case "Target.getBrowserContexts":
        return { browserContextIds: [] };
      case "Target.setDiscoverTargets":
        client.discovers = Boolean(params.discover);
        if (client.discovers) for (const info of await this.#listPages()) this.#tellCreated(info, [client]);
        return {};
      case "Target.setAutoAttach":
        // Asked of a page it is about frames and workers, which stay with the lease.
        if (sessionId) return {};
        client.attaches = Boolean(params.autoAttach) && params.flatten !== false;
        if (params.autoAttach)
          for (const info of await this.#listPages())
            this.#tellAttached(await this.#attach(await this.#page(info.targetId)), info, client);
        return {};
      case "Target.attachToTarget": {
        const page = await this.#page(params.targetId);
        const attached = await this.#attach(page);
        client.attaches = true;
        this.#tellAttached(attached, page.info, client);
        return { sessionId: attached };
      }
      case "Target.detachFromTarget":
        client.toldSessions.delete(String(params.sessionId ?? sessionId));
        return {};
      case "Target.createTarget":
        return this.#createTarget(params);
      case "Target.closeTarget": {
        const { info } = await this.#page(params.targetId);
        await this.#control.closeTab(info.targetId);
        this.#onTargetEvent("Target.targetDestroyed", { targetId: info.targetId });
        return { success: true };
      }
      case "Target.activateTarget":
        await this.#control.switchTab((await this.#page(params.targetId)).info.targetId);
        return {};
    }
    const result = await this.#askPage(session, method, params);
    const targetId = this.#sessions.get(session);
    if (method === "Page.bringToFront" && targetId && session !== this.#control.sessionId)
      await this.#control.switchTab(targetId).catch(log);
    return result;
  }

  async #createTarget({ url, background }: Params): Promise<{ targetId: string }> {
    this.#opening += 1;
    try {
      const { targetId } = await this.#askBrowser<{ targetId: string }>("Target.createTarget", {
        url: "about:blank",
        browserContextId: this.#contextId,
      });
      const page = this.#adopt({ targetId, type: "page", browserContextId: this.#contextId });
      if (background !== true) await this.#control.switchTab(targetId);
      const sessionId = background === true ? await this.#attach(page) : this.#control.sessionId;
      const { targetInfo } = await this.#askPage<{ targetInfo: TargetInfo }>(
        sessionId,
        "Target.getTargetInfo",
      );
      this.#adopt(targetInfo, sessionId);
      this.#tellCreated(targetInfo);
      this.#tellAttached(sessionId, targetInfo);
      if (url !== undefined && url !== "about:blank")
        await this.#askPage(sessionId, "Page.navigate", { url });
      return { targetId };
    } finally {
      this.#opening -= 1;
    }
  }

  // What endpoints use

  /** Why the socket is not let in, if it is not. */
  attach(socket: GatewaySocket): Refusal | undefined {
    const refusal = this.#refusal();
    if (refusal) return refusal;
    const { writers } = this.#control;
    const client: Client = {
      socket,
      turn: writers.turn,
      discovers: false,
      attaches: false,
      toldTargets: new Set(),
      toldSessions: new Set(),
      running: 0,
    };
    const done = this.#control.use();
    client.leave = done;
    if (this.options.role === "owner") {
      const { id } = this.#writer;
      const revoked = { code: WS_CLOSE_CODES.SCOPE_OR_REVOKED, reason: "control_revoked" };
      const remove = writers.addChannel(id, () => this.#drop(client, revoked));
      client.leave = () => {
        done();
        remove();
        writers.release(id);
      };
    }
    this.#clients.set(socket, client);
    return undefined;
  }

  detach(socket: GatewaySocket): void {
    const client = this.#clients.get(socket);
    this.#clients.delete(socket);
    client?.leave?.();
  }

  async version(webSocketDebuggerUrl: string): Promise<Record<string, unknown>> {
    const { product, userAgent, protocolVersion } =
      await this.#askBrowser<Record<string, string>>("Browser.getVersion");
    return {
      Browser: product,
      "Protocol-Version": protocolVersion,
      "User-Agent": userAgent,
      webSocketDebuggerUrl,
    };
  }

  async list(webSocketDebuggerUrl: string): Promise<Record<string, unknown>[]> {
    const pages = await this.#listPages();
    return pages.map(({ targetId: id, type, title, url }) => ({
      id,
      type,
      title,
      url,
      webSocketDebuggerUrl,
    }));
  }

  close(code: number, reason: string): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    for (const cleanup of this.#cleanups) cleanup();
    for (const client of this.#clients.values()) this.#drop(client, { code, reason });
  }
}
