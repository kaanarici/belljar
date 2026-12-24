// SPDX-License-Identifier: Apache-2.0
// Which commands programs may send to the browser: all of a page, and nothing that reaches past it.
import { expect, test } from "bun:test";
import { whyRefused } from "../src/policy/devtools-commands.ts";

const why = (method: string, params = {}, more = {}) =>
  whyRefused({ method, params, isForBrowser: false, hasExtension: false, ...more });

test("what a page can do is allowed, and what nobody has listed is not", () => {
  for (const method of [
    "Page.captureScreenshot",
    "Runtime.evaluate",
    "Fetch.enable",
    "Target.getTargets",
    "WebMCP.enable",
  ])
    expect([method, why(method)]).toEqual([method, undefined]);
  for (const method of [
    "Tracing.start",
    "SystemInfo.getInfo",
    "Extensions.loadUnpacked",
    "Brand.new",
    "toString",
  ])
    expect([method, why(method)]).toEqual([method, `${method} reaches out of the room`]);
});

test("what loads past the request gate, trusts any certificate or takes the gate itself is refused", () => {
  for (const method of [
    "Network.loadNetworkResource",
    "Security.setIgnoreCertificateErrors",
    "Security.handleCertificateError",
    "Security.setOverrideCertificateErrors",
    "Page.setDownloadBehavior",
  ])
    expect(why(method)).toContain("reaches out of the room");
  expect(why("Fetch.enable", {}, { isForBrowser: true })).toContain("reaches out of the room");
});

test("a page goes to the web only, and a file only by a page's own input", () => {
  for (const method of ["Page.navigate", "Target.createTarget"]) {
    expect(why(method, { url: "https://shop.example" })).toBeUndefined();
    for (const url of [
      "file:///etc/passwd",
      "chrome://settings",
      "view-source:file:///x",
      "chrome-extension://a/b",
    ])
      expect(why(method, { url })).toBe(`${url} is not a page of the web`);
  }
  expect(why("Input.dispatchDragEvent", { data: { files: ["/etc/passwd"] } })).toContain(
    "cannot carry files",
  );
  // Without this, commands for the target would come wrapped in others and nobody would look at them.
  expect(why("Target.attachToTarget", { targetId: "x" })).toContain("flatten");
});

test("an extension is found in a room that has one", () => {
  const inside = { hasExtension: true };
  expect(why("Extensions.getExtensions", {}, inside)).toBeUndefined();
  expect(why("Extensions.getExtensions")).toBeDefined();
  expect(why("Target.createTarget", { url: "chrome-extension://a/b" }, inside)).toBeUndefined();
  expect(why("Extensions.loadUnpacked", {}, inside)).toBeDefined();
});
