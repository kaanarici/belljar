// SPDX-License-Identifier: Apache-2.0
// Which commands programs may send to the browser: everything within a page, and nothing beyond it. And what is taken
// out of the browser's messages to them.
import { expect, test } from "bun:test";
import { hideHttpOnlyCookies } from "../src/policy/cookies.ts";
import { whyRefused } from "../src/policy/devtools-commands.ts";

const why = (method: string, params = {}, more = {}) =>
  whyRefused({ method, params, isForBrowser: false, hasExtension: false, ...more });

test("commands for a page are allowed, and commands that are not listed are refused", () => {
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
    expect([method, why(method)]).toEqual([method, `${method} is not allowed in a room`]);
});

test("commands that bypass the request gate, accept any certificate or take over the gate are refused", () => {
  for (const method of [
    "Network.loadNetworkResource",
    "Security.setIgnoreCertificateErrors",
    "Security.handleCertificateError",
    "Security.setOverrideCertificateErrors",
    "Page.setDownloadBehavior",
  ])
    expect(why(method)).toContain("is not allowed in a room");
  expect(why("Fetch.enable", {}, { isForBrowser: true })).toContain("is not allowed in a room");
});

test("a page can open only web addresses, and gets files only through its own file input", () => {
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
  // Otherwise commands for the target would arrive wrapped in other commands, and would not be checked.
  expect(why("Target.attachToTarget", { targetId: "x" })).toContain("flatten");
});

test("an extension can be found only in a room that has one", () => {
  const inside = { hasExtension: true };
  expect(why("Extensions.getExtensions", {}, inside)).toBeUndefined();
  expect(why("Extensions.getExtensions")).toBeDefined();
  expect(why("Target.createTarget", { url: "chrome-extension://a/b" }, inside)).toBeUndefined();
  expect(why("Extensions.loadUnpacked", {}, inside)).toBeDefined();
});

test("the value of an HttpOnly cookie is hidden however the site writes the name of the header", () => {
  for (const name of ["set-cookie", "Set-Cookie", "SET-COOKIE"]) {
    const line = `${name}: sid=value-of-the-session; Path=/; HttpOnly`;
    const headers = { [name]: line.slice(name.length + 2), Server: "x" };
    const event = { method: "Network.responseReceivedExtraInfo", params: { headers, headersText: line } };
    const shown = hideHttpOnlyCookies(JSON.stringify(event));
    expect(shown).not.toContain("value-of-the-session");
    expect(shown.match(/sid=\(HttpOnly: stays in the browser\)/g)).toHaveLength(2);
  }
});
