// SPDX-License-Identifier: Apache-2.0
// Every client gives the same, honest answer about the same page.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { startClients } from "./clients.ts";

const MIB = 1024 * 1024;
const big = Buffer.alloc(70 * MIB, "0123456789abcdef-");
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const html = (title: string, body: string) =>
  new Response(`<!doctype html><title>${title}</title>${body}`, { headers: { "content-type": "text/html" } });
const paragraphs = (n: number) =>
  Array.from({ length: n }, (_, i) => `<p>Paragraph ${i}</p><a href="/item/${i}">link ${i}</a>`).join("");

let received: { name: string; sha256: string }[] = [];
let keys: string[] = [];
let deleted = 0;
let rung = false;
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 120,
  maxRequestBodySize: 200 * MIB,
  async fetch(req) {
    const { pathname, searchParams } = new URL(req.url);
    if (pathname === "/ring") {
      rung = true;
      return new Response("ok");
    }
    if (req.method === "POST") {
      const file = (await req.formData()).get("file") as File;
      received.push({ name: file.name, sha256: sha(new Uint8Array(await file.arrayBuffer())) });
      return html("Received", "<h1>Received</h1>");
    }
    switch (pathname) {
      case "/long":
        return html("Long", paragraphs(3_000));
      case "/huge":
        return html("Huge", paragraphs(6_000));
      case "/exact":
        return html("Exact", "<p>row</p>".repeat(500));
      case "/links":
        // Long addresses make a whole-page answer larger than a reply may be.
        return html(
          "Links",
          Array.from(
            { length: 9_000 },
            (_, i) => `<a href="/${"x".repeat(900)}/${i}">link number ${i} on a very long page</a> `,
          ).join(""),
        );
      case "/s36":
        await Bun.sleep(36_000);
        return html("Slower", "<h1>Arrived late</h1>");
      case "/noisy":
        return html(
          "Noisy",
          `<script>(async () => { for (;;) { await fetch("/rung"); alert("elsewhere"); } })()</script>`,
        );
      case "/rung":
        while (!rung) await Bun.sleep(5);
        rung = false;
        return new Response("ok");
      case "/busy":
        return html(
          "Busy",
          // Has the other tab raise a dialog while this one works.
          `<button onclick="navigator.sendBeacon('/ring'); const t = Date.now(); while (Date.now() - t < 700);">Work</button>`,
        );
      case "/s20":
        await Bun.sleep(20_000);
        return html("Slow", "<h1>Arrived</h1>");
      case "/never":
        await Bun.sleep(60_000);
        return html("Never", "<h1>Too late</h1>");
      case "/alert":
        return html(
          "Alert",
          `<button onclick="alert('Saved')">Save</button><a href="#" onclick="event.stopPropagation(); alert('Kept'); return false">Keep</a>`,
        );
      case "/ask":
        return html(
          "Ask",
          `<button id="confirm" onclick="if (confirm('Delete account?')) fetch('/del')">Delete</button>
           <button id="prompt" onclick="if (prompt('Name?')) fetch('/del')">Name</button>
           <button id="told" onclick="if (confirm('Delete?')) fetch('/del'); else alert('Cancelled')">Told</button>`,
        );
      case "/del":
        deleted++;
        return new Response("ok");
      case "/ticking":
        // The button does nothing; the page raises its own dialogs the whole time.
        return html(
          "Ticking",
          `<button>Idle</button><script>
            document.querySelector("button").addEventListener("click", (e) => {
              if (location.search) e.stopPropagation();
            });
            setInterval(() => alert("Still there?"), 30);
          </script>`,
        );
      case "/keys":
        return html(
          "Keys",
          `<input autofocus onkeydown="fetch('/key?name=' + encodeURIComponent(event.key))">`,
        );
      case "/key":
        keys.push(searchParams.get("name") ?? "");
        return new Response("ok");
      case "/files":
        return html(
          "Files",
          `<a id="big" href="/big.bin">Big</a><a id="report" href="/report.csv">Report</a>
           <form method="post" enctype="multipart/form-data"><input type="file" name="file"><button>Send</button></form>`,
        );
      case "/big.bin":
      case "/report.csv":
        return new Response(pathname === "/big.bin" ? big : "a,b\n1,2\n", {
          headers: {
            "content-type": "application/octet-stream",
            "content-disposition": `attachment; filename="${pathname.slice(1)}"`,
          },
        });
      default:
        return html("Home", "<h1>Home</h1>");
    }
  },
});
const origin = site.url.origin;
let clients: ReturnType<typeof startClients>;
beforeAll(() => {
  clients = startClients();
});
afterAll(async () => {
  await clients?.close();
  site.stop(true);
});
const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(25);
};

test("extract() hands over what it read, and only a lone selector that finds nothing is an error", async () => {
  const wanted = { first: "link 0", items: 3000, none: [], href: "/item/0", missing: null };
  for (const where of ["local", "server"] as const) {
    await using session = await clients.sdk(where).open({ allow: [origin] });
    await session.goto(`${origin}/long`);
    const items: string[] = await session.extract("a", { all: true });
    const { href, missing } = await session.extract({
      href: { selector: "a", attr: "href" },
      missing: { selector: "#nothing" },
    });
    const none = await session.extract("#nothing", { all: true });
    const first: string = await session.extract("a");
    expect({ first, items: items.length, none, href, missing }).toEqual(wanted);
    await expect(session.extract("#nothing")).rejects.toMatchObject({ reason: "target_not_found" });
  }
  const python = await clients.python(`
import json
with browser.open(allow=["${origin}"]) as session:
    session.goto("${origin}/long")
    fields = session.extract({"href": {"selector": "a", "attr": "href"}, "missing": {"selector": "#nothing"}})
    lists = {"items": len(session.extract("a", all=True)), "none": session.extract("#nothing", all=True)}
    print(json.dumps({"first": session.extract("a"), **lists, **fields}))
    try:
        session.extract("#nothing")
    except belljar.ActionRefusalError as error:
        print(error.reason)`);
  expect(python.err).toBe("");
  const [answer = "", reason] = python.out.trim().split("\n");
  expect([JSON.parse(answer), reason]).toEqual([wanted, "target_not_found"]);
  const go = await clients.go(`
	session, err := browser.Open(ctx, belljar.OpenOptions{Allow: []string{"${origin}"}})
	check(err)
	defer session.Close(ctx, "")
	_, err = session.Goto(ctx, "${origin}/long", nil)
	check(err)
	first, err := session.Extract(ctx, "a")
	check(err)
	items, err := session.ExtractAll(ctx, "a")
	check(err)
	none, err := session.ExtractAll(ctx, "#nothing")
	check(err)
	_, err = session.Extract(ctx, "#nothing")
	fmt.Println(first, len(items), len(none), err != nil)`);
  expect(go).toMatchObject({ code: 0, out: "link 0 3000 0 true\n" });
}, 90_000);

describe("a page longer than one snapshot", () => {
  test("the CLI finds text past the first 500 nodes and says when a view was cut", async () => {
    const browse = clients.cli("long");
    expect(await browse("open", `${origin}/long`)).toMatchObject({ code: 0 });
    expect((await browse("snapshot", "--query", "link 2999")).out).toContain('"link 2999"');
    expect((await browse("snapshot", "--search", "link 2999")).out).toContain('"link 2999"');
    for (const view of [["snapshot"], ["snapshot", "--interactive"]]) {
      const { out } = await browse(...view);
      expect(out).not.toContain("link 2999");
      expect(out.trimEnd().split("\n").at(-1)).toMatch(/^ {2}\.\.\. \(cut at 500 nodes\. Not shown: /);
      expect(JSON.parse((await browse(...view, "--json")).out).snapshot.truncated).toBe(true);
    }
    // A page that fits exactly is not reported as cut.
    await browse("goto", `${origin}/exact`);
    const whole = JSON.parse((await browse("snapshot", "--json")).out).snapshot;
    expect(whole.nodeCount).toBe(500);
    expect(whole.tree).not.toContain("(cut");
    expect(whole.truncated).toBeUndefined();
    // Past the hard limit a search that finds nothing says it did not read everything.
    await browse("goto", `${origin}/huge`);
    for (const flag of ["--query", "--search"])
      expect((await browse("snapshot", flag, "link 5999")).out).toContain("cut at 10000 nodes");
    await browse("close");
  }, 60_000);

  test("MCP, TypeScript, Python and Go find it too", async () => {
    const call = clients.mcp();
    const opened = await call("browser_open", { url: `${origin}/long`, allow: [origin], snapshot: true });
    expect(opened.data).toMatchObject({ ok: true, truncated: true });
    const { sessionId } = opened.data;
    const found = await call("browser_snapshot", { sessionId, search: "link 2999" });
    expect(found.data).toMatchObject({ matchedLines: 1, truncated: false });
    expect(found.page).toContain('"link 2999"');
    // The cut notice is not page text, so a search never matches it.
    expect(
      (await call("browser_snapshot", { sessionId, search: "cut at", maxNodes: 50 })).data,
    ).toMatchObject({
      matchedLines: 0,
      truncated: true,
    });

    const session = await clients.sdk("local").open({ allow: [origin] });
    await session.goto(`${origin}/long`);
    expect((await session.searchSnapshot(/link 2999/)).matchedLines).toBe(1);
    expect((await session.snapshot({ query: "link 2999" })).tree).toContain("link 2999");
    expect((await session.snapshot()).truncated).toBe(true);

    const python = await clients.python(`
with browser.open(allow=["${origin}"]) as session:
    session.goto("${origin}/long")
    print(session.snapshot(search="link 2999")["searchMatch"]["matchedLines"], session.snapshot()["truncated"])`);
    expect(python).toMatchObject({ code: 0, out: "1 True\n" });
    const go = await clients.go(
      `
	session, err := browser.Open(ctx, belljar.OpenOptions{Allow: []string{"${origin}"}})
	check(err)
	defer session.Close(ctx, "")
	_, err = session.Goto(ctx, "${origin}/long", nil)
	check(err)
	snap, err := session.Snapshot(ctx, belljar.SnapshotCatalogInput{Query: belljar.Ptr("link 2999")})
	check(err)
	fmt.Println(strings.Contains(snap["tree"].(string), "link 2999"))`,
      {},
      ["strings"],
    );
    expect(go).toMatchObject({ code: 0, out: "true\n" });
  }, 90_000);
});

describe("a search with many matches", () => {
  test("keeps the caller's budget and says what it left out", async () => {
    const ran = await clients.python(`
with browser.open(allow=["${origin}"]) as session:
    session.goto("${origin}/long")
    small = session.snapshot(search="link", budget_tokens=500)
    print(len(small["tree"]) <= 2000, small["truncated"], small["searchMatch"]["matchedLines"], small["tree"].splitlines()[-1])
    rare = session.snapshot(search="link 2999", budget_tokens=500)
    print("link 2999" in rare["tree"], rare.get("truncated"))
    session.goto("${origin}/links")
    for wanted in ({"search": "link"}, {"query": "link"}):
        common = session.snapshot(**wanted)
        print(len(common["tree"]) <= 100_000, common["truncated"])`);
    expect(ran.err).toBe("");
    const lines = ran.out.trim().split("\n");
    expect(lines[0]).toMatch(
      /^True True 3000 \.\.\. \(answer cut at 500 tokens: \d+ of 3000 matches; raise budgetTokens/,
    );
    expect(lines.slice(1)).toEqual(["True None", "True True", "True True"]);
  }, 60_000);

  test("fits a reply over MCP and the remote SDK", async () => {
    const call = clients.mcp();
    const { sessionId } = (await call("browser_open", { url: `${origin}/links`, allow: [origin] })).data;
    const found = await call("browser_snapshot", { sessionId, search: "link number" });
    expect(found.data).toMatchObject({ matchedLines: 9_000, truncated: true });
    expect(found.page.length).toBeLessThanOrEqual(100_000);
    expect(found.page).toContain("of 9000 matches; search for something rarer");
    const session = await clients.sdk("server").open({ allow: [origin] });
    await session.goto(`${origin}/links`);
    for (const pattern of ["link", /link number/]) {
      const match = await session.searchSnapshot(pattern);
      expect(match.matchedLines).toBeGreaterThan(0);
      expect(match.truncated).toBe(true);
      expect(match.matchText.length).toBeLessThanOrEqual(100_000);
    }
  }, 60_000);
});

describe("a slow page", () => {
  test("a longer limit is kept: 40 seconds is enough for a 36 second page", async () => {
    const ran = await clients.python(`
with browser.open(allow=["${origin}"]) as session:
    session.goto("${origin}/")
    nav = session.goto("${origin}/s36", options={"timeoutMs": 40_000})
    print(nav["receipt"]["outcome"], nav["status"], "Arrived late" in session.snapshot()["tree"])`);
    expect(ran).toMatchObject({ code: 0, out: "ok 200 True\n" });
  }, 60_000);

  test("20 seconds is enough on every client", async () => {
    const browse = clients.cli("slow");
    const url = `${origin}/s20`;
    const [cli, sdk, python, go] = await Promise.all([
      browse("open", url),
      (async () => {
        const session = await clients.sdk().open({ allow: [origin] });
        return (await session.goto(url)).receipt.outcome;
      })(),
      clients.python(`
with browser.open(allow=["${origin}"]) as session:
    print(session.goto("${url}")["receipt"]["outcome"])`),
      clients.go(`
	session, err := browser.Open(ctx, belljar.OpenOptions{Allow: []string{"${origin}"}})
	check(err)
	defer session.Close(ctx, "")
	nav, err := session.Goto(ctx, "${url}", nil)
	check(err)
	fmt.Println(nav["receipt"].(map[string]any)["outcome"])`),
    ]);
    expect(cli).toMatchObject({ code: 0 });
    expect(sdk).toBe("ok");
    expect(python).toMatchObject({ code: 0, out: "ok\n" });
    expect(go).toMatchObject({ code: 0, out: "ok\n" });
    await browse("close");
  }, 60_000);

  test("a page that never answers is a timeout in plain words, not a success or a crash", async () => {
    const call = clients.mcp();
    const url = `${origin}/never`;
    const [mcp, cli] = await Promise.all([
      call("browser_open", { url, allow: [origin] }),
      clients.cli("never")("open", url),
    ]);
    expect(mcp.data).toMatchObject({ ok: false, outcome: "action_failed" });
    expect(mcp.data.detail).toBe("navigation timed out after 30 s: the server did not answer");
    expect(cli.code).not.toBe(0);
    expect(cli.err).toContain("navigation timed out after 30 s");
    expect(cli.err).not.toContain("broken");
    // The session is still usable.
    const next = await call("browser_act", { sessionId: mcp.data.sessionId, gotoUrl: `${origin}/` });
    expect(next.data).toMatchObject({ ok: true });
  }, 60_000);
});

test("a blocked site stops Python and Go", async () => {
  const blocked = "https://blocked.example/";
  const python = await clients.python(`
with browser.open(allow=["${origin}"]) as session:
    try:
        session.goto("${blocked}")
        print("carried on")
    except belljar.EgressRefusedError as error:
        print(error.reason, error.url)
    print(session.goto("${blocked}", options={"throwOnRefusal": False})["receipt"]["outcome"])`);
  expect(python).toMatchObject({ code: 0, out: `origin_not_allowed ${blocked}\negress_refused\n` });
  const go = await clients.go(
    `
	session, err := browser.Open(ctx, belljar.OpenOptions{Allow: []string{"${origin}"}})
	check(err)
	defer session.Close(ctx, "")
	nav, err := session.Goto(ctx, "${blocked}", nil)
	var refused *belljar.EgressRefusedError
	fmt.Println(errors.As(err, &refused), refused.Reason, nav["receipt"].(map[string]any)["outcome"])`,
    {},
    ["errors"],
  );
  expect(go).toMatchObject({ code: 0, out: "true origin_not_allowed egress_refused\n" });
}, 60_000);

describe("dialogs", () => {
  test("a click that only raises an alert worked", async () => {
    const browse = clients.cli("alert");
    await browse("open", `${origin}/alert`);
    const clicked = await browse("click", "button");
    expect(clicked).toMatchObject({ code: 0 });
    expect(clicked.out).toContain('Dialog alert "Saved" dismissed');
    await browse("close");
    const call = clients.mcp();
    const { sessionId } = (await call("browser_open", { url: `${origin}/alert`, allow: [origin] })).data;
    const acted = await call("browser_act", { sessionId, steps: [{ op: "click", target: "button" }] });
    expect(acted.data).toMatchObject({ ok: true });
    // Even when the page keeps the click to itself.
    const kept = await call("browser_act", { sessionId, steps: [{ op: "click", target: "a" }] });
    expect(kept.data).toMatchObject({ ok: true });
    // The keyboard raises the same alert.
    const pressed = await call("browser_act", {
      sessionId,
      steps: [{ op: "press", key: "Enter", target: "button" }],
    });
    expect(pressed.data).toMatchObject({ ok: true });
  }, 60_000);

  test("a question answered no is not a success, and saying yes works as the guide says", async () => {
    deleted = 0;
    const browse = clients.cli("ask");
    const call = clients.mcp();
    await browse("open", `${origin}/ask`);
    const { sessionId } = (await call("browser_open", { url: `${origin}/ask`, allow: [origin] })).data;
    for (const target of ["#confirm", "#prompt", "#told"]) {
      const clicked = await browse("click", target);
      // The click did what it was told, so a script goes on. What it asked about is in the text.
      expect(clicked.code).toBe(0);
      expect(clicked.out).toContain("effect=unverifiable");
      expect(clicked.out).toContain("dismissed");
      const acted = await call("browser_act", { sessionId, steps: [{ op: "click", target }] });
      expect(acted.data.ok).toBe(false);
      expect(acted.text).not.toContain('"confirmed"');
    }
    expect(deleted).toBe(0);

    await browse("dialog", "accept");
    expect(await browse("click", "#confirm")).toMatchObject({ code: 0 });
    await call("browser_dialog", { sessionId, action: "accept" });
    const accepted = await call("browser_act", { sessionId, steps: [{ op: "click", target: "#confirm" }] });
    expect(accepted.data.ok).toBe(true);
    await until(() => deleted === 2);
    expect(deleted).toBe(2);
    await browse("close");
  }, 60_000);

  test("a dialog the page was raising anyway confirms nothing", async () => {
    for (const path of ["/ticking", "/ticking?stop"]) {
      const session = await clients.sdk("local").open({ allow: [origin] });
      await session.goto(`${origin}${path}`);
      for (let i = 0; i < 5; i++) {
        const receipt = await session.act({ op: "click", target: "button" });
        expect(receipt.dialogs?.length).toBeGreaterThan(0);
        expect(receipt.effect).not.toBe("confirmed");
      }
    }
  }, 60_000);
});

test("a dialog in another tab confirms nothing", async () => {
  const session = await clients.sdk("local").open({ allow: [origin] });
  await session.goto(`${origin}/busy`);
  const [first] = await session.tabs();
  await session.newTab(`${origin}/noisy`);
  await session.switchTab(first?.targetId ?? "");
  for (let i = 0; i < 6; i++) {
    const receipt = await session.act({ op: "click", target: "button" });
    expect(receipt.dialogs?.length).toBeGreaterThan(0);
    expect(receipt.effect).not.toBe("confirmed");
  }
}, 60_000);

test("keys real keyboards have are pressed", async () => {
  keys = [];
  const session = await clients.sdk("local").open({ allow: [origin] });
  await session.goto(`${origin}/keys`);
  for (const key of ["ContextMenu", "F13", "NumpadEnter", "Numpad5", "Esc", "Return", "Del"])
    expect((await session.act({ op: "press", key, target: "input" })).evidence.reason).not.toBe(
      "unknown_key",
    );
  await until(() => keys.length === 7);
  expect(keys.toSorted()).toEqual(["5", "ContextMenu", "Delete", "Enter", "Enter", "Escape", "F13"]);
}, 60_000);

test("a key that does not exist is refused before anything is pressed", async () => {
  keys = [];
  const browse = clients.cli("keys");
  await browse("open", `${origin}/keys`);
  const refused = await browse("press", "Banana", "input");
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain('Unknown key "Banana"');
  expect((await browse("press", "Ctrl+A", "input")).err).toContain("written Control+a");
  expect(await browse("press", "ArrowDown", "input")).toMatchObject({ code: 0 });
  await browse("close");
  const python = await clients.python(`
with browser.open(allow=["${origin}"]) as session:
    session.goto("${origin}/keys")
    print(session.act({"op": "press", "key": "Banana", "target": "input"}, options={"throwOnRefusal": False})["ok"])`);
  expect(python).toMatchObject({ code: 0, out: "False\n" });
  await until(() => keys.length > 0);
  expect(keys).toEqual(["ArrowDown"]);
}, 60_000);

describe("files", () => {
  test("Python and Go send 15 MiB, take 70 MiB and explain the limit", async () => {
    received = [];
    const resume = Buffer.alloc(15 * MIB, "resume-");
    const env = { UPLOAD: join(clients.dir, "resume.bin"), TOO_BIG: join(clients.dir, "too-big.bin") };
    writeFileSync(env.UPLOAD, resume);
    writeFileSync(env.TOO_BIG, Buffer.alloc(100 * MIB + 1));
    const python = await clients.python(
      `
import hashlib
with browser.open(allow=["${origin}"]) as session:
    session.goto("${origin}/files")
    with open(os.environ["TOO_BIG"], "rb") as f:
        try:
            session.upload_file("big.bin", f)
        except belljar.BelljarHttpError as error:
            print(error.code, error)
    session.act({"op": "click", "target": "#big"})
    big = session.download_file(session.wait_for_download(30).filename)
    print(big.sha256 if hashlib.sha256(big.data).hexdigest() == big.sha256 else "not what it says")
    session.download_file("big.bin", "python.bin")
    with open(os.environ["UPLOAD"], "rb") as f:
        path = session.upload_file("python.bin", f).path
    session.act({"op": "upload", "target": "input", "files": [path]})
    print(session.act({"op": "click", "target": "button"})["ok"])`,
      env,
    );
    expect(python.err).toBe("");
    const lines = python.out.trim().split("\n");
    expect(lines[0]).toContain("payload_too_large");
    expect(lines[0]).toContain("104857601 bytes (limit 104857600)");
    expect(lines.slice(1)).toEqual([sha(big), "True"]);
    expect(sha(readFileSync(join(clients.dir, "python.bin")))).toBe(sha(big));

    const go = await clients.go(
      `
	session, err := browser.Open(ctx, belljar.OpenOptions{Allow: []string{"${origin}"}})
	check(err)
	defer session.Close(ctx, "")
	_, err = session.Goto(ctx, "${origin}/files", nil)
	check(err)
	tooBig, err := os.Open(os.Getenv("TOO_BIG"))
	check(err)
	_, err = session.Upload(ctx, "big.bin", tooBig)
	fmt.Println(err)
	_, err = session.Act(ctx, map[string]any{"op": "click", "target": "#big"}, nil)
	check(err)
	file, err := session.WaitForDownload(ctx, 30*time.Second)
	check(err)
	raw, err := session.DownloadFile(ctx, file.Filename, "")
	check(err)
	fmt.Printf("%x\\n", sha256.Sum256(raw.Data))
	check(os.Rename(os.Getenv("UPLOAD"), "go.bin"))
	receipt, err := session.UploadFile(ctx, "go.bin")
	check(err)
	_, err = session.Act(ctx, map[string]any{"op": "upload", "target": "input", "files": []string{receipt.Path}}, nil)
	check(err)
	sent, err := session.Act(ctx, map[string]any{"op": "click", "target": "button"}, nil)
	check(err)
	fmt.Println(sent["ok"])`,
      env,
      ["crypto/sha256", "time"],
    );
    const [limit, ...rest] = go.out.trim().split("\n");
    expect(limit).toContain("payload_too_large");
    expect(limit).toContain("limit 104857600");
    expect(rest).toEqual([sha(big), "true"]);
    await until(() => received.length === 2);
    expect(received).toEqual([
      { name: "python.bin", sha256: sha(resume) },
      { name: "go.bin", sha256: sha(resume) },
    ]);
  }, 120_000);

  test("Python and Go hear why a server refuses an upload it stopped reading", async () => {
    const reason = "lease_upload_quota_exceeded";
    const python = await clients.python(`
with browser.open(allow=[]) as session:
    for name in ("a", "b", "c"):
        try:
            session.upload_file(name, bytes(90 * 1024 * 1024))
        except belljar.BelljarHttpError as error:
            print(name, error.reason)`);
    expect(python).toMatchObject({ code: 0, out: `c ${reason}\n` });
    const go = await clients.go(
      `
	session, err := browser.Open(ctx, belljar.OpenOptions{})
	check(err)
	defer session.Close(ctx, "")
	for _, name := range []string{"a", "b", "c"} {
		if _, err := session.Upload(ctx, name, bytes.NewReader(make([]byte, 90*1024*1024))); err != nil {
			fmt.Println(name, err)
		}
	}`,
      {},
      ["bytes"],
    );
    expect(go).toMatchObject({ code: 0, out: `c payload_too_large: ${reason} (HTTP 413)\n` });
  }, 60_000);

  test("Python reports a connection lost mid-upload as a Belljar error", async () => {
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => setTimeout(() => socket.resetAndDestroy(), 50));
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const ran = await clients.python(`
from belljar.transport import HttpClient
import io
size = 60 * 1024 * 1024
try:
    HttpClient("http://127.0.0.1:${port}").upload("/x", io.BytesIO(bytes(size)), size, bearer="t")
except belljar.BelljarHttpError as error:
    print(error.code, error.retryable)`);
    server.close();
    expect(ran).toMatchObject({ code: 0, out: "network_error True\n" });
  }, 30_000);

  test("a download is saved under the name the page gave it, never over a file", async () => {
    const browse = clients.cli("files");
    await browse("open", `${origin}/files`);
    await browse("click", "#report");
    let listed: { filename: string }[] = [];
    for (let i = 0; i < 100 && listed.length === 0; i++)
      listed = JSON.parse((await browse("downloads", "--json")).out).downloads;
    const id = listed[0]?.filename ?? "";
    const saved = (await browse("download", id)).out.trim();
    expect(basename(saved)).toBe("report.csv");
    expect(readFileSync(saved, "utf8")).toBe("a,b\n1,2\n");

    // Into a folder: the page's name, and a file already there is kept.
    const folder = join(clients.dir, "mine");
    mkdirSync(folder);
    expect((await browse("download", id, "--out", folder)).out.trim()).toBe(join(folder, "report.csv"));
    writeFileSync(join(folder, "report.csv"), "mine");
    const again = await browse("download", id, "--out", join(folder, "report.csv"));
    expect(again.code).not.toBe(0);
    expect(again.err).toContain("already exists");
    expect(readFileSync(join(folder, "report.csv"), "utf8")).toBe("mine");
    expect(readdirSync(folder)).toEqual(["report.csv"]);
    await browse("close");

    const call = clients.mcp();
    const { sessionId } = (await call("browser_open", { url: `${origin}/files`, allow: [origin] })).data;
    await call("browser_act", { sessionId, steps: [{ op: "click", target: "#report" }] });
    let files: { filename: string }[] = [];
    for (let i = 0; i < 100 && files.length === 0; i++) {
      files = (await call("browser_download", { sessionId })).data.downloads;
      await Bun.sleep(20);
    }
    const { path } = (await call("browser_download", { sessionId, filename: files[0]?.filename })).data;
    expect(basename(path)).toBe("report.csv");
    expect(existsSync(dirname(path))).toBe(true);
  }, 60_000);
});
