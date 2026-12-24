// SPDX-License-Identifier: Apache-2.0
// The room for assistants without a shell of their own: a Model Context Protocol server on stdin and stdout with one
// tool, which runs a command in the room. Whoever writes the assistant's settings decides what the room is.
import { statSync } from "node:fs";
import { join } from "node:path";
import { sinceThen } from "./record.ts";
import type { RoomState } from "./rooms.ts";
import { inRoom } from "./shell.ts";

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

const shorten = (text: string) =>
  text.length <= MAX_TEXT
    ? text
    : `${text.slice(0, MAX_TEXT / 2)}\n… (${text.length - MAX_TEXT} characters left out: write to a file and read it in parts) …\n${text.slice(-MAX_TEXT / 2)}`;

async function run(state: RoomState, line: string, seconds: number, signal: AbortSignal) {
  const { folder } = state.shell;
  const recordFile = join(folder, "record.jsonl");
  const { size } = statSync(recordFile);
  const { command, env } = inRoom(state.shell, ["/bin/sh", "-c", line]);
  const limit = AbortSignal.timeout(seconds * 1000);
  const child = Bun.spawn(command, {
    ...{ cwd: folder, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", killSignal: "SIGKILL" },
    signal: AbortSignal.any([signal, limit]),
  });
  const [out, err] = await Promise.all([
    new Response(child.stdout).arrayBuffer().then(Buffer.from),
    new Response(child.stderr).text(),
  ]);
  const code = await child.exited;
  const image = IMAGES.find(({ starts }) => out.subarray(0, starts.length).equals(starts));
  const ended = limit.aborted
    ? `Stopped after ${seconds} s. "seconds" allows more.`
    : code
      ? `Exit code ${code}.`
      : "";
  const text = [
    image ? "" : shorten(out.toString()),
    shorten(err),
    ended,
    sinceThen(recordFile, size, state.until),
  ];
  return {
    content: [
      ...(image ? [{ type: "image", data: out.toString("base64"), mimeType: image.mimeType }] : []),
      { type: "text", text: text.filter(Boolean).join("\n") },
    ],
    isError: code !== 0,
  };
}

/** Answers until its input ends. The room is opened when it is first needed. */
export async function serveMcp(open: () => Promise<RoomState>, about: string): Promise<void> {
  let room: Promise<RoomState> | undefined;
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
        const stop = new AbortController();
        running.set(id, stop);
        try {
          room ??= open();
          return await run(await room, command, seconds, stop.signal);
        } catch (error) {
          // It may open the next time: a site can come back.
          room = undefined;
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
}
