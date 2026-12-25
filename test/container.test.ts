// SPDX-License-Identifier: Apache-2.0
// The container as the README starts it. Needs Docker on Linux and the image: BELLJAR_IMAGE=belljar bun test container
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const image = process.env.BELLJAR_IMAGE;
const KEY = "a-key-for-these-tests";
const headers = { authorization: `Bearer ${KEY}` };
const names = new Set<string>();
const docker = (...args: string[]) => Bun.$`docker ${args}`.env({ ...process.env, BELLJAR_KEY: KEY }).text();
afterAll(async () => {
  if (names.size) await docker("rm", "--force", "--volumes", ...names);
}, 30_000);

const site = Bun.serve({
  port: 0,
  fetch: () =>
    new Response("<title>Shop</title>", {
      headers: { "content-type": "text/html", "set-cookie": "session=ada; Max-Age=9999" },
    }),
});

async function hasStarted(name: string, at: string) {
  for (let i = 0; i < 100; i++) {
    if (await fetch(at).catch(() => undefined)) return;
    await Bun.sleep(100);
  }
  throw new Error(`The server did not start: ${await Bun.$`docker logs ${name} 2>&1`.text()}`);
}
/** Runs the command in the README under another name and port, and with `--private`, for a site of this computer. */
async function container(name: string, port: number, data = ["-v", `${name}:/data`]) {
  names.add(name);
  const gateway = await docker("network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}");
  // As the name of another container is: without a dot, and leading to an address of the network.
  const start = `http://shop:${site.port}/`;
  const shop = ["--add-host", `shop:${gateway.trim()}`];
  const readme = readFileSync(join(import.meta.dir, "../README.md"), "utf8");
  const [, command = ""] = /^docker (run [\s\S]*? belljar)\n/m.exec(readme) ?? [];
  const [run = "", ...options] = command
    .replace(" -v belljar:/data", "")
    .replace("127.0.0.1:8790:", `127.0.0.1:${port}:`)
    .replace(/ belljar$/, "")
    .split(/[\s\\]+/);
  await docker(run, ...options, ...shop, ...data, "--name", name, image as string, "--private");
  const at = `http://127.0.0.1:${port}`;
  await hasStarted(name, at);
  const open = async (more: object = {}) => {
    const body = JSON.stringify({ start, ...more });
    const answer = await fetch(`${at}/rooms`, { method: "POST", headers, body });
    return (await answer.json()) as Record<string, string>;
  };
  return { at, open };
}

test.skipIf(!image)(
  "a room has the programs that its instructions name, and a new container on the same volume knows it",
  async () => {
    const { at, open } = await container("belljar-kept", 28_790);
    const { link = "", instructions, error } = await open({ login: "night", note: "job 1" });
    expect(error).toBeUndefined();
    const [, named = ""] = /anything in there: (.*), a shell line/.exec(instructions ?? "") ?? [];
    expect(named).toBe("bun, python3");
    const command = named
      .split(", ")
      .map((name) => `${name} --version`)
      .join(" && ");
    const said = await fetch(`${link}/run?command=${encodeURIComponent(command)}`, { method: "POST" });
    expect(await said.text()).toContain('"exit":0');

    // The way to update it, although here to the same version.
    await docker("stop", "belljar-kept");
    await docker("rm", "belljar-kept");
    await container("belljar-kept", 28_790);
    const get = async (path: string) => (await fetch(`${at}/${path}`, { headers })).json();
    expect(await get("logins")).toEqual({ logins: ["night"] });
    expect(await get("rooms/closed")).toMatchObject({
      rooms: [{ link, note: "job 1", why: "it was asked to close" }],
    });
    expect(await docker("logs", "belljar-kept")).toContain('"event":"closed"');
  },
  120_000,
);

test.skipIf(!image)(
  "a picture of a page shows the letters of the world's languages, and not empty boxes",
  async () => {
    const { open } = await container("belljar-letters", 28_794);
    const { link = "" } = await open();
    const script = `import { page } from "belljar";
console.log(await page.evaluate(() => {
  const draw = (letter) => {
    const context = Object.assign(document.createElement("canvas"), { width: 60, height: 60 }).getContext("2d");
    context.font = "40px sans-serif";
    context.fillText(letter, 5, 45);
    return context.getImageData(0, 0, 60, 60).data.join();
  };
  // No language has this one, so Chrome draws its empty box.
  const box = draw("\\u0378");
  return [..."aΩЖ漢あ한سשสकকகქԱአក🙂"].filter((letter) => draw(letter) === box).join("") || "none";
}));
process.exit();`;
    await fetch(`${link}/files/letters.ts`, { method: "PUT", body: script });
    const said = await fetch(`${link}/run?command=bun%20letters.ts`, { method: "POST" });
    expect(JSON.parse((await said.text()).split("\n")[0] ?? "")).toEqual({ out: "none\n" });
  },
  120_000,
);

test.skipIf(!image)(
  "a room goes on when the server crashes, and its programs end when it is closed",
  async () => {
    const name = "belljar-crashed";
    const { at, open } = await container(name, 28_792);
    const { link = "" } = await open();
    const run = async (command: string) =>
      (await fetch(`${link}/run?command=${encodeURIComponent(command)}`, { method: "POST" })).text();
    expect(await run("echo kept > note.txt")).toContain('"exit":0');
    await docker("exec", name, "pkill", "-KILL", "-f", "cli.ts .* serve");
    for (let i = 0; i < 100 && !(await docker("logs", name)).includes('"event":"crashed"'); i++)
      await Bun.sleep(100);
    await hasStarted(name, at);
    expect(await run("cat note.txt")).toContain("kept");
    const title = `bun -e 'import { page } from "belljar"; console.log(await page.title())'`;
    expect(await run(title)).toContain("Shop");

    const running = run("touch begun; sleep 300").catch(() => "cut off");
    while (!(await fetch(`${link}/files/begun`)).ok) await Bun.sleep(50);
    expect((await fetch(link, { method: "DELETE" })).status).toBe(204);
    await running;
    expect(await docker("exec", name, "ps", "-ef")).not.toContain("sleep 300");
  },
  120_000,
);

test.skipIf(!image)(
  "a full disk is named as the reason why no room opens",
  async () => {
    const { open } = await container("belljar-full", 28_791, ["--tmpfs", "/data:size=100m,mode=1777"]);
    expect((await open()).error).toMatch(/^The disk is full: \d+ MB are left/);
    expect(await docker("logs", "belljar-full")).toContain('"event":"not opened"');
  },
  60_000,
);

test.skipIf(!image)(
  "a room that fills the disk ends before it is full, and the others go on",
  async () => {
    const { at, open } = await container("belljar-filled", 28_793, ["--tmpfs", "/data:size=1g,mode=1777"]);
    const run = async (link: string, command: string) =>
      (await fetch(`${link}/run?command=${encodeURIComponent(command)}`, { method: "POST" })).text();
    const [quiet = "", greedy = ""] = [(await open()).link, (await open({ note: "greedy" })).link];
    await run(greedy, "for i in $(seq 100); do head -c 30M /dev/zero > $i.bin; sleep 0.1; done").catch(
      () => "",
    );
    // Its programs end first, and then the room saves its state.
    while ((await fetch(greedy)).ok) await Bun.sleep(100);
    const { rooms } = await (await fetch(`${at}/rooms/closed`, { headers })).json();
    expect(rooms).toMatchObject([
      { note: "greedy", why: expect.stringMatching(/^it took \d+ MB of the disk when \d+ MB were left$/) },
    ]);
    expect(await run(quiet, "echo fine")).toContain("fine");
    expect((await open()).error).toBeUndefined();
  },
  60_000,
);
