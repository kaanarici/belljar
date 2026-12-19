// SPDX-License-Identifier: Apache-2.0
// Pure TypeScript + bun:ffi directly to system libc (zero custom C code or helper binary).
// Supports macOS (darwin arm64/x64) and Linux glibc (arm64/x64).
import { dlopen, FFIType, ptr, read } from "bun:ffi";
import type { FdPassBackend } from "./fdpass-native.ts";

const isDarwin = process.platform === "darwin";

const ABI = isDarwin
  ? {
      lib: "/usr/lib/libSystem.B.dylib",
      errnoFn: "__error" as const,
      SOL_SOCKET: 0xffff,
      SCM_RIGHTS: 1,
      MSG_PEEK: 2,
      MSG_DONTWAIT: 0x80,
      MSG_CMSG_CLOEXEC: 0,
      AF_UNIX: 1,
      SOCK_STREAM: 1,
      F_GETFD: 1,
      F_SETFD: 2,
      FD_CLOEXEC: 1,
      F_GETFL: 3,
      F_SETFL: 4,
      O_NONBLOCK: 4,
      F_DUPFD_CLOEXEC: 67,
      EAGAIN: 35,
      EINTR: 4,
      POLLIN: 1,
      POLLOUT: 4,
      POLLERR: 8,
      POLLHUP: 16,
      MSGHDR_SIZE: 48,
      CMSG_HDR_SIZE: 12,
      CMSG_ALIGN: 4,
      SOCKADDR_UN_SIZE: 106,
    }
  : {
      lib: "libc.so.6",
      errnoFn: "__errno_location" as const,
      SOL_SOCKET: 1,
      SCM_RIGHTS: 1,
      MSG_PEEK: 2,
      MSG_DONTWAIT: 0x40,
      MSG_CMSG_CLOEXEC: 0x40000000,
      AF_UNIX: 1,
      SOCK_STREAM: 1,
      F_GETFD: 1,
      F_SETFD: 2,
      FD_CLOEXEC: 1,
      F_GETFL: 3,
      F_SETFL: 4,
      O_NONBLOCK: 0x800,
      F_DUPFD_CLOEXEC: 1030,
      EAGAIN: 11,
      EINTR: 4,
      POLLIN: 1,
      POLLOUT: 4,
      POLLERR: 8,
      POLLHUP: 16,
      MSGHDR_SIZE: 56,
      CMSG_HDR_SIZE: 16,
      CMSG_ALIGN: 8,
      SOCKADDR_UN_SIZE: 110,
    };

const cmsgAlign = (len: number) => (len + ABI.CMSG_ALIGN - 1) & ~(ABI.CMSG_ALIGN - 1);
const cmsgLen = (dataLen: number) => cmsgAlign(ABI.CMSG_HDR_SIZE) + dataLen;
const cmsgSpace = (dataLen: number) => cmsgAlign(ABI.CMSG_HDR_SIZE) + cmsgAlign(dataLen);

export function loadLibcBackend(): FdPassBackend {
  const isDarwinArm64 = isDarwin && process.arch === "arm64";
  const lib = dlopen(ABI.lib, {
    [ABI.errnoFn]: { args: [], returns: FFIType.ptr },
    socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    bind: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    listen: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    accept: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    connect: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    unlink: { args: [FFIType.cstring], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    dup: { args: [FFIType.i32], returns: FFIType.i32 },
    fcntl: isDarwinArm64
      ? {
          args: [
            FFIType.i32,
            FFIType.i32,
            FFIType.u64,
            FFIType.u64,
            FFIType.u64,
            FFIType.u64,
            FFIType.u64,
            FFIType.u64,
            FFIType.i32,
          ],
          returns: FFIType.i32,
        }
      : { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    poll: { args: [FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i32 },
    sendmsg: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i64 },
    recvmsg: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i64 },
    recv: { args: [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i64 },
    read: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
    write: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
  } as any);

  const s = lib.symbols as any;
  const callFcntl = (fd: number, cmd: number, arg: number): number =>
    isDarwinArm64 ? s.fcntl(fd, cmd, 0n, 0n, 0n, 0n, 0n, 0n, arg) : s.fcntl(fd, cmd, arg);
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  const getErrno = (): number => {
    const p = s[ABI.errnoFn]();
    return p ? read.i32(p, 0) : -1;
  };

  const setCloexec = (fd: number) => {
    const flags = callFcntl(fd, ABI.F_GETFD, 0);
    if (flags >= 0) callFcntl(fd, ABI.F_SETFD, flags | ABI.FD_CLOEXEC);
  };

  const makeSockaddrUn = (sockPath: string): Uint8Array => {
    const bytes = enc.encode(sockPath);
    if (bytes.byteLength >= ABI.SOCKADDR_UN_SIZE - 2) {
      throw new Error(`unix socket path too long: ${sockPath}`);
    }
    const addr = new Uint8Array(ABI.SOCKADDR_UN_SIZE);
    if (isDarwin) {
      addr[0] = ABI.SOCKADDR_UN_SIZE;
      addr[1] = ABI.AF_UNIX;
    } else {
      const dv = new DataView(addr.buffer);
      dv.setUint16(0, ABI.AF_UNIX, true);
    }
    addr.set(bytes, 2);
    return addr;
  };

  const pollOne = (fd: number, events: number, timeoutMs: number): number => {
    const pfd = new ArrayBuffer(8);
    const dv = new DataView(pfd);
    dv.setInt32(0, fd, true);
    dv.setInt16(4, events, true);
    dv.setInt16(6, 0, true);
    const arr = new Uint8Array(pfd);
    for (;;) {
      const r = s.poll(ptr(arr), 1n, timeoutMs);
      if (r < 0 && getErrno() === ABI.EINTR) continue;
      return r;
    }
  };

  const buildMsghdr = (iovBuf: Uint8Array, cmsgBuf: Uint8Array | null, cmsgTotalLen: number): Uint8Array => {
    const mh = new Uint8Array(ABI.MSGHDR_SIZE);
    const dv = new DataView(mh.buffer);
    const iovPtr = BigInt(ptr(iovBuf));
    dv.setBigUint64(16, iovPtr, true);
    if (isDarwin) {
      dv.setInt32(24, 1, true);
      if (cmsgBuf && cmsgTotalLen > 0) {
        dv.setBigUint64(32, BigInt(ptr(cmsgBuf)), true);
        dv.setUint32(40, cmsgTotalLen, true);
      }
    } else {
      dv.setBigUint64(24, 1n, true);
      if (cmsgBuf && cmsgTotalLen > 0) {
        dv.setBigUint64(32, BigInt(ptr(cmsgBuf)), true);
        dv.setBigUint64(40, BigInt(cmsgTotalLen), true);
      }
    }
    return mh;
  };

  return {
    name: "libc",
    setNonblock(fd, nb) {
      const flags = callFcntl(fd, ABI.F_GETFL, 0);
      if (flags < 0) throw new Error(`fcntl(F_GETFL, ${fd}) errno=${getErrno()}`);
      const next = nb ? flags | ABI.O_NONBLOCK : flags & ~ABI.O_NONBLOCK;
      if (callFcntl(fd, ABI.F_SETFL, next) < 0) throw new Error(`fcntl(F_SETFL, ${fd}) errno=${getErrno()}`);
    },
    dupFd(fd) {
      const nfd = callFcntl(fd, ABI.F_DUPFD_CLOEXEC, 3);
      if (nfd < 0) throw new Error(`fcntl(F_DUPFD_CLOEXEC, ${fd}) errno=${getErrno()}`);
      return nfd;
    },
    closeFd(fd) {
      if (fd >= 0) s.close(fd);
    },
    listenUnix(sockPath) {
      const fd = s.socket(ABI.AF_UNIX, ABI.SOCK_STREAM, 0);
      if (fd < 0) throw new Error(`socket(AF_UNIX) errno=${getErrno()}`);
      setCloexec(fd);
      const cpath = new Uint8Array(Buffer.byteLength(sockPath) + 1);
      cpath.set(enc.encode(sockPath));
      s.unlink(cpath);
      const addr = makeSockaddrUn(sockPath);
      if (s.bind(fd, ptr(addr), addr.byteLength) < 0) {
        const e = getErrno();
        s.close(fd);
        throw new Error(`bind(${sockPath}) errno=${e}`);
      }
      if (s.listen(fd, 128) < 0) {
        const e = getErrno();
        s.close(fd);
        throw new Error(`listen(${sockPath}) errno=${e}`);
      }
      return fd;
    },
    connectUnix(sockPath) {
      const fd = s.socket(ABI.AF_UNIX, ABI.SOCK_STREAM, 0);
      if (fd < 0) throw new Error(`socket(AF_UNIX) errno=${getErrno()}`);
      setCloexec(fd);
      const addr = makeSockaddrUn(sockPath);
      for (;;) {
        const r = s.connect(fd, ptr(addr), addr.byteLength);
        if (r === 0) return fd;
        const e = getErrno();
        if (e === ABI.EINTR) continue;
        s.close(fd);
        throw new Error(`connect(${sockPath}) errno=${e}`);
      }
    },
    acceptUnix(listenFd, timeoutMs) {
      if (timeoutMs >= 0) {
        const pr = pollOne(listenFd, ABI.POLLIN, timeoutMs);
        if (pr === 0) return -ABI.EAGAIN;
        if (pr < 0) return -getErrno();
      }
      for (;;) {
        const cfd = s.accept(listenFd, 0, 0);
        if (cfd >= 0) {
          setCloexec(cfd);
          return cfd;
        }
        const e = getErrno();
        if (e === ABI.EINTR) continue;
        return -e;
      }
    },
    pollMany(fds, timeoutMs) {
      if (fds.length === 0) return [];
      const buf = new Uint8Array(fds.length * 8);
      const dv = new DataView(buf.buffer);
      for (let i = 0; i < fds.length; i++) {
        dv.setInt32(i * 8, fds[i]!, true);
        dv.setInt16(i * 8 + 4, ABI.POLLIN, true);
        dv.setInt16(i * 8 + 6, 0, true);
      }
      let pr: number;
      for (;;) {
        pr = s.poll(ptr(buf), BigInt(fds.length), timeoutMs);
        if (pr < 0 && getErrno() === ABI.EINTR) continue;
        break;
      }
      if (pr <= 0) return [];
      const ready: number[] = [];
      for (let i = 0; i < fds.length; i++) {
        const rev = dv.getInt16(i * 8 + 6, true);
        if (rev & (ABI.POLLIN | ABI.POLLHUP | ABI.POLLERR)) ready.push(i);
      }
      return ready;
    },
    sendFds(sockFd, payload, fds) {
      const pBuf = payload.byteLength > 0 ? payload : new Uint8Array([0]);
      const iov = new Uint8Array(16);
      const iovDv = new DataView(iov.buffer);
      iovDv.setBigUint64(0, BigInt(ptr(pBuf)), true);
      iovDv.setBigUint64(8, BigInt(pBuf.byteLength), true);

      let cmsgBuf: Uint8Array | null = null;
      let cmsgTotal = 0;
      if (fds.length > 0) {
        const dataLen = fds.length * 4;
        cmsgTotal = cmsgSpace(dataLen);
        cmsgBuf = new Uint8Array(cmsgTotal);
        const cdv = new DataView(cmsgBuf.buffer);
        const clen = cmsgLen(dataLen);
        if (isDarwin) {
          cdv.setUint32(0, clen, true);
          cdv.setInt32(4, ABI.SOL_SOCKET, true);
          cdv.setInt32(8, ABI.SCM_RIGHTS, true);
        } else {
          cdv.setBigUint64(0, BigInt(clen), true);
          cdv.setInt32(8, ABI.SOL_SOCKET, true);
          cdv.setInt32(12, ABI.SCM_RIGHTS, true);
        }
        const dataOff = cmsgAlign(ABI.CMSG_HDR_SIZE);
        for (let i = 0; i < fds.length; i++) {
          cdv.setInt32(dataOff + i * 4, fds[i]!, true);
        }
      }

      const mh = buildMsghdr(iov, cmsgBuf, cmsgTotal);
      for (;;) {
        const n = Number(s.sendmsg(sockFd, ptr(mh), 0));
        if (n >= 0) return n;
        const e = getErrno();
        if (e === ABI.EINTR) continue;
        if (e === ABI.EAGAIN) {
          pollOne(sockFd, ABI.POLLOUT, 2000);
          continue;
        }
        throw new Error(`sendmsg(${sockFd}, nfds=${fds.length}) errno=${e}`);
      }
    },
    recvFds(sockFd, maxPayload, maxFds, timeoutMs) {
      if (timeoutMs >= 0) {
        const pr = pollOne(sockFd, ABI.POLLIN, timeoutMs);
        if (pr <= 0) return null;
      }
      const pBuf = new Uint8Array(maxPayload);
      const iov = new Uint8Array(16);
      const iovDv = new DataView(iov.buffer);
      iovDv.setBigUint64(0, BigInt(ptr(pBuf)), true);
      iovDv.setBigUint64(8, BigInt(maxPayload), true);

      const cmsgCap = cmsgSpace(Math.max(1, maxFds) * 4);
      const cmsgBuf = new Uint8Array(cmsgCap);
      const mh = buildMsghdr(iov, cmsgBuf, cmsgCap);

      let n: number;
      for (;;) {
        n = Number(s.recvmsg(sockFd, ptr(mh), ABI.MSG_CMSG_CLOEXEC));
        if (n >= 0) break;
        const e = getErrno();
        if (e === ABI.EINTR) continue;
        return null;
      }

      const mhdv = new DataView(mh.buffer);
      const gotCtrlLen = isDarwin ? mhdv.getUint32(40, true) : Number(mhdv.getBigUint64(40, true));
      const fds: number[] = [];
      if (gotCtrlLen >= ABI.CMSG_HDR_SIZE) {
        const cdv = new DataView(cmsgBuf.buffer);
        let off = 0;
        const dataRel = cmsgAlign(ABI.CMSG_HDR_SIZE);
        while (off + ABI.CMSG_HDR_SIZE <= gotCtrlLen) {
          const clen = isDarwin ? cdv.getUint32(off, true) : Number(cdv.getBigUint64(off, true));
          if (clen < ABI.CMSG_HDR_SIZE || off + clen > gotCtrlLen) break;
          const level = isDarwin ? cdv.getInt32(off + 4, true) : cdv.getInt32(off + 8, true);
          const type = isDarwin ? cdv.getInt32(off + 8, true) : cdv.getInt32(off + 12, true);
          if (level === ABI.SOL_SOCKET && type === ABI.SCM_RIGHTS) {
            const count = Math.floor((clen - dataRel) / 4);
            for (let i = 0; i < count; i++) {
              const fd = cdv.getInt32(off + dataRel + i * 4, true);
              if (isDarwin) setCloexec(fd);
              fds.push(fd);
            }
          }
          off += cmsgAlign(clen);
        }
      }
      if (n === 0 && fds.length === 0) return null;
      return { payload: pBuf.slice(0, n), fds };
    },
    writeAll(fd, buf) {
      let off = 0;
      while (off < buf.byteLength) {
        const slice = off === 0 ? buf : buf.subarray(off);
        const n = Number(s.write(fd, ptr(slice), BigInt(slice.byteLength)));
        if (n > 0) {
          off += n;
          continue;
        }
        const e = getErrno();
        if (n < 0 && e === ABI.EINTR) continue;
        if (n < 0 && e === ABI.EAGAIN) {
          pollOne(fd, ABI.POLLOUT, 2000);
          continue;
        }
        throw new Error(`write(${fd}) errno=${e}`);
      }
    },
    readExact(fd, len, timeoutMs) {
      const out = new Uint8Array(len);
      let off = 0;
      while (off < len) {
        if (timeoutMs >= 0) {
          const pr = pollOne(fd, ABI.POLLIN, timeoutMs);
          if (pr === 0) throw new Error(`readExact(${fd}) timeout`);
          if (pr < 0) throw new Error(`readExact(${fd}) poll errno=${getErrno()}`);
        }
        const slice = off === 0 ? out : out.subarray(off);
        const n = Number(s.read(fd, ptr(slice), BigInt(slice.byteLength)));
        if (n > 0) {
          off += n;
          continue;
        }
        if (n === 0) return out.subarray(0, off);
        const e = getErrno();
        if (e === ABI.EINTR || e === ABI.EAGAIN) continue;
        throw new Error(`readExact(${fd}) errno=${e}`);
      }
      return out;
    },
    peekOnce(sockFd) {
      const buf = new Uint8Array(2048);
      for (;;) {
        const n = Number(s.recv(sockFd, ptr(buf), BigInt(buf.byteLength), ABI.MSG_PEEK | ABI.MSG_DONTWAIT));
        if (n > 0) return { status: "data", data: buf.subarray(0, n) };
        if (n === 0) return { status: "eof" };
        const e = getErrno();
        if (e === ABI.EINTR) continue;
        if (e === ABI.EAGAIN) return { status: "again" };
        return { status: "eof" };
      }
    },
    peekLine(sockFd, timeoutMs) {
      const buf = new Uint8Array(2048);
      let elapsed = 0;
      const step = 20;
      while (elapsed <= timeoutMs) {
        const n = Number(s.recv(sockFd, ptr(buf), BigInt(buf.byteLength), ABI.MSG_PEEK));
        if (n > 0) {
          for (let i = 0; i + 1 < n; i++) {
            if (buf[i] === 13 && buf[i + 1] === 10) {
              return dec.decode(buf.subarray(0, i));
            }
          }
          if (n >= buf.byteLength) return dec.decode(buf.subarray(0, n));
        } else if (n === 0) {
          return null;
        } else {
          const e = getErrno();
          if (e !== ABI.EAGAIN && e !== ABI.EINTR) return null;
        }
        const wait = Math.min(step, timeoutMs - elapsed);
        if (wait <= 0) break;
        const pr = pollOne(sockFd, ABI.POLLIN, wait);
        if (pr < 0) return null;
        elapsed += step;
      }
      return null;
    },
  };
}
