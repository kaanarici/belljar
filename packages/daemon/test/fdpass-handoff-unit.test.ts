// SPDX-License-Identifier: Apache-2.0
import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { loadFdPass, verifyFdHandoff } from "../src/fdpass.ts";

const children: Bun.Subprocess[] = [];
afterAll(() => {
  for (const child of children) child.kill("SIGKILL");
});

async function firstLine(
  child: Bun.Subprocess<"ignore", "pipe", "inherit">,
): Promise<Record<string, number>> {
  const reader = child.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) throw new Error("child exited before reporting");
    text += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return JSON.parse(text.slice(0, text.indexOf("\n")));
}

test("helper passes and Bun adopts an fd in-process", async () => {
  // The first load may compile the helper; the limit is on passing a socket, not on the C compiler.
  await loadFdPass();
  expect((await verifyFdHandoff()).ms).toBeLessThan(1_000);
});

test("a client socket handed to an owner survives SIGKILL of the agent that accepted it", async () => {
  const fp = await loadFdPass();
  const [agentEnd, ownerEnd] = fp.socketpair();
  const spawn = (script: string, fd: number) => {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", script)], {
      stdio: ["ignore", "pipe", "inherit", fd],
    });
    children.push(child);
    return child;
  };
  const owner = spawn("fd-owner.ts", ownerEnd);
  const agent = spawn("fd-agent.ts", agentEnd);
  fp.close(agentEnd);
  fp.close(ownerEnd);
  const { pid: ownerPid } = await firstLine(owner);
  const { port } = await firstLine(agent);

  const lines: string[] = [];
  let wake = () => {};
  const client = await Bun.connect({
    hostname: "127.0.0.1",
    port: port as number,
    socket: {
      data(_s, buf) {
        lines.push(...buf.toString().trim().split("\n"));
        wake();
      },
    },
  });
  const ask = async (word?: string) => {
    const want = lines.length + 1;
    if (word) client.write(word);
    while (lines.length < want) await new Promise<void>((r) => (wake = r));
    return lines.at(-1);
  };

  // The agent has closed its copy once the owner greets, so no byte can land in the agent.
  expect(await ask()).toBe(`${ownerPid}:0:adopted`);
  expect(await ask("before")).toBe(`${ownerPid}:1:before`);
  agent.kill("SIGKILL");
  await agent.exited;
  await Bun.sleep(30); // Let the owner observe control EOF before checking the client again.
  expect(await ask("after")).toBe(`${ownerPid}:2:after`);
  client.end();
});
