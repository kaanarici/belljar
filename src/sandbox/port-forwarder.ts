// SPDX-License-Identifier: Apache-2.0
// Runs first in a Linux sandbox, whose network is separate and empty. It forwards connections between ports inside and
// socket files that lead outside, and then runs the command.
import net from "node:net";

/** Source and target of a connection: each a port in the sandbox, or a socket file. */
export type Forward = readonly [from: number | string, to: number | string];

if (import.meta.main) {
  const [forwards = "[]", pipes = "[]", cwd, ...command] = process.argv.slice(2);
  for (const [from, to] of JSON.parse(forwards) as Forward[]) {
    const server = net.createServer((near) => {
      const far = typeof to === "number" ? net.connect(to, "127.0.0.1") : net.connect(to);
      near.pipe(far).pipe(near);
      near.on("error", () => far.destroy());
      far.on("error", () => near.destroy());
    });
    const place = typeof from === "number" ? { port: from, host: "127.0.0.1" } : { path: from };
    await new Promise<void>((ready) => server.listen(place, ready));
  }
  // Pass on the additional file descriptors under the same numbers.
  const child = Bun.spawn(command, {
    cwd,
    stdio: ["inherit", "inherit", "inherit", ...JSON.parse(pipes)],
  });
  process.exit(await child.exited);
}
