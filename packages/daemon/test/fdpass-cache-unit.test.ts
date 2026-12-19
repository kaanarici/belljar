// SPDX-License-Identifier: Apache-2.0
import { afterAll, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isPrivateDir, openFdPass, sourceLibPath } from "../src/fdpass.ts";

const nativeDir = join(import.meta.dir, "..", "native");
const uid = process.getuid?.() ?? 0;
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "belljar-fdpass-cache-test-"));
  roots.push(root);
  return root;
}

const libName = basename(sourceLibPath(nativeDir, freshRoot()));
const PLANTED = "not a library: dlopen of this file would fail loudly";

function plant(dir: string, mode: number): string {
  const lib = join(dir, libName);
  writeFileSync(lib, PLANTED);
  chmodSync(lib, mode);
  return lib;
}

function expectFreshPrivateBuild(path: string, planted: string): void {
  expect(path).not.toBe(planted);
  expect(isPrivateDir(dirname(path), uid)).toBe(true);
  expect(openFdPass(path).libPath).toBe(path);
  expect(readFileSync(planted, "utf8")).toBe(PLANTED);
}

test("a pre-created world-writable cache dir is never trusted, even with a planted library inside", () => {
  const root = freshRoot();
  const shared = join(root, `belljar-fdpass-${uid}`);
  mkdirSync(shared);
  chmodSync(shared, 0o777);
  expect(isPrivateDir(shared, uid)).toBe(false);
  expectFreshPrivateBuild(sourceLibPath(nativeDir, root), plant(shared, 0o755));
});

test("a symlinked cache dir is never followed", () => {
  const root = freshRoot();
  const target = join(root, "elsewhere");
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, join(root, `belljar-fdpass-${uid}`));
  expectFreshPrivateBuild(sourceLibPath(nativeDir, root), plant(target, 0o700));
});

test("a group-writable library in the private cache is rebuilt, a trusted one is reused", () => {
  const root = freshRoot();
  const dir = join(root, `belljar-fdpass-${uid}`);
  mkdirSync(dir, { mode: 0o700 });
  const planted = plant(dir, 0o775);
  const built = sourceLibPath(nativeDir, root);
  expect(built).toBe(planted);
  expect(readFileSync(built, "utf8")).not.toBe(PLANTED);
  expect(statSync(built).mode & 0o077).toBe(0);
  const { ino } = statSync(built);
  expect(sourceLibPath(nativeDir, root)).toBe(built);
  expect(statSync(built).ino).toBe(ino);
  expect(openFdPass(built).libPath).toBe(built);
});
