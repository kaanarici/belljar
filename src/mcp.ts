// SPDX-License-Identifier: Apache-2.0
// A room for assistants without a shell: a Model Context Protocol server on stdin and stdout with one tool, which runs
// a command in the room. The options of the room come from the assistant's settings, not from the assistant.
import { join } from "node:path";
import { name, version } from "../package.json";
import { type Call, serveCalls } from "./json-rpc.ts";
import { startProgram, stop } from "./sandbox/programs.ts";
import { REQUEST_LOG, summaryFrom } from "./storage/request-log.ts";
import { endRoom, findRoom, type RoomState } from "./supervision/rooms.ts";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_SECONDS = 120;
/** More output than this only fills up an assistant's context. */
const MAX_TEXT = 30_000;
const PICTURES = [
  { mimeType: "image/png", starts: Buffer.from("89504e47", "hex") },
  { mimeType: "image/jpeg", starts: Buffer.from("ffd8ff", "hex") },
];

/** Reads the output of a command: a picture in full, or the beginning and the end of a text, however long it is. */
async function readOutput(from: ReadableStream<Uint8Array>): Promise<{ text: string; picture?: object }> {
  const decoder = new TextDecoder();
  const half = MAX_TEXT / 2;
  const chunks: Uint8Array[] = [];
  let mimeType: string | undefined;
  let text = "";
  let left = 0;
  const cut = () => {
    left += text.length - MAX_TEXT;
    text = text.slice(0, half) + text.slice(-half);
  };
  for await (const chunk of from) {
    if (!text)
      mimeType ??= PICTURES.find(({ starts }) => starts.equals(chunk.subarray(0, starts.length)))?.mimeType;
    if (mimeType) chunks.push(chunk);
    else text += decoder.decode(chunk, { stream: true });
    if (text.length > MAX_TEXT * 10) cut();
  }
  if (mimeType)
    return { text, picture: { type: "image", data: Buffer.concat(chunks).toString("base64"), mimeType } };
  if (text.length > MAX_TEXT) cut();
  const note = `\n… (${left} characters left out: write to a file and read it in parts) …\n`;
  return { text: left ? text.slice(0, half) + note + text.slice(half) : text };
}

/** The one room of an assistant: opened when it is first needed, and again if it failed. */
class AssistantsRoom {
  #last?: RoomState;
  #opening?: Promise<RoomState>;

  constructor(private readonly open: () => Promise<RoomState>) {}

  get #isOpen(): boolean {
    return this.#last !== undefined && findRoom(this.#last.home)?.pid === this.#last.pid;
  }
  async enter(): Promise<RoomState> {
    if (this.#last && this.#isOpen) return this.#last;
    if (this.#last && Date.now() >= this.#last.until)
      throw new Error("The room is closed: its minutes are over. --minutes in the settings gives it more");
    // Several commands may arrive before the room is open.
    this.#opening ??= this.open().finally(() => {
      this.#opening = undefined;
    });
    this.#last = await this.#opening;
    return this.#last;
  }
  async end(): Promise<void> {
    await this.#opening?.catch(() => {});
    if (this.#last && this.#isOpen) await endRoom(this.#last);
  }
}

const toolFor = (about: string) => ({
  name: "run",
  description: `${about}\nRuns a command there. A command that prints a PNG or JPEG file, such as \`cat shot.png\`, shows it to you.`,
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "A shell line" },
      seconds: { type: "number", description: `How long it may take; ${DEFAULT_SECONDS} if left out` },
    },
    required: ["command"],
  },
});

/** Runs a command in the room, opening the room first if needed. Returns all that the assistant has to know. */
async function runTool(
  { room, folder }: { readonly room: AssistantsRoom; readonly folder: string },
  { command, seconds }: { readonly command: string; readonly seconds: number },
  cancelled: AbortSignal,
): Promise<object> {
  // Before the room opens, so that the summary includes the requests of its first page that were refused.
  const summary = summaryFrom(join(folder, REQUEST_LOG));
  const state = await room.enter();
  // The command may have been cancelled while the room was opening.
  if (cancelled.aborted) throw new Error("Cancelled before it began");
  const limit = AbortSignal.timeout(seconds * 1000);
  const child = startProgram(state, ["/bin/sh", "-c", command], "ignore", "pipe");
  AbortSignal.any([cancelled, limit]).addEventListener("abort", () => stop(child.pid));
  const [out, err] = await Promise.all([readOutput(child.stdout), readOutput(child.stderr)]);
  const code = await child.exited;
  const text = [
    out.text,
    err.text,
    limit.aborted ? `Stopped after ${seconds} s. "seconds" allows more.` : code && `Exit code ${code}.`,
    await summary(state.until),
  ];
  const said = { type: "text", text: text.filter(Boolean).join("\n") };
  return { content: [...(out.picture ? [out.picture] : []), said], isError: code !== 0 };
}

/** Serves calls until stdin ends. `about` is the description of the room for the assistant. */
export async function serveMcp(folder: string, open: () => Promise<RoomState>, about: string): Promise<void> {
  const room = new AssistantsRoom(open);
  const tool = toolFor(about);
  const running = new Map<unknown, AbortController>();

  const callTool = async ({ id, params }: Call) => {
    const { command, seconds = DEFAULT_SECONDS } = (params.arguments ?? {}) as Record<string, unknown>;
    if (params.name !== tool.name || typeof command !== "string" || !command || !(Number(seconds) > 0))
      throw new Error('The one tool is "run". It takes a "command", and "seconds" if you like');
    const cancelled = new AbortController();
    running.set(id, cancelled);
    try {
      return await runTool({ room, folder }, { command, seconds: Number(seconds) }, cancelled.signal);
    } catch (error) {
      return { content: [{ type: "text", text: (error as Error).message }], isError: true };
    } finally {
      running.delete(id);
    }
  };
  await serveCalls(async (call) => {
    const { method, params } = call;
    switch (method) {
      case "initialize": {
        const asked = String(params.protocolVersion);
        return {
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name, version },
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: [tool] };
      case "tools/call":
        return callTool(call);
      case "notifications/cancelled":
        running.get(params.requestId)?.abort();
        return undefined;
      default:
        return undefined;
    }
  });
  // If this process is killed instead, the room notices that its owner is gone and ends.
  await room.end();
}
