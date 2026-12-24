// SPDX-License-Identifier: Apache-2.0
// The room for assistants without a shell of their own: a Model Context Protocol server on stdin and stdout with one
// tool, which runs a command in the room. Whoever writes the assistant's settings decides what the room is.
import { statSync } from "node:fs";
import { join } from "node:path";
import { RECORD } from "./folder.ts";
import { startProgram, stop } from "./programs.ts";
import { sinceThen } from "./record.ts";
import { endRoom, findRoom, type RoomState } from "./rooms.ts";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const DEFAULT_SECONDS = 120;
/** More than this fills an assistant's head and helps nobody. */
const MAX_TEXT = 30_000;
const IMAGES = [
  { mimeType: "image/png", starts: Buffer.from("89504e47", "hex") },
  { mimeType: "image/jpeg", starts: Buffer.from("ffd8ff", "hex") },
];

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
async function hear(from: ReadableStream<Uint8Array>): Promise<{ text: string; image?: object }> {
  const decoder = new TextDecoder();
  const half = MAX_TEXT / 2;
  const picture: Uint8Array[] = [];
  let mimeType: string | undefined;
  let text = "";
  let left = 0;
  const cut = () => {
    left += text.length - MAX_TEXT;
    text = text.slice(0, half) + text.slice(-half);
  };
  for await (const chunk of from) {
    if (!text)
      mimeType ??= IMAGES.find(({ starts }) => starts.equals(chunk.subarray(0, starts.length)))?.mimeType;
    if (mimeType) picture.push(chunk);
    else text += decoder.decode(chunk, { stream: true });
    if (text.length > MAX_TEXT * 10) cut();
  }
  if (mimeType)
    return { text, image: { type: "image", data: Buffer.concat(picture).toString("base64"), mimeType } };
  if (text.length > MAX_TEXT) cut();
  const why = `\n… (${left} characters left out: write to a file and read it in parts) …\n`;
  return { text: left ? text.slice(0, half) + why + text.slice(half) : text };
}

async function run(state: RoomState, size: number, line: string, seconds: number, signal: AbortSignal) {
  const recordFile = join(state.shell.folder, RECORD);
  const limit = AbortSignal.timeout(seconds * 1000);
  const child = startProgram(state, ["/bin/sh", "-c", line], "ignore", "pipe");
  AbortSignal.any([signal, limit]).addEventListener("abort", () => stop(child.pid));
  const [out, err] = await Promise.all([hear(child.stdout), hear(child.stderr)]);
  const code = await child.exited;
  const ended = limit.aborted
    ? `Stopped after ${seconds} s. "seconds" allows more.`
    : code
      ? `Exit code ${code}.`
      : "";
  const text = [out.text, err.text, ended, await sinceThen(recordFile, size, state.until)];
  return {
    content: [...(out.image ? [out.image] : []), { type: "text", text: text.filter(Boolean).join("\n") }],
    isError: code !== 0,
  };
}

/** Answers until its input ends. The room is opened when it is first needed, and is this one's alone. */
export async function serveMcp(folder: string, open: () => Promise<RoomState>, about: string): Promise<void> {
  /** The last room there was. */
  let last: RoomState | undefined;
  let entering: Promise<RoomState> | undefined;
  const isOpen = ({ home, pid }: RoomState) => findRoom(home)?.pid === pid;
  /** The room there is, or a new one if it failed. One whose time was over stays over. */
  const enter = async (): Promise<RoomState> => {
    if (last && isOpen(last)) return last;
    if (last && Date.now() >= last.until)
      throw new Error("The room is closed: its minutes are over. --minutes in the settings gives it more");
    // Several commands may come at once, before there is one.
    entering ??= open().finally(() => {
      entering = undefined;
    });
    last = await entering;
    return last;
  };
  const running = new Map<number | string, AbortController>();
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
  const answer = async ({ id = "", method, params = {} }: Request): Promise<object | undefined> => {
    switch (method) {
      case "initialize": {
        const { protocolVersion = "" } = params;
        return {
          protocolVersion: VERSIONS.includes(protocolVersion) ? protocolVersion : VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "belljar", version: "0.2.0" },
        };
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: [tool] };
      case "tools/call": {
        const { command, seconds = DEFAULT_SECONDS } = params.arguments ?? {};
        if (params.name !== tool.name || !command)
          throw new Error('The one tool is "run", and it takes a "command"');
        const cancelled = new AbortController();
        running.set(id, cancelled);
        try {
          // Also what the first page asked for in vain, if this opens the room.
          const { size } = statSync(join(folder, RECORD), { throwIfNoEntry: false }) ?? { size: 0 };
          const state = await enter();
          // Opening takes a moment, in which they may have thought better of it.
          if (cancelled.signal.aborted) throw new Error("Cancelled before it began");
          return await run(state, size, command, seconds, cancelled.signal);
        } catch (error) {
          return { content: [{ type: "text", text: (error as Error).message }], isError: true };
        } finally {
          running.delete(id);
        }
      }
    }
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
    void answer(request).then(
      (result) =>
        say(result ? { id, result } : { id, error: { code: -32601, message: `No method ${method}` } }),
      (error) => say({ id, error: { code: -32602, message: error.message } }),
    );
  }
  // When the assistant ends without a word instead, the room notices by itself.
  await entering?.catch(() => {});
  if (last && isOpen(last)) await endRoom(last);
}
