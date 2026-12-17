// SPDX-License-Identifier: Apache-2.0
// Thin bun:ffi binding to the tiny C helper (libfdpass.dylib / libfdpass.so).
import { dlopen, FFIType, ptr } from "bun:ffi";
import path from "node:path";

export interface FdPassBackend {
  name: "libc" | "helper";
  setNonblock(fd: number, nb: boolean): void;
  dupFd(fd: number): number;
  closeFd(fd: number): void;
  listenUnix(sockPath: string): number;
  connectUnix(sockPath: string): number;
  acceptUnix(listenFd: number, timeoutMs: number): number;
  pollMany(fds: number[], timeoutMs: number): number[];
  sendFds(sockFd: number, payload: Uint8Array, fds: number[]): number;
  recvFds(sockFd: number, maxPayload: number, maxFds: number, timeoutMs: number): { payload: Uint8Array; fds: number[] } | null;
  writeAll(fd: number, buf: Uint8Array): void;
  readExact(fd: number, len: number, timeoutMs: number): Uint8Array;
  peekOnce(sockFd: number): { status: "data"; data: Uint8Array } | { status: "again" } | { status: "eof" };
  peekLine(sockFd: number, timeoutMs: number): string | null;
}

export function loadHelperBackend(libPath?: string): FdPassBackend {
  const ext = process.platform === "darwin" ? "dylib" : "so";
  const resolved = libPath ?? process.env.S1_HELPER_LIB ?? path.join(import.meta.dir, `libfdpass.${ext}`);
  const lib = dlopen(resolved, {
    fdpass_set_nonblock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    fdpass_dup: { args: [FFIType.i32], returns: FFIType.i32 },
    fdpass_close: { args: [FFIType.i32], returns: FFIType.i32 },
    fdpass_listen_unix: { args: [FFIType.cstring], returns: FFIType.i32 },
    fdpass_connect_unix: { args: [FFIType.cstring], returns: FFIType.i32 },
    fdpass_accept_unix: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    fdpass_poll_many: { args: [FFIType.ptr, FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    fdpass_send: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    fdpass_recv: {
      args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
    fdpass_write_all: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    fdpass_read_exact: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    fdpass_peek_once: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    fdpass_peek_line: { args: [FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });

  const s = lib.symbols;
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const cstr = (str: string) => {
    const b = new Uint8Array(Buffer.byteLength(str) + 1);
    b.set(enc.encode(str));
    return b;
  };

  return {
    name: "helper",
    setNonblock(fd, nb) {
      const r = s.fdpass_set_nonblock(fd, nb ? 1 : 0);
      if (r < 0) throw new Error(`fdpass_set_nonblock(${fd}) failed: ${r}`);
    },
    dupFd(fd) {
      const r = s.fdpass_dup(fd);
      if (r < 0) throw new Error(`fdpass_dup(${fd}) failed: ${r}`);
      return r;
    },
    closeFd(fd) {
      s.fdpass_close(fd);
    },
    listenUnix(sockPath) {
      const r = s.fdpass_listen_unix(cstr(sockPath));
      if (r < 0) throw new Error(`fdpass_listen_unix(${sockPath}) failed: ${r}`);
      return r;
    },
    connectUnix(sockPath) {
      const r = s.fdpass_connect_unix(cstr(sockPath));
      if (r < 0) throw new Error(`fdpass_connect_unix(${sockPath}) failed: ${r}`);
      return r;
    },
    acceptUnix(listenFd, timeoutMs) {
      return s.fdpass_accept_unix(listenFd, timeoutMs);
    },
    pollMany(fds, timeoutMs) {
      if (fds.length === 0) return [];
      const inArr = new Int32Array(fds);
      const outArr = new Int32Array(fds.length);
      const n = s.fdpass_poll_many(ptr(inArr), fds.length, timeoutMs, ptr(outArr));
      if (n <= 0) return [];
      const res: number[] = [];
      for (let i = 0; i < n; i++) res.push(outArr[i]!);
      return res;
    },
    sendFds(sockFd, payload, fds) {
      const pBuf = payload.byteLength > 0 ? payload : new Uint8Array([0]);
      const fdArr = new Int32Array(fds.length > 0 ? fds : [0]);
      const r = s.fdpass_send(sockFd, ptr(pBuf), pBuf.byteLength, fds.length > 0 ? ptr(fdArr) : 0, fds.length);
      if (r < 0) throw new Error(`fdpass_send(${sockFd}) failed: ${r}`);
      return r;
    },
    recvFds(sockFd, maxPayload, maxFds, timeoutMs) {
      const pBuf = new Uint8Array(maxPayload);
      const pLen = new Int32Array(1);
      const fdsArr = new Int32Array(Math.max(1, maxFds));
      const nfds = new Int32Array(1);
      const r = s.fdpass_recv(sockFd, ptr(pBuf), maxPayload, ptr(pLen), ptr(fdsArr), maxFds, ptr(nfds), timeoutMs);
      if (r < 0) return null;
      if (r === 0 && nfds[0] === 0) return null;
      const outFds: number[] = [];
      for (let i = 0; i < nfds[0]!; i++) outFds.push(fdsArr[i]!);
      return { payload: pBuf.slice(0, pLen[0]!), fds: outFds };
    },
    writeAll(fd, buf) {
      if (buf.byteLength === 0) return;
      const r = s.fdpass_write_all(fd, ptr(buf), buf.byteLength);
      if (r < 0) throw new Error(`fdpass_write_all(${fd}) failed: ${r}`);
    },
    readExact(fd, len, timeoutMs) {
      const buf = new Uint8Array(len);
      const r = s.fdpass_read_exact(fd, ptr(buf), len, timeoutMs);
      if (r < 0) throw new Error(`fdpass_read_exact(${fd}) failed: ${r}`);
      return buf.subarray(0, r);
    },
    peekOnce(sockFd) {
      const buf = new Uint8Array(2048);
      const n = s.fdpass_peek_once(sockFd, ptr(buf), buf.byteLength);
      if (n > 0) return { status: "data", data: buf.subarray(0, n) };
      if (n === 0) return { status: "eof" };
      const e = -n;
      const eagain = process.platform === "darwin" ? 35 : 11;
      return e === eagain ? { status: "again" } : { status: "eof" };
    },
    peekLine(sockFd, timeoutMs) {
      const buf = new Uint8Array(2048);
      const n = s.fdpass_peek_line(sockFd, ptr(buf), buf.byteLength, timeoutMs);
      if (n <= 0) return null;
      return dec.decode(buf.subarray(0, n));
    },
  };
}
