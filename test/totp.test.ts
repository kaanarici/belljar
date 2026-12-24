// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { totpOf } from "../src/policy/totp.ts";

afterEach(() => setSystemTime());

// The test vectors at the end of RFC 6238.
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
] as const)("the code at second %i with %s matches the standard", (seconds, algorithm, code) => {
  setSystemTime(seconds * 1000);
  expect(
    totpOf(`otpauth://totp/x?secret=${KEYS[algorithm]}&digits=8&algorithm=${algorithm.toLowerCase()}`)?.now(),
  ).toBe(code);
});

test("a code is valid for as long as its address says", () => {
  const codeAt = (seconds: number) => {
    setSystemTime(seconds * 1000);
    return totpOf(`otpauth://totp/x?secret=${KEYS.SHA1}&period=60`)?.now();
  };
  expect(codeAt(59)).toBe(codeAt(1));
  expect(codeAt(61)).not.toBe(codeAt(59));
});

test("a password is not mistaken for an otpauth:// address, and an invalid address gets an error that says why", () => {
  expect(totpOf("GEZDGNBVGY3TQOJQ")).toBeUndefined();
  expect(() => totpOf("otpauth://hotp/x?secret=GEZDGNBV")).toThrow("by the clock");
  expect(() => totpOf("otpauth://totp/x")).toThrow("no secret");
  for (const wrong of ["digits=abc", "digits=0", "period=x", "algorithm=MD5"])
    expect(() => totpOf(`otpauth://totp/x?secret=GEZDGNBV&${wrong}`)).toThrow(wrong);
  expect(() => totpOf("otpauth://totp/x?secret=GEZ1")).toThrow("Not a letter of a one-time code's key: 1");
});
