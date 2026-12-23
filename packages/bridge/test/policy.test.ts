// SPDX-License-Identifier: Apache-2.0
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandRefused, vetCommand } from "../src/policy.ts";

const root = mkdtempSync(join(tmpdir(), "belljar-policy-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const downloads = join(root, "downloads");
mkdirSync(downloads);
const owner = { role: "owner", allowedDownloadDir: downloads } as const;
const playwright = { ...owner, allowRawRuntimeEnable: true } as const;
const observer = { role: "observer" } as const;
const isAllowed = (
  method: string,
  params: object = {},
  options: Parameters<typeof vetCommand>[2] = owner,
) => {
  try {
    vetCommand(method, params as never, options);
    return true;
  } catch (error) {
    if (error instanceof CommandRefused) return false;
    throw error;
  }
};

describe("what a driver may send", () => {
  test("an observer reads and changes nothing", () => {
    for (const method of ["DOM.getDocument", "Page.getFrameTree", "Target.setDiscoverTargets"])
      expect(isAllowed(method, {}, observer), method).toBe(true);
    for (const method of [
      "Page.navigate",
      "Input.dispatchMouseEvent",
      "Runtime.evaluate",
      "Runtime.enable",
      "Network.setCookie",
      "Audits.enable",
      "Target.createTarget",
    ])
      expect(isAllowed(method, { url: "https://example.test" }, observer), method).toBe(false);
  });

  test("an owner drives pages, not the host or the browser itself", () => {
    for (const method of [
      "Runtime.evaluate",
      "Input.dispatchMouseEvent",
      "Network.setCookie",
      "Target.closeTarget",
    ])
      expect(isAllowed(method), method).toBe(true);
    for (const method of [
      "SystemInfo.getInfo",
      "Browser.close",
      "Browser.getBrowserCommandLine",
      "Target.exposeDevToolsProtocol",
      "Target.createBrowserContext",
      "Fetch.enable",
      "IO.read",
      "Tracing.start",
      "Debugger.enable",
      "Input.setInterceptDrags",
      "Page.handleFileChooser",
      "DOM.getFileInfo",
      "Network.setRequestInterception",
      "Network.continueInterceptedRequest",
      "Network.loadNetworkResource",
      "Nonsense",
    ])
      expect(isAllowed(method), method).toBe(false);
  });

  test("commands pages can notice need the playwright mode, and only those come with it", () => {
    for (const method of ["Runtime.enable", "Audits.enable", "Performance.enable"]) {
      expect(isAllowed(method), method).toBe(false);
      expect(isAllowed(method, {}, playwright), method).toBe(true);
    }
    for (const method of ["Audits.disable", "Audits.getEncodedResponse", "Performance.getMetrics"])
      expect(isAllowed(method, {}, playwright), method).toBe(false);
  });

  test("extensions stay confined, and say why", () => {
    expect(() => vetCommand("Extensions.loadUnpacked", { path: "/tmp/x" }, playwright)).toThrow(
      /extension_confinement_unavailable/,
    );
  });

  test("only web pages open", () => {
    for (const url of ["https://example.test", "http://127.0.0.1:1", "about:blank"])
      expect(isAllowed("Page.navigate", { url }), url).toBe(true);
    for (const url of ["file:///etc/passwd", "chrome://settings", "javascript:1", "", undefined])
      expect(isAllowed("Page.navigate", { url }), String(url)).toBe(false);
    expect(isAllowed("Target.createTarget")).toBe(true);
    expect(isAllowed("Target.createTarget", { url: "file:///etc/passwd" })).toBe(false);
  });

  test("downloads go to the session's folder whatever path a driver names", () => {
    for (const method of ["Browser.setDownloadBehavior", "Page.setDownloadBehavior"])
      expect(vetCommand(method, { behavior: "allow", downloadPath: "/etc" }, owner)).toEqual({
        method: "Browser.setDownloadBehavior",
        params: { behavior: "allowAndName", eventsEnabled: true, downloadPath: downloads },
      });
    expect(
      vetCommand("Browser.setDownloadBehavior", { behavior: "deny", downloadPath: "/etc" }, owner),
    ).toEqual({
      method: "Browser.setDownloadBehavior",
      params: { behavior: "deny" },
    });
    const without = { role: "owner" } as const;
    expect(isAllowed("Browser.setDownloadBehavior", { behavior: "allow" }, without)).toBe(false);
    // Playwright cannot connect when this is refused, so there it is answered, and nothing is saved.
    const asked = { behavior: "allowAndName", downloadPath: "/etc", eventsEnabled: true };
    expect(
      vetCommand("Browser.setDownloadBehavior", asked, { ...without, allowRawRuntimeEnable: true }).params,
    ).toEqual({ behavior: "deny", eventsEnabled: true });
  });

  test("files come from the session's folder, not through links out of it", () => {
    const outside = join(root, "secret.txt");
    const inside = join(downloads, "ok.txt");
    const link = join(downloads, "link.txt");
    writeFileSync(outside, "secret");
    writeFileSync(inside, "ok");
    symlinkSync(outside, link);
    const mayRead = (...files: unknown[]) => isAllowed("DOM.setFileInputFiles", { files });
    expect(mayRead(inside)).toBe(true);
    for (const file of [outside, link, join(downloads, "..", "secret.txt"), "/etc/passwd", 7, "a\0b"])
      expect(mayRead(inside, file), String(file)).toBe(false);
    expect(isAllowed("DOM.setFileInputFiles", { files: [inside] }, { role: "owner" })).toBe(false);
  });

  test("a drag carries text, never a file", () => {
    const mayDrag = (data: unknown) =>
      isAllowed("Input.dispatchDragEvent", { type: "drop", x: 1, y: 1, data });
    expect(mayDrag({ items: [{ mimeType: "text/plain", data: "hello" }], files: [] })).toBe(true);
    expect(mayDrag({ items: [{ mimeType: "text/uri-list", data: "https://example.test" }] })).toBe(true);
    for (const data of [
      undefined,
      { items: [], files: ["/etc/passwd"] },
      { items: [], files: "/etc/passwd" },
      { items: "x" },
      { items: [{ mimeType: "text/uri-list", data: "file:///etc/passwd" }] },
      { items: [{ mimeType: "text/x-moz-url", data: "https://ok.test\n file:///etc/passwd" }] },
      { items: [{ mimeType: "text/html", data: "<b>", baseURL: "file:///etc/" }] },
    ])
      expect(mayDrag(data), JSON.stringify(data)).toBe(false);
  });
});
