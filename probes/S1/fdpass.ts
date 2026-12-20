// SPDX-License-Identifier: Apache-2.0
import { loadLibcBackend } from "./fdpass-libc.ts";
import { loadHelperBackend, type FdPassBackend } from "./fdpass-native.ts";

export type { FdPassBackend };
export type BackendKind = "libc" | "helper";

export function loadFdPass(kind: BackendKind): FdPassBackend {
  return kind === "helper" ? loadHelperBackend() : loadLibcBackend();
}
