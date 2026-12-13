import type { BrowserControl } from "@belljar/contracts";
import { getGuardedControlBridge, type ReadOnlyDomProbe } from "@belljar/engine/internal";

export interface CdpSessionBridge {
  readonly sessionId: string;
  readonly isClosed: boolean;
  assertActive(): void;
  assertMutation(verb: string): void;
  runReadOnlyProbe<T = unknown>(probe: ReadOnlyDomProbe): Promise<T>;
  getLastMainDocumentStatus(): number | undefined;
  getLastMainDocumentHeaders(): Record<string, string> | undefined;
  onControlClose(listener: () => void): () => void;
  send<T extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
  sendBrowser<T extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
  on(method: string, handler: (params: Record<string, unknown>) => void): () => void;
  onAny(method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void): () => void;
}

export function extractCdpBridge(control: BrowserControl): CdpSessionBridge | null {
  const handle = getGuardedControlBridge(control);
  if (!handle) {
    return null;
  }

  return {
    // Read live: the active tab's session changes on switchTab/openTab.
    get sessionId(): string {
      return handle.sessionId;
    },
    get isClosed(): boolean {
      return handle.isClosed;
    },
    assertActive(): void {
      handle.assertControlActive();
    },
    assertMutation(verb: string): void {
      handle.assertControlMutation(verb);
    },
    runReadOnlyProbe<T = unknown>(probe: ReadOnlyDomProbe): Promise<T> {
      return handle.runReadOnlyProbe<T>(probe);
    },
    getLastMainDocumentStatus(): number | undefined {
      return handle.getLastMainDocumentStatus();
    },
    getLastMainDocumentHeaders(): Record<string, string> | undefined {
      return handle.getLastMainDocumentHeaders();
    },
    onControlClose(listener: () => void): () => void {
      return handle.onClose(listener);
    },
    send<T extends Record<string, unknown> = Record<string, unknown>>(
      method: string,
      params?: Record<string, unknown>,
    ): Promise<T> {
      return handle.dispatchGuardedCdp<T>(method, params, { scope: "session" });
    },
    sendBrowser<T extends Record<string, unknown> = Record<string, unknown>>(
      method: string,
      params?: Record<string, unknown>,
    ): Promise<T> {
      return handle.dispatchGuardedCdp<T>(method, params, { scope: "browser" });
    },
    on(method: string, handler: (params: Record<string, unknown>) => void): () => void {
      return handle.subscribeGuardedEvents((_m, params) => handler(params), {
        method,
        sessionOnly: true,
      });
    },
    onAny(
      method: string,
      handler: (params: Record<string, unknown>, sessionId?: string) => void,
    ): () => void {
      return handle.subscribeGuardedEvents((_m, params, sid) => handler(params, sid), {
        method,
        sessionOnly: false,
      });
    },
  };
}
