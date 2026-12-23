// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { SentHeaders } from "../src/sent-headers.ts";

const event = (requestId: string, url: string, headers: Record<string, string> = {}) => ({
  requestId,
  request: { url, headers },
});

describe("exact headers of requests about to be paused", () => {
  test("are handed out once, for the same address, and only those with more than ASCII", () => {
    const sent = new SentHeaders();
    sent.add("s", event("1", "https://a.test/", { accept: "*/*", "x-d": "caf\u00e9" }));
    expect(sent.take("1", "https://b.test/")).toBeUndefined();
    expect(sent.take("1", "https://a.test/")).toEqual({ "x-d": "caf\u00e9" });
    expect(sent.take("1", "https://a.test/")).toBeUndefined();
    sent.add("s", event("2", "https://a.test/", { accept: "*/*" }));
    expect(sent.take("2", "https://a.test/")).toEqual({});
  });

  test("are forgotten when the request ends, when its page is left, and past a megabyte", () => {
    const sent = new SentHeaders();
    for (const id of ["ended", "left", "other"]) sent.add(id, event(id, "https://a.test/"));
    sent.drop("ended");
    sent.leave("left");
    expect(["ended", "left", "other"].map((id) => sent.take(id, "https://a.test/"))).toEqual([
      undefined,
      undefined,
      {},
    ]);
    const long = (i: number) => `https://a.test/${i}/${"x".repeat(100_000)}`;
    for (let i = 0; i < 30; i++) sent.add("s", event(String(i), long(i)));
    const kept = Array.from({ length: 30 }, (_, i) => i).filter((i) => sent.take(String(i), long(i)));
    expect(kept).toEqual([20, 21, 22, 23, 24, 25, 26, 27, 28, 29]);
  });

  test("that come after the pause are waited for, past those of the address it was redirected from", async () => {
    const sent = new SentHeaders();
    const late = sent.wait("1", "https://b.test/");
    sent.add("s", event("1", "https://a.test/", { "x-d": "\u00ff" }));
    sent.add("s", event("1", "https://b.test/", { "x-d": "\u00e9" }));
    expect(await late).toEqual({ "x-d": "\u00e9" });
  });
});
