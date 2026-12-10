import { statSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";

const PAGE_BYTES = 4096;
const CHUNK_BYTES = 1 << 20;
const ZERO_PAGE = Buffer.alloc(PAGE_BYTES);
const FALLOC_FL_KEEP_SIZE_PUNCH_HOLE = 0x01 | 0x02;

export interface ZeroPageCompaction {
  /** `punch_hole`: in-place `fallocate` (Linux); `none`: measured only (no hole punching on this platform). */
  readonly method: "punch_hole" | "none";
  readonly apparentBytes: number;
  readonly zeroBytes: number;
  readonly allocatedBytesBefore: number;
  readonly allocatedBytesAfter: number;
}

type Fallocate = (fd: number, mode: number, offset: number, length: number) => number;

let fallocateLoader: Promise<Fallocate | null> | undefined;

/** libc `fallocate` through `bun:ffi` on Linux; `null` elsewhere (other OS, musl, or a non-Bun runtime). */
function loadFallocate(): Promise<Fallocate | null> {
  fallocateLoader ??= (async () => {
    if (process.platform !== "linux") return null;
    try {
      const { dlopen, FFIType } = await import("bun:ffi");
      const lib = dlopen("libc.so.6", {
        fallocate: { args: [FFIType.i32, FFIType.i32, FFIType.i64, FFIType.i64], returns: FFIType.i32 },
      });
      return (fd, mode, offset, length) => Number(lib.symbols.fallocate(fd, mode, offset, length));
    } catch {
      return null;
    }
  })();
  return fallocateLoader;
}

export function allocatedBytes(path: string): number {
  return statSync(path).blocks * 512;
}

/** Calls `visit` for every maximal run of all-zero 4 KiB pages, in file order; returns their total bytes. */
async function visitZeroRuns(
  handle: FileHandle,
  size: number,
  visit: (offset: number, length: number) => void,
): Promise<number> {
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  let zeroBytes = 0;
  let runStart = -1;
  for (let base = 0; base < size; base += CHUNK_BYTES) {
    const { bytesRead } = await handle.read(buf, 0, Math.min(CHUNK_BYTES, size - base), base);
    if (bytesRead === 0) break;
    for (let o = 0; o < bytesRead; o += PAGE_BYTES) {
      const page = buf.subarray(o, Math.min(o + PAGE_BYTES, bytesRead));
      if (page.length === PAGE_BYTES && page.equals(ZERO_PAGE)) {
        zeroBytes += PAGE_BYTES;
        if (runStart < 0) runStart = base + o;
      } else {
        if (runStart >= 0) visit(runStart, base + o - runStart);
        runStart = -1;
      }
    }
  }
  if (runStart >= 0) visit(runStart, size - runStart);
  return zeroBytes;
}

/**
 * Deallocates every all-zero 4 KiB page of a file nobody maps (a reaped VM's `mem.bin`) with
 * `fallocate(PUNCH_HOLE | KEEP_SIZE)`. The apparent size and the bytes read back stay identical, so a later
 * `MAP_PRIVATE` restore is unchanged; only the allocated blocks shrink. Off Linux it only measures (`none`).
 */
export async function compactZeroPages(path: string): Promise<ZeroPageCompaction> {
  const apparentBytes = statSync(path).size;
  const allocatedBytesBefore = allocatedBytes(path);
  const fallocate = await loadFallocate();
  const handle = await open(path, fallocate ? "r+" : "r");
  try {
    const zeroBytes = await visitZeroRuns(handle, apparentBytes, (offset, length) => {
      if (!fallocate || fallocate(handle.fd, FALLOC_FL_KEEP_SIZE_PUNCH_HOLE, offset, length) === 0) return;
      throw new Error(`fallocate(PUNCH_HOLE) failed on ${path} at ${offset}+${length}`);
    });
    return {
      method: fallocate ? "punch_hole" : "none",
      apparentBytes,
      zeroBytes,
      allocatedBytesBefore,
      allocatedBytesAfter: allocatedBytes(path),
    };
  } finally {
    await handle.close();
  }
}
