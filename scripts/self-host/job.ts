// SPDX-License-Identifier: Apache-2.0
// The job every self-host check hands out: fill in a form and send it once. The site that gets it keeps count.
import type { BrowserSession } from "@belljar/sdk";

/** How often each job's form arrived. */
export const received = new Map<string, number>();

export const startSite = (hostname = "127.0.0.1") =>
  Bun.serve({
    hostname,
    port: 0,
    async fetch(req) {
      const job = new URL(req.url).searchParams.get("job") ?? "";
      if (req.method === "POST") {
        received.set(job, (received.get(job) ?? 0) + 1);
        await Bun.sleep(100);
        return new Response("saved");
      }
      // The real button moves and has a look-alike, so a fixed position or a loose match submits nothing.
      const real = '<button id="go">Send application</button>';
      const decoy = '<button id="no">Save application draft</button>';
      const buttons = Bun.hash(job) % 2n === 0n ? real + decoy : decoy + real;
      return new Response(
        `<!doctype html><title>Apply</title><label>Full name <input id="name"></label>${buttons}<p id="state">open</p><script>
document.getElementById("go").onclick = async () => {
  const name = document.getElementById("name").value;
  if (name !== ${JSON.stringify(job)}) return;
  await fetch(location.href, { method: "POST" });
  document.getElementById("state").textContent = "Application received";
};</script>`,
        { headers: { "content-type": "text/html" } },
      );
    },
  });

/** `mark` hears of each step once it is done. */
export async function apply(
  session: BrowserSession,
  origin: string,
  job: string,
  mark: (step: string) => void,
): Promise<void> {
  await session.goto(`${origin}/?job=${job}`);
  mark("goto");
  const page = await session.snapshot();
  mark("snapshot");
  const name = page.find({ role: "textbox", name: "Full name" });
  const send = page.find({ role: "button", name: "Send application" });
  if (!name || !send) throw new Error("form not found");
  await session.act({ op: "fill", target: name, value: job });
  mark("fill");
  await session.act({ op: "click", target: send });
  mark("click");
  const deadline = Date.now() + 10_000;
  while (!(await session.snapshot({ diff: false })).tree.includes("Application received")) {
    if (Date.now() > deadline) throw new Error("no confirmation on the page");
    await Bun.sleep(50);
  }
  mark("confirm");
}
