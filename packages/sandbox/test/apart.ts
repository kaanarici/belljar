// SPDX-License-Identifier: Apache-2.0
// Tests that change addresses and firewalls do that in a network of their own, never in the one of this machine.
import { readlinkSync } from "node:fs";

export const isRoot = process.platform === "linux" && process.getuid?.() === 0;
const networkOf = (pid: number | "self") => readlinkSync(`/proc/${pid}/ns/net`);
/** Whether this process has a network that is not the machine's. */
export const isApart = isRoot && networkOf("self") !== networkOf(1);

/** Runs a test file again, in a new network with nothing in it. Names of networks there are not seen here either. */
export async function runApart(file: string): Promise<{ code: number; out: string }> {
  const line = `for dir in /run/netns /run/belljar /etc/netns; do mkdir -p $dir; mount -t tmpfs none $dir; done
    ip link set lo up
    exec "$0" test "$1"`;
  const inside = ["sh", "-ec", line, process.execPath, file];
  const child = Bun.spawn(["unshare", "--net", "--mount", ...inside], { stdout: "pipe", stderr: "pipe" });
  const [out, errors] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, out: out + errors };
}
