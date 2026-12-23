// SPDX-License-Identifier: Apache-2.0
// What covering costs a session without secrets, when a picture is refused, and how a PNG is painted over. Real
// pages are in runtime/test/screenshot-secrets.test.ts.
import { describe, expect, test } from "bun:test";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { SecretVault } from "../src/egress.ts";
import { coverPng } from "../src/png-cover.ts";
import { FakeChrome } from "./fake-chrome.ts";

const vaultWith = (code: string) => {
  const vault = new SecretVault();
  vault.register("code", code, { allowedOrigins: ["https://a.example"] });
  return vault;
};
const said = (error: string) => () => {
  throw new Error(error);
};

describe("a picture of a session", () => {
  test("without secrets costs one command, as it always did", async () => {
    for (const secretVault of [undefined, new SecretVault()]) {
      const chrome = new FakeChrome({ "Page.captureScreenshot": { data: "AAAA" } });
      const control = await chrome.control({ secretVault });
      const before = chrome.asked.length;
      expect(Buffer.from(await control.screenshot()).toString("base64")).toBe("AAAA");
      expect(chrome.asked.slice(before).map(({ method }) => method)).toEqual(["Page.captureScreenshot"]);
    }
  });

  test("is refused, with the reason, if nobody can say what is on the page", async () => {
    const chrome = new FakeChrome({
      "Page.captureScreenshot": { data: "AAAA" },
      "DOMSnapshot.captureSnapshot": said("the page is gone"),
    });
    const control = await chrome.control({ secretVault: vaultWith("482913") });
    await expect(control.screenshot()).rejects.toMatchObject({
      code: "operation_busy",
      reason: "secret_search_failed",
      retryable: true,
      message: expect.stringContaining("the page did not say what is on it"),
    });
  });

  test("is refused if it cannot be painted over", async () => {
    const strings = ["#text", "visible", "1", "482913", "static", "block", "rgba(0, 0, 0, 0)"];
    const nodes = { parentIndex: [-1], nodeName: [0], nodeValue: [3], backendNodeId: [5], attributes: [[]] };
    const layout = { nodeIndex: [0], styles: [[1, 2, 4, 5, 1, 6]], bounds: [[0, 0, 60, 20]], text: [3] };
    const textBoxes = { layoutIndex: [0], bounds: [[0, 0, 60, 20]], start: [0], length: [6] };
    const chrome = new FakeChrome({
      "Page.captureScreenshot": { data: "AAAA" },
      "DOMSnapshot.captureSnapshot": { documents: [{ frameId: 0, nodes, layout, textBoxes }], strings },
    });
    chrome.page = () => ({ ratio: 1, zoom: 1, x: 0, y: 0, width: 100, height: 100 });
    const control = await chrome.control({ secretVault: vaultWith("482913") });
    expect(await control.showsSecret(AbortSignal.timeout(1_000))).toBe(true);
    await expect(control.screenshot()).rejects.toMatchObject({ reason: "secret_cover_failed" });
  });

  const empty = {
    documents: [
      {
        frameId: 0,
        nodes: { parentIndex: [], nodeName: [], nodeValue: [], backendNodeId: [], attributes: [] },
        layout: { nodeIndex: [], styles: [], bounds: [], text: [] },
        textBoxes: { layoutIndex: [], bounds: [], start: [], length: [] },
      },
    ],
    strings: [""],
  };
  for (const method of ["Page.captureScreenshot", "DOMSnapshot.captureSnapshot", "Runtime.evaluate"])
    test(`is refused in time if Chrome never answers ${method}`, async () => {
      const chrome = new FakeChrome({
        "Page.captureScreenshot": { data: "AAAA" },
        "DOMSnapshot.captureSnapshot": empty,
      });
      const control = await chrome.control({ secretVault: vaultWith("482913") });
      chrome.hold(method);
      const signal = AbortSignal.timeout(50);
      await expect(control.send("Page.captureScreenshot", {}, { signal })).rejects.toMatchObject({
        code: "operation_busy",
        reason: "picture_timed_out",
        message: expect.stringContaining("so a registered secret might be readable in it"),
      });
    });

  test("is refused in time if a page never takes the rules for a new secret", async () => {
    const chrome = new FakeChrome({ "Page.captureScreenshot": { data: "AAAA" } });
    const vault = new SecretVault();
    const control = await chrome.control({ secretVault: vault });
    chrome.hold("Fetch.enable");
    vault.register("code", "482913", { allowedOrigins: ["https://a.example"] });
    const signal = AbortSignal.timeout(50);
    await expect(control.send("Page.captureScreenshot", {}, { signal })).rejects.toMatchObject({
      reason: "picture_timed_out",
    });
    expect(chrome.of("Page.captureScreenshot")).toEqual([]);
  });

  test("for a recording is given up as soon as another tab comes to the front", async () => {
    const chrome = new FakeChrome({
      "DOMSnapshot.captureSnapshot": empty,
      "Target.attachToTarget": ({ params }) => ({ sessionId: `sess-${params.targetId}` }),
    });
    const control = await chrome.control({ secretVault: vaultWith("482913") });
    chrome.hold("Page.captureScreenshot");
    // `expect().rejects` would hold everything up until the picture is over.
    const refused = control.cleanFrame(AbortSignal.timeout(60_000)).catch((error: unknown) => error);
    await chrome.heldBack("Page.captureScreenshot");
    await control.switchTab("B");
    expect(await refused).toMatchObject({ reason: "picture_timed_out" });
  });
});

/** A PNG whose rows use every filter in turn. */
function pngOf(width: number, height: number, step: 3 | 4, colorAt: (at: number) => number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width);
  head.writeUInt32BE(height, 4);
  head.set([8, step === 3 ? 2 : 6, 0, 0, 0], 8);
  const stride = width * step;
  const rows = Array.from({ length: height }, (_, y) => {
    const at = (x: number, row: number) => (x < 0 || row < 0 ? 0 : colorAt(row * stride + x) & 255);
    const packed = Array.from({ length: stride }, (_, x) => {
      const [left, up, corner] = [at(x - step, y), at(x, y - 1), x < step ? 0 : at(x - step, y - 1)];
      const guess = left + up - corner;
      const nearest =
        [left, up, corner].toSorted((a, b) => Math.abs(guess - a) - Math.abs(guess - b))[0] ?? 0;
      return at(x, y) - ([0, left, up, (left + up) >> 1, nearest][y % 5] ?? 0);
    });
    return Buffer.from([y % 5, ...packed]);
  });
  const data = deflateSync(Buffer.concat(rows));
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", head),
    chunk("tEXt", Buffer.from("a\0b")),
    // Chrome splits its data as well.
    chunk("IDAT", data.subarray(0, 40)),
    chunk("IDAT", data.subarray(40)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** The colours of a PNG, read the way the format says and not by the code under test. */
function colorsOf(png: Buffer, step: number): number[] {
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  const data: Buffer[] = [];
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) {
    const end = at + 8 + png.readUInt32BE(at);
    expect(png.readUInt32BE(end)).toBe(crc32(png.subarray(at + 4, end)));
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, end));
  }
  const packed = inflateSync(Buffer.concat(data));
  const stride = width * step;
  const colors: number[] = [];
  for (let y = 0; y < height; y++)
    for (let x = 0; x < stride; x++) {
      const at = (dx: number, dy: number) =>
        x < dx || y < dy ? 0 : (colors[(y - dy) * stride + x - dx] ?? 0);
      const [left, up, corner] = [at(step, 0), at(0, 1), at(step, 1)];
      const guess = left + up - corner;
      const nearest =
        [left, up, corner].toSorted((a, b) => Math.abs(guess - a) - Math.abs(guess - b))[0] ?? 0;
      const filter = packed[y * (stride + 1)] ?? 0;
      const value = packed[y * (stride + 1) + 1 + x] ?? 0;
      colors.push((value + ([0, left, up, (left + up) >> 1, nearest][filter] ?? 0)) & 255);
    }
  return colors;
}

describe("a PNG that is painted over", () => {
  for (const step of [3, 4] as const)
    test(`changes nowhere else, with ${step} channels and every filter`, async () => {
      const colorAt = (at: number) => (at * at * 31 + (at >> 3)) % 251;
      const [width, height] = [23, 30];
      const png = pngOf(width, height, step, colorAt);
      expect(colorsOf(png, step)).toEqual(
        Array.from({ length: width * height * step }, (_, at) => colorAt(at)),
      );
      for (const box of [
        { x: 4.6, y: 7.2, width: 5, height: 6 },
        { x: -9, y: -9, width: 12, height: 10 },
        { x: 20, y: 25, width: 99, height: 99 },
      ]) {
        const covered = colorsOf(await coverPng(png, [box]), step);
        for (const [at, color] of covered.entries()) {
          const [x, y] = [Math.floor(at / step) % width, Math.floor(at / step / width)];
          const isInside = x + 1 > box.x && x < box.x + box.width && y + 1 > box.y && y < box.y + box.height;
          if (!isInside) expect(color).toBe(colorAt(at));
          else expect(at % 4 === 3 && step === 4 ? [0xff] : [0x22, 0x66]).toContain(color);
        }
      }
    });

  test("is the same object if nothing lies inside it, and nothing else is painted", async () => {
    const png = pngOf(8, 8, 3, (at) => at);
    expect(await coverPng(png, [{ x: 8, y: 0, width: 5, height: 5 }])).toBe(png);
    const gray = Buffer.from(png);
    gray[25] = 0;
    await expect(coverPng(gray, [{ x: 0, y: 0, width: 5, height: 5 }])).rejects.toThrow(/not a PNG/);
  });
});
