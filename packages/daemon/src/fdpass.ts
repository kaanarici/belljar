// SPDX-License-Identifier: Apache-2.0
// bun:ffi binding to native/fdpass.c. Compiled binaries embed the per-target library through the
// `belljar:fdpass-lib` module that scripts/build-binary.ts provides; release tarballs stub it to undefined
// and ship native/fdpass.c beside dist/, so they build it from source like a checkout.

import { dlopen, FFIType, ptr } from "bun:ffi";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FDPASS_ABI = 1;
const FDPASS_AGAIN = -100_000;
const MAX_FDS = 64;

export interface FdPass {
  readonly libPath: string;
  socketpair(): [number, number];
  /** Sends payload plus fds and returns the bytes written (may be short); the caller still owns its fd copies. */
  send(sockFd: number, payload: Uint8Array, fds?: readonly number[]): number;
  /** null on timeout; payload length 0 means EOF. */
  recv(sockFd: number, cap: number, timeoutMs: number): { payload: Uint8Array; fds: number[] } | null;
  /** Unread bytes without consuming them; null while nothing is buffered. */
  peek(sockFd: number, cap: number): Uint8Array | null;
  dup(fd: number): number;
  close(fd: number): void;
}

function ownedBy(path: string, uid: number): Stats | undefined {
  const st = lstatSync(path, { throwIfNoEntry: false });
  return st && !st.isSymbolicLink() && st.uid === uid ? st : undefined;
}

/** A cache dir is trusted only when this user owns it, it is a real directory and nobody else can enter it. */
export function isPrivateDir(path: string, uid: number): boolean {
  const st = ownedBy(path, uid);
  return !!st && st.isDirectory() && (st.mode & 0o077) === 0;
}

/** A cached library is trusted only when this user owns it and nobody else can rewrite it. */
function isTrustedLib(path: string, uid: number): boolean {
  const st = ownedBy(path, uid);
  return !!st && st.isFile() && (st.mode & 0o022) === 0;
}

function compileLib(src: string, out: string): string {
  const tmp = `${out}.${process.pid}.tmp`;
  const args = ["-shared", "-fPIC", "-O2", "-o", tmp, src];
  const cc = spawnSync("cc", args, { encoding: "utf8" });
  const built = cc.status === 0 ? cc : spawnSync("zig", ["cc", ...args], { encoding: "utf8" });
  if (built.status !== 0) {
    throw new Error(
      `fdpass helper build failed: ${(built.stderr || cc.stderr || String(built.error)).trim()}`,
    );
  }
  chmodSync(tmp, 0o700);
  renameSync(tmp, out);
  return out;
}

/**
 * Source checkouts and release tarballs build the helper from native/fdpass.c. The per-user cache in
 * tmpdir() is reused only when lstat proves this user owns it privately; a shared /tmp lets another
 * user pre-create the dir or plant a library, so anything else gets a fresh mkdtemp build instead.
 */
export function sourceLibPath(
  nativeDir = join(import.meta.dir, "..", "native"),
  cacheRoot = tmpdir(),
): string {
  const src = join(nativeDir, "fdpass.c");
  const ext = process.platform === "darwin" ? "dylib" : "so";
  const digest = createHash("sha256").update(readFileSync(src)).digest("hex").slice(0, 16);
  const libName = `libfdpass-${process.platform}-${process.arch}-${digest}.${ext}`;
  const prebuilt = join(nativeDir, libName);
  if (existsSync(prebuilt)) return prebuilt;
  const uid = process.getuid?.() ?? 0;
  const dir = join(cacheRoot, `belljar-fdpass-${uid}`);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    // An existing entry is expected; isPrivateDir below decides whether it can be trusted.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (isPrivateDir(dir, uid)) {
    const out = join(dir, libName);
    return isTrustedLib(out, uid) ? out : compileLib(src, out);
  }
  process.stderr.write(`belljar: ignoring untrusted fdpass cache ${dir}; building a private copy\n`);
  const fresh = mkdtempSync(join(cacheRoot, "belljar-fdpass-"));
  process.once("exit", () => rmSync(fresh, { recursive: true, force: true }));
  return compileLib(src, join(fresh, libName));
}

export async function resolveFdPassLib(): Promise<string> {
  const override = process.env.BELLJAR_FDPASS_LIB?.trim();
  if (override) return override;
  let embedded: string | undefined;
  try {
    embedded = (await import("belljar:fdpass-lib")).default;
  } catch (error) {
    // Only compiled binaries provide this module; a source checkout cannot resolve it and builds from source.
    if ((error as { code?: unknown }).code !== "ERR_MODULE_NOT_FOUND") throw error;
  }
  return embedded || sourceLibPath();
}

let loaded: Promise<FdPass> | undefined;

export function loadFdPass(): Promise<FdPass> {
  loaded ??= resolveFdPassLib().then(openFdPass);
  return loaded;
}

function check(op: string, r: number): number {
  if (r < 0) throw new Error(`fdpass ${op} failed: errno ${-r}`);
  return r;
}

export function openFdPass(libPath: string): FdPass {
  const { symbols: s } = dlopen(libPath, {
    fdpass_abi: { args: [], returns: FFIType.i32 },
    fdpass_close: { args: [FFIType.i32], returns: FFIType.i32 },
    fdpass_dup: { args: [FFIType.i32], returns: FFIType.i32 },
    fdpass_socketpair: { args: [FFIType.ptr], returns: FFIType.i32 },
    fdpass_send: {
      args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
    fdpass_recv: {
      args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
    fdpass_peek: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  });
  const abi = s.fdpass_abi();
  if (abi !== FDPASS_ABI) throw new Error(`fdpass helper ABI ${abi} != ${FDPASS_ABI} (${libPath})`);
  return {
    libPath,
    socketpair() {
      const out = new Int32Array(2);
      check("socketpair", s.fdpass_socketpair(ptr(out)));
      return [out[0] as number, out[1] as number];
    },
    send(sockFd, payload, fds = []) {
      if (payload.byteLength === 0) throw new Error("fdpass send needs a non-empty payload");
      if (fds.length > MAX_FDS) throw new Error(`fdpass send takes at most ${MAX_FDS} fds`);
      const fdArr = new Int32Array(fds.length > 0 ? fds : [0]);
      return check("send", s.fdpass_send(sockFd, ptr(payload), payload.byteLength, ptr(fdArr), fds.length));
    },
    recv(sockFd, cap, timeoutMs) {
      const buf = new Uint8Array(cap);
      const fdArr = new Int32Array(MAX_FDS);
      const nfds = new Int32Array(1);
      const r = s.fdpass_recv(sockFd, ptr(buf), cap, ptr(fdArr), MAX_FDS, ptr(nfds), timeoutMs);
      if (r === FDPASS_AGAIN) return null;
      check("recv", r);
      return { payload: buf.subarray(0, r), fds: Array.from(fdArr.subarray(0, nfds[0] as number)) };
    },
    peek(sockFd, cap) {
      const buf = new Uint8Array(cap);
      const r = s.fdpass_peek(sockFd, ptr(buf), cap);
      if (r === FDPASS_AGAIN) return null;
      return buf.subarray(0, check("peek", r));
    },
    dup: (fd) => check("dup", s.fdpass_dup(fd)),
    close: (fd) => void s.fdpass_close(fd),
  };
}

/** Bun adopts a connected fd through Bun.connect({ fd }); its public overloads omit FdSocketOptions. */
export function adoptFd(options: Bun.FdSocketOptions): Promise<Bun.Socket> {
  return Bun.connect(options as unknown as Bun.UnixSocketOptions);
}

/**
 * Passes one end of a socketpair through SCM_RIGHTS, adopts it with Bun.connect({ fd }) and echoes
 * bytes across it. Proves the embedded helper loads and that Bun still adopts passed fds.
 */
export async function verifyFdHandoff(timeoutMs = 1_000): Promise<{ libPath: string; ms: number }> {
  const t0 = performance.now();
  const fp = await loadFdPass();
  const [ctlA, ctlB] = fp.socketpair();
  const [dataA, dataB] = fp.socketpair();
  const adopted: Array<Promise<Bun.Socket> | Bun.Socket> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    fp.send(ctlA, new TextEncoder().encode("fd"), [dataB]);
    fp.close(dataB);
    const passed = fp.recv(ctlB, 16, timeoutMs)?.fds[0];
    if (passed === undefined) throw new Error("no fd arrived over SCM_RIGHTS");
    const received = new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("adopted fd delivered no bytes")), timeoutMs);
      adopted.push(adoptFd({ fd: dataA, socket: { data: (_s, buf) => resolve(buf.toString()) } }));
    });
    const writer = await adoptFd({ fd: passed, socket: { data() {} } });
    adopted.push(writer);
    writer.write("ping");
    const echoed = await received;
    if (echoed !== "ping") throw new Error(`adopted fd delivered ${JSON.stringify(echoed)}`);
    return { libPath: fp.libPath, ms: Math.round(performance.now() - t0) };
  } finally {
    clearTimeout(timer);
    for (const sock of await Promise.all(adopted)) sock.end();
    fp.close(ctlA);
    fp.close(ctlB);
  }
}
