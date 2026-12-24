// SPDX-License-Identifier: Apache-2.0
// Runs first in a Linux box, which has a network of its own with nothing in it, and carries connections between ports
// in there and socket files that lead out. Then it runs the command.
import net from "node:net";

/** From where to where: a port in the box, or a socket file. */
export type Carry = readonly [from: number | string, to: number | string];

if (import.meta.main) {
  const [carries = "[]", pipes = "[]", ...command] = process.argv.slice(2);
  for (const [from, to] of JSON.parse(carries) as Carry[]) {
    const server = net.createServer((near) => {
      const far = typeof to === "number" ? net.connect(to, "127.0.0.1") : net.connect(to);
      near.pipe(far).pipe(near);
      near.on("error", () => far.destroy());
      far.on("error", () => near.destroy());
    });
    const place = typeof from === "number" ? { port: from, host: "127.0.0.1" } : { path: from };
    await new Promise<void>((ready) => server.listen(place, ready));
  }
  // What it was given besides by number, the command gets under the same numbers.
  const child = Bun.spawn(command, { stdio: ["inherit", "inherit", "inherit", ...JSON.parse(pipes)] });
  process.exit(await child.exited);
}
