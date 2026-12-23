// SPDX-License-Identifier: Apache-2.0
// Tests that change addresses and firewalls do that in a network of their own, never in the one of this machine.
import { readlinkSync } from "node:fs";

export const isRoot = process.platform === "linux" && process.getuid?.() === 0;
const networkOf = (pid: number | "self") => readlinkSync(`/proc/${pid}/ns/net`);
/** Whether this process has a network that is not the machine's. */
export const isApart = isRoot && networkOf("self") !== networkOf(1);

/**
 * Runs a test file again, in a new network with nothing in it. Names of networks and locks are kept in `/run`, so it
 * gets one of its own before anything is written there.
 */
export async function runApart(file: string): Promise<{ code: number; out: string }> {
  // The list of name servers is often a link into `/run`, and each guest puts its own in that place.
  const line = `mount -t tmpfs none /run
    names=$(readlink -m /etc/resolv.conf)
    mkdir -p "$(dirname "$names")"
    [ -e "$names" ] || : > "$names"
    mkdir -p /etc/netns
    mount -t tmpfs none /etc/netns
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
