// Alternative B: handwritten TS client, typed from the implementation. DESCRIPTORS is checked by check.ts.
import type { Transport } from "../shared/rt.ts";
import type { Input, Output } from "./ops.ts";

export const VERSION = "1.1";
export const DESCRIPTORS = {
  create: ["url"],
  snapshot: ["session"],
  act: ["session", "ref", "action"],
  upload: ["session", "ref", "name", "data_b64"],
  handoff: ["session", "to", "reason"],
  watch: ["session", "after", "limit", "wait_ms"],
  close: ["session"],
};

export class Client {
  constructor(private t: Transport) {}
  create(args: Input<"create">): Promise<Output<"create">> {
    return this.t("create", args, false);
  }
  snapshot(args: Input<"snapshot">): Promise<Output<"snapshot">> {
    return this.t("snapshot", args, false);
  }
  act(args: Input<"act">): Promise<Output<"act">> {
    return this.t("act", args, false);
  }
  upload(args: Input<"upload">): Promise<Output<"upload">> {
    return this.t("upload", args, false);
  }
  handoff(args: Input<"handoff">): Promise<Output<"handoff">> {
    return this.t("handoff", args, false);
  }
  watch(args: Input<"watch">): Promise<Output<"watch">> {
    return this.t("watch", args, true);
  }
  close(args: Input<"close">): Promise<Output<"close">> {
    return this.t("close", args, false);
  }
}
