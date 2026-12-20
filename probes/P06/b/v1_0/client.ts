// Alternative B: handwritten TS client as released in 1.0 (kept for N-1 conformance).
import type { Transport } from "../../shared/rt.ts";

export const VERSION = "1.0";
export const DESCRIPTORS = {
  create: ["url"],
  snapshot: ["session"],
  act: ["session", "ref", "action"],
  upload: ["session", "ref", "name", "data_b64"],
  handoff: ["session", "to"],
  watch: ["session", "after", "limit", "wait_ms"],
  close: ["session"],
};

type S = { session: string };
export class Client {
  constructor(private t: Transport) {}
  create(args: { url: string }): Promise<{ session: string }> {
    return this.t("create", args, false);
  }
  snapshot(args: S): Promise<any> {
    return this.t("snapshot", args, false);
  }
  act(args: S & { ref: string; action: "click" }): Promise<{ revision: number }> {
    return this.t("act", args, false);
  }
  upload(args: S & { ref: string; name: string; data_b64: string }): Promise<{ bytes: number; sha256: string; revision: number }> {
    return this.t("upload", args, false);
  }
  handoff(args: S & { to: "agent" | "human" }): Promise<{ controller: string; epoch: number }> {
    return this.t("handoff", args, false);
  }
  watch(args: S & { after: number; limit: number; wait_ms: number }): Promise<any[]> {
    return this.t("watch", args, true);
  }
  close(args: S): Promise<{ closed: boolean }> {
    return this.t("close", args, false);
  }
}
