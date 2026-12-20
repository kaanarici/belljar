import http from "node:http";

export class FirecrackerApiError extends Error {
  readonly code = "FIRECRACKER_API_ERROR";
  readonly method: string;
  readonly path: string;
  readonly statusCode: number;
  readonly body: string;

  constructor(method: string, path: string, statusCode: number, body: string) {
    super(`Firecracker API ${method} ${path} failed with HTTP ${statusCode}: ${body}`);
    this.name = "FirecrackerApiError";
    this.method = method;
    this.path = path;
    this.statusCode = statusCode;
    this.body = body;
  }
}

export interface FirecrackerMachineConfig {
  vcpu_count: number;
  mem_size_mib: number;
  smt?: boolean;
}

export interface FirecrackerBootSource {
  kernel_image_path: string;
  boot_args: string;
  initrd_path?: string;
}

export interface FirecrackerDriveConfig {
  drive_id: string;
  path_on_host: string;
  is_root_device: boolean;
  is_read_only: boolean;
}

export interface FirecrackerVsockConfig {
  guest_cid: number;
  uds_path: string;
}

export interface FirecrackerNetworkInterfaceConfig {
  iface_id: string;
  host_dev_name: string;
  guest_mac?: string;
  allow_mmds_requests?: boolean;
}

export interface FirecrackerSnapshotCreateConfig {
  snapshot_type: "Full" | "Diff";
  snapshot_path: string;
  mem_file_path: string;
  /** Firecracker >= 1.17: `false` skips the fsync of both files (only crash durability is lost). */
  sync_snapshot_files?: boolean;
}

/** Whether a Firecracker version accepts `sync_snapshot_files` (its API rejects unknown fields). */
export function supportsSnapshotFileSyncFlag(firecrackerVersion: string): boolean {
  const match = /^v?(\d+)\.(\d+)/.exec(firecrackerVersion);
  const major = Number(match?.[1] ?? 0);
  return major > 1 || (major === 1 && Number(match?.[2] ?? 0) >= 17);
}

/**
 * Firecracker v1.18 `PUT /snapshot/load` body. The vsock device is restored at the `uds_path` stored in
 * the snapshot; a relative `uds_path` resolves against the restoring VMM's cwd, so each clone gets its own.
 */
export interface FirecrackerSnapshotLoadConfig {
  snapshot_path: string;
  mem_backend: { backend_type: "File"; backend_path: string };
  track_dirty_pages?: boolean;
  resume_vm?: boolean;
  network_overrides?: Array<{ iface_id: string; host_dev_name: string }>;
}

export class FirecrackerUdsClient {
  readonly socketPath: string;
  private readonly defaultTimeoutMs: number;

  constructor(socketPath: string, defaultTimeoutMs = 5_000) {
    this.socketPath = socketPath;
    this.defaultTimeoutMs = defaultTimeoutMs;
  }

  request(
    method: "GET" | "PUT" | "PATCH",
    path: string,
    body?: Record<string, unknown>,
    expectedStatus = 204,
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<string> {
    const serialized = body !== undefined ? JSON.stringify(body) : undefined;
    return new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          socketPath: this.socketPath,
          path,
          method,
          // One request per connection: a pooled keep-alive socket to a VMM that just exited hangs or ECONNRESETs.
          agent: false,
          headers: {
            accept: "application/json",
            connection: "close",
            ...(serialized !== undefined
              ? {
                  "content-type": "application/json",
                  "content-length": Buffer.byteLength(serialized, "utf8"),
                }
              : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            const status = res.statusCode ?? 0;
            if (status !== expectedStatus) {
              reject(new FirecrackerApiError(method, path, status, text));
              return;
            }
            resolve(text);
          });
        },
      );

      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`Firecracker API ${method} ${path} timed out after ${timeoutMs}ms`));
      });
      req.on("error", reject);

      if (serialized !== undefined) {
        req.write(serialized);
      }
      req.end();
    });
  }

  async getVersion(): Promise<{ firecracker_version: string }> {
    const raw = await this.request("GET", "/version", undefined, 200);
    return JSON.parse(raw) as { firecracker_version: string };
  }

  async getInstanceInfo(): Promise<{ id: string; state: string; vmm_version: string }> {
    const raw = await this.request("GET", "/", undefined, 200);
    return JSON.parse(raw) as { id: string; state: string; vmm_version: string };
  }

  async putMachineConfig(config: FirecrackerMachineConfig): Promise<void> {
    await this.request("PUT", "/machine-config", { ...config }, 204);
  }

  async putBootSource(source: FirecrackerBootSource): Promise<void> {
    await this.request("PUT", "/boot-source", { ...source }, 204);
  }

  async putDrive(driveId: string, config: FirecrackerDriveConfig): Promise<void> {
    await this.request("PUT", `/drives/${encodeURIComponent(driveId)}`, { ...config }, 204);
  }

  async putVsock(config: FirecrackerVsockConfig): Promise<void> {
    await this.request("PUT", "/vsock", { ...config }, 204);
  }

  async putNetworkInterface(ifaceId: string, config: FirecrackerNetworkInterfaceConfig): Promise<void> {
    await this.request("PUT", `/network-interfaces/${encodeURIComponent(ifaceId)}`, { ...config }, 204);
  }

  async startInstance(): Promise<void> {
    await this.request("PUT", "/actions", { action_type: "InstanceStart" }, 204);
  }

  async pauseVm(): Promise<void> {
    await this.request("PATCH", "/vm", { state: "Paused" }, 204);
  }

  async resumeVm(): Promise<void> {
    await this.request("PATCH", "/vm", { state: "Resumed" }, 204);
  }

  async createSnapshot(config: FirecrackerSnapshotCreateConfig): Promise<void> {
    await this.request("PUT", "/snapshot/create", { ...config }, 204);
  }

  async loadSnapshot(config: FirecrackerSnapshotLoadConfig): Promise<void> {
    await this.request("PUT", "/snapshot/load", { ...config }, 204);
  }
}
