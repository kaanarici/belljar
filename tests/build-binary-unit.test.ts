// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { hostBinaryTarget } from "../scripts/build-binary.ts";

test("a binary is built for the machine at hand, or not at all", () => {
  expect(hostBinaryTarget("darwin", "arm64")).toBe("darwin-arm64");
  expect(hostBinaryTarget("linux", "arm64")).toBe("linux-arm64");
  expect(hostBinaryTarget("linux", "x64")).toBe("linux-x64");
  expect(() => hostBinaryTarget("win32", "x64")).toThrow("Unsupported binary target");
});
