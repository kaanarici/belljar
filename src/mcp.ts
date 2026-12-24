// SPDX-License-Identifier: Apache-2.0
// A room for assistants without a shell of their own: a Model Context Protocol server on stdin and stdout with one
// tool, which runs a command in the room. Whoever writes the assistant's settings decides what the room is.
import { join } from "node:path";
import { startProgram, stop } from "./sandbox/programs.ts";
import { REQUEST_LOG, summaryFrom } from "./storage/request-log.ts";
import { endRoom, findRoom, type RoomState } from "./supervision/room-process.ts";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_SECONDS = 120;
/** More than this fills an assistant's head and helps nobody. */
const MAX_TEXT = 30_000;
const PICTURES = [
  { mimeType: "image/png", starts: Buffer.from("89504e47", "hex") },
  { mimeType: "image/jpeg", starts: Buffer.from("ffd8ff", "hex") },
];
const UNKNOWN_METHOD = -32601;
const WRONG_PARAMS = -32602;

interface Request {
  readonly id?: number | string;
  readonly method: string;
  readonly params?: {
    readonly name?: string;
    readonly requestId?: number | string;
    readonly protocolVersion?: string;
    readonly arguments?: { readonly command?: string; readonly seconds?: number };
  };
}

/** What a command prints: a picture whole, a text's beginning and end, however long it goes on. */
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
    // Several commands may come at once, before there is one.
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

/** Answers until its input ends. `about` is what the assistant is told. */
export async function serveMcp(folder: string, open: () => Promise<RoomState>, about: string): Promise<void> {
  const room = new AssistantsRoom(open);
  const running = new Map<number | string, AbortController>();

  const run = async (command: string, seconds: number, cancelled: AbortSignal) => {
    // Before the room is opened, if it is for this command: what its first page asked for in vain counts too.
    const summary = summaryFrom(join(folder, REQUEST_LOG));
    const state = await room.enter();
    // Opening takes a moment, in which they may have thought better of it.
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
    return {
      content: [
        ...(out.picture ? [out.picture] : []),
        { type: "text", text: text.filter(Boolean).join("\n") },
      ],
      isError: code !== 0,
    };
  };

  const tool = {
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
  };
  const callTool = async (
    id: number | string,
    { name, arguments: given = {} }: NonNullable<Request["params"]>,
  ) => {
    const { command, seconds = DEFAULT_SECONDS } = given;
    if (name !== tool.name || !command) throw new Error('The one tool is "run", and it takes a "command"');
    const cancelled = new AbortController();
    running.set(id, cancelled);
    try {
      return await run(command, seconds, cancelled.signal);
    } catch (error) {
      return { content: [{ type: "text", text: (error as Error).message }], isError: true };
    } finally {
      running.delete(id);
    }
  };
  /** Undefined for a method that it does not know. */
  const answer = async ({ id = "", method, params = {} }: Request): Promise<object | undefined> => {
    if (method === "initialize") {
      const { protocolVersion = "" } = params;
      return {
        protocolVersion: VERSIONS.includes(protocolVersion) ? protocolVersion : VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "belljar", version: "0.2.0" },
      };
    }
    if (method === "ping") return {};
    if (method === "tools/list") return { tools: [tool] };
    if (method === "tools/call") return callTool(id, params);
    return undefined;
  };
  const say = (message: object) =>
    void process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  for await (const line of console) {
    if (!line.trim()) continue;
    const request: Request = JSON.parse(line);
    const { id, method, params } = request;
    if (method === "notifications/cancelled") running.get(params?.requestId ?? "")?.abort();
    if (id === undefined) continue;
    const unknown = { code: UNKNOWN_METHOD, message: `No method ${method}` };
    void answer(request).then(
      (result) => say(result ? { id, result } : { id, error: unknown }),
      (error) => say({ id, error: { code: WRONG_PARAMS, message: error.message } }),
    );
  }
  // When the assistant ends without a word instead, the room notices by itself.
  await room.end();
}
