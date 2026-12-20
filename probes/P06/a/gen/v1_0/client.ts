// GENERATED from catalog.ts (v1.0). Do not edit.
import type { Transport } from "../../../shared/rt.ts";
import type * as T from "./types.ts";
export const VERSION = "1.0";
export class Client {
  constructor(private t: Transport) {}
  create(args: T.CreateInput): Promise<T.CreateOutput> {
    return this.t("create", args, false);
  }
  snapshot(args: T.SnapshotInput): Promise<T.SnapshotOutput> {
    return this.t("snapshot", args, false);
  }
  act(args: T.ActInput): Promise<T.ActOutput> {
    return this.t("act", args, false);
  }
  upload(args: T.UploadInput): Promise<T.UploadOutput> {
    return this.t("upload", args, false);
  }
  handoff(args: T.HandoffInput): Promise<T.HandoffOutput> {
    return this.t("handoff", args, false);
  }
  watch(args: T.WatchInput): Promise<T.WatchOutput[]> {
    return this.t("watch", args, true);
  }
  close(args: T.CloseInput): Promise<T.CloseOutput> {
    return this.t("close", args, false);
  }
}
