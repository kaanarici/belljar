// SPDX-License-Identifier: Apache-2.0
// Firecracker's API, on a Unix socket.
import { existsSync } from "node:fs";
import http from "node:http";

const TIMEOUT_MS = 5_000;
const LOOK_AGAIN_MS = 2;

export function vmmCommand(
  binaryPath: string,
  { id, apiSocketPath, netns }: { id: string; apiSocketPath: string; netns?: string },
): string[] {
  const command = [binaryPath, "--api-sock", apiSocketPath, "--id", id];
  return netns ? ["ip", "netns", "exec", netns, ...command] : command;
}

/** Everything a machine was at one moment. */
export interface Frozen {
  readonly statePath: string;
  readonly memoryPath: string;
}

export class FirecrackerApi {
  constructor(private readonly socketPath: string) {}

  async listens(isWanted: () => boolean): Promise<void> {
    while (!existsSync(this.socketPath)) {
      if (!isWanted()) throw new Error("Firecracker did not start");
      await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
    }
  }

  #ask(method: "GET" | "PUT" | "PATCH", path: string, body?: object): Promise<string> {
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    const sent = body && JSON.stringify(body);
    const headers = {
      accept: "application/json",
      // One kept open can hang when it is used again.
      connection: "close",
      ...(sent && { "content-type": "application/json", "content-length": Buffer.byteLength(sent) }),
    };
    const { socketPath } = this;
    const request = http.request({ socketPath, path, method, headers, agent: false }, async (reply) => {
      const answer = Buffer.concat(await reply.toArray()).toString();
      const { statusCode = 0 } = reply;
      if (statusCode === 200 || statusCode === 204) resolve(answer);
      else reject(new Error(`Firecracker ${method} ${path} failed with HTTP ${statusCode}: ${answer}`));
    });
    request.setTimeout(TIMEOUT_MS, () =>
      request.destroy(new Error(`Firecracker ${method} ${path} timed out after ${TIMEOUT_MS}ms`)),
    );
    request.on("error", reject);
    request.end(sent);
    return promise;
  }

  async version(): Promise<string> {
    return JSON.parse(await this.#ask("GET", "/version")).firecracker_version;
  }

  /** Starts a machine from a kernel, with a disk it cannot write to. */
  async boot(machine: {
    readonly cores: number;
    readonly memoryMiB: number;
    readonly kernelPath: string;
    readonly kernelArgs: string;
    readonly rootfsPath: string;
    readonly vsockPath: string;
    readonly card?: { readonly tap: string; readonly guestMac: string };
  }): Promise<void> {
    const { cores, memoryMiB, kernelPath, kernelArgs, rootfsPath, vsockPath, card } = machine;
    const put = (path: string, body: object) => this.#ask("PUT", path, body);
    await put("/machine-config", { vcpu_count: cores, mem_size_mib: memoryMiB, smt: false });
    await put("/boot-source", { kernel_image_path: kernelPath, boot_args: kernelArgs });
    const root = { drive_id: "root", path_on_host: rootfsPath, is_root_device: true, is_read_only: true };
    await put("/drives/root", root);
    if (card) {
      const eth0 = { iface_id: "eth0", host_dev_name: card.tap, guest_mac: card.guestMac };
      await put("/network-interfaces/eth0", eth0);
    }
    await put("/vsock", { guest_cid: 3, uds_path: vsockPath });
    await put("/actions", { action_type: "InstanceStart" });
  }

  /** Stops it for good, and writes down all it was. */
  async freeze({ statePath, memoryPath }: Frozen): Promise<void> {
    const [major = 0, minor = 0] = (await this.version()).split(".").map(Number);
    await this.#ask("PATCH", "/vm", { state: "Paused" });
    await this.#ask("PUT", "/snapshot/create", {
      snapshot_type: "Full",
      snapshot_path: statePath,
      mem_file_path: memoryPath,
      // The files are not needed after a crash. Before 1.17 there was no way to say that.
      sync_snapshot_files: major > 1 || minor >= 17 ? false : undefined,
    });
  }

  /** Goes on where another was frozen. */
  async thaw({ statePath, memoryPath }: Frozen): Promise<void> {
    await this.#ask("PUT", "/snapshot/load", {
      snapshot_path: statePath,
      mem_backend: { backend_type: "File", backend_path: memoryPath },
      resume_vm: true,
    });
  }
}
