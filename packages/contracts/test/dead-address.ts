// SPDX-License-Identifier: Apache-2.0
import net from "node:net";

/** From here on, Linux and macOS give ports to whoever asks for any, also one that was free a moment ago. */
export const GIVEN_AWAY_FROM = 32_768;

/** Where no server is, and none will be while the tests run. A server that was stopped may soon have a successor. */
export async function deadAddress(): Promise<string> {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    const isTaken = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, "127.0.0.1");
      socket.once("connect", () => resolve(true)).once("error", () => resolve(false));
      socket.once("connect", () => socket.destroy());
    });
    if (!isTaken) return `http://127.0.0.1:${port}`;
  }
}
