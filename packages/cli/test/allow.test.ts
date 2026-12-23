// SPDX-License-Identifier: Apache-2.0
// `--allow`: what it lets a session reach, and what an operator's ceiling keeps it from.
import { describe, expect, test } from "bun:test";
import { type AllowRules, isLoopbackName, originOf, parseAllow, policyFor } from "../src/allow.ts";
import type { CliError } from "../src/command.ts";
import { run } from "./cli-harness.ts";

const refusal = (given: string[], rules?: AllowRules) => {
  try {
    return parseAllow(given, rules);
  } catch (error) {
    return (error as CliError).code;
  }
};

test("this machine has many names", () => {
  for (const host of [
    ...["localhost", "LOCALHOST.", "app.localhost", "127.0.0.1", "127.0.0.2", "127.255.255.254"],
    ...["::1", "[::1]", "::ffff:127.0.0.1", "[::ffff:7f00:1]"],
  ])
    expect([host, isLoopbackName(host)]).toEqual([host, true]);
  for (const host of ["example.com", "192.168.1.1", "10.0.0.1", "localhost.example.com", ""])
    expect([host, isLoopbackName(host)]).toEqual([host, false]);
});

test("an entry is an http(s) origin or everything public", () => {
  for (const [raw, origin] of [
    ["  *  ", "*"],
    ["HTTPS://Example.COM:443/path?a=1#frag", "https://example.com"],
    ["http://Example.com:80/foo", "http://example.com"],
    ["http://127.0.0.2:8080/x", "http://127.0.0.2:8080"],
    ["http://[::1]:3000/bar", "http://[::1]:3000"],
  ] as const)
    expect(originOf(raw)).toBe(origin);
  for (const bad of ["", " ", "ftp://x.test", "file:///etc/passwd", "javascript:alert(1)", "example.com"]) {
    expect([bad, originOf(bad)]).toEqual([bad, undefined]);
    expect(refusal([bad])).toBe("invalid_allow");
  }
});

describe("a list", () => {
  test("names each site once, and says to a session what it may reach", () => {
    const allow = parseAllow(["https://A.test/one", "https://a.test/two", " * ", "http://b.test:8080"]);
    expect(allow).toEqual(["https://a.test", "*", "http://b.test:8080"]);
    expect(policyFor(allow)).toEqual({
      allowPublicInternet: true,
      allowedOrigins: ["https://a.test", "http://b.test:8080"],
      allowLoopbackOrigins: [],
    });
    expect(parseAllow([])).toEqual([]);
    expect(refusal([], { isRequired: true })).toBe("allow_required");
  });

  test("has this machine on it only if that is wanted", () => {
    for (const at of [
      "http://127.0.0.2:9000",
      "http://[::1]:3000",
      "http://localhost",
      "http://a.localhost",
    ]) {
      expect(refusal([at])).toBe("loopback_refused");
      const policy = policyFor(parseAllow([at], { isLoopbackAllowed: true }));
      expect(policy).toEqual({ allowedOrigins: [], allowLoopbackOrigins: [at] });
    }
  });

  test("may only narrow what the operator allows", () => {
    const ceiling = ["https://a.test/", "https://b.test"];
    expect(refusal([], { ceiling })).toEqual(["https://a.test", "https://b.test"]);
    expect(refusal(["https://b.test/page"], { ceiling })).toEqual(["https://b.test"]);
    expect(refusal(["https://c.test"], { ceiling })).toBe("allow_outside_ceiling");
    expect(refusal(["*"], { ceiling })).toBe("allow_outside_ceiling");
    expect(refusal(["https://c.test"], { ceiling: ["*"] })).toEqual(["https://c.test"]);
    // Everything public is never this machine.
    const at = ["http://127.0.0.1:8080"];
    expect(refusal(at, { ceiling: ["*"], isLoopbackAllowed: true })).toBe("allow_outside_ceiling");
    expect(refusal(["https://a.test"], { ceiling: ["ftp://bad.test"] })).toBe("invalid_allow");
  });
});

test("a wrong one is refused before anything starts", async () => {
  for (const [command, ...bad] of [
    ["open", "ftp://bad.test"],
    ["fetch", "not-a-url"],
  ] as const) {
    const { code, out } = await run([command, "https://a.test", "--allow", ...bad, "--json"]);
    expect([command, code, JSON.parse(out).ok]).toEqual([command, 1, false]);
  }
});
