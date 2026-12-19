// GENERATED from catalog.ts. Do not edit.
import type { Ctx } from "../../shared/server.ts";
export type CreateInput = { url: string };
export type CreateOutput = { session: string };
export type SnapshotInput = { session: string };
export type SnapshotOutput = { url: string; title: string; elements: unknown[]; revision: number };
export type ActInput = { session: string; ref: string; action: "click" };
export type ActOutput = { revision: number };
export type UploadInput = { session: string; ref: string; name: string; data_b64: string };
export type UploadOutput = { bytes: number; sha256: string; revision: number };
export type HandoffInput = { session: string; to: "agent" | "human"; reason?: string };
export type HandoffOutput = { controller: string; epoch: number };
export type WatchInput = { session: string; after: number; limit: number; wait_ms: number };
export type WatchOutput = { seq: number; type: string; data: Record<string, unknown> };
export type CloseInput = { session: string };
export type CloseOutput = { closed: boolean };
export type Handlers = {
  create: (ctx: Ctx & { args: CreateInput }) => Promise<CreateOutput>;
  snapshot: (ctx: Ctx & { args: SnapshotInput }) => Promise<SnapshotOutput>;
  act: (ctx: Ctx & { args: ActInput }) => Promise<ActOutput>;
  upload: (ctx: Ctx & { args: UploadInput }) => Promise<UploadOutput>;
  handoff: (ctx: Ctx & { args: HandoffInput }) => Promise<HandoffOutput>;
  watch: (ctx: Ctx & { args: WatchInput }) => AsyncIterable<WatchOutput>;
  close: (ctx: Ctx & { args: CloseInput }) => Promise<CloseOutput>;
};
