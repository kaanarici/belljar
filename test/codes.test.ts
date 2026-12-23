// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { codesOf } from "../src/codes.ts";

afterEach(() => setSystemTime());

// The table at the end of RFC 6238.
const KEYS = {
  SHA1: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
  SHA256: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA",
  SHA512:
    "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA",
};
test.each([
  [59, "SHA1", "94287082"],
  [59, "SHA256", "46119246"],
  [59, "SHA512", "90693936"],
  [1111111109, "SHA1", "07081804"],
  [20000000000, "SHA1", "65353130"],
  [20000000000, "SHA512", "47863826"],
] as const)("the code at second %i by %s is that of the standard", (seconds, algorithm, code) => {
  setSystemTime(seconds * 1000);
  expect(codesOf(`otpauth://totp/x?secret=${KEYS[algorithm]}&digits=8&algorithm=${algorithm}`)?.now()).toBe(
    code,
  );
});

test("a password is not taken for an authenticator, and a wrong address says what is wrong", () => {
  expect(codesOf("GEZDGNBVGY3TQOJQ")).toBeUndefined();
  expect(() => codesOf("otpauth://hotp/x?secret=GEZDGNBV")).toThrow("by the clock");
  expect(() => codesOf("otpauth://totp/x")).toThrow("no secret");
  expect(() => codesOf("otpauth://totp/x?secret=GEZ1")).toThrow("Not a letter of a one-time code's key: 1");
});
