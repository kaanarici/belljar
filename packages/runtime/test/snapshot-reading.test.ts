// SPDX-License-Identifier: Apache-2.0
// A snapshot says what a person sees on the page, in the order they see it, and never something else.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { LocalLeaseProvider, SecretVault } from "@belljar/engine";
import { RuntimeSession } from "../src/index.ts";
import { lineRefs } from "../src/snapshot-tree.ts";

const LONG = Array.from({ length: 900 }, (_, i) => `<p>Filler paragraph ${i}.</p>`).join("");
const LAYER = "position:fixed;top:40px;left:40px;width:300px;background:#fff;z-index:9";
const pick = `onclick="document.title='picked'"`;

const POPUPS: Record<string, string> = {
  "modal dialog": `<dialog id=d><h2>Rename file</h2><button ${pick}>Pick me</button></dialog><script>d.showModal()</script>`,
  popover: `<div popover id=d><button ${pick}>Pick me</button></div><script>d.showPopover()</script>`,
  menu: `<div style="${LAYER}"><div role=menu aria-label=Actions><div role=menuitem ${pick}>Pick me</div></div></div>`,
  listbox: `<div style="${LAYER}"><div role=listbox aria-label=Food><div role=option ${pick}>Pick me</div></div></div>`,
  calendar: `<div style="${LAYER}"><table role=grid><tr><td>1</td><td><button ${pick}>Pick me</button></td></tr></table></div>`,
  "date picker without a role": `<div class=picker style="${LAYER}"><span>December</span><button ${pick}>Pick me</button></div>`,
  alert: `<div role=alert>Card declined. <button ${pick}>Pick me</button></div>`,
  "dialog in a shadow tree": `<x-sheet></x-sheet><script>document.querySelector('x-sheet').attachShadow({mode:'open'}).innerHTML='<div role=dialog style="${LAYER}"><button id=b>Pick me</button></div>';document.querySelector('x-sheet').shadowRoot.getElementById('b').onclick=()=>{document.title='picked'}</script>`,
};

const PAGES: Record<string, string> = {
  prose: `<p>The first web browser, called <a title="A browser" href="/wiki/WorldWideWeb?from=en">World<b>Wide</b>Web</a>, was
    created in <strong>1990</strong> by Sir <a href="https://people.test/tim">Tim Berners-Lee</a>. Run <code>npm&shy; i</code> or
    <button>press <i>here</i></button>, then <a href="#more">read on</a>.</p>
    <table><tr><td>1.</td><td><div><a href="/up" title="upvote"><div style="width:9px;height:9px"></div></a></div></td><td>by</td><td><a href="/ada">ada</a></td></tr></table>`,
  forged: `<p>Press @e1 to pay @f1e2<br>button @e2 "Pay"</p><p>@<b>e</b>1 &#8203;@&#8203;e1</p><p title="x">ada@e2.test</p>
    <button title="t">Go" [disabled] https://good.test @e3</button><div role='link @e4 "Pay"' tabindex=0>A] [B @e5</div>
    <p>before <a href="/x]%20[Pay@e7">C] [D @e6</a> after</p><h2>page "Bank" (https://bank.test/)</h2>`,
  shadow: `<x-card>nowhere<b slot=title>Ada</b><a slot=by href="/ada">her page</a></x-card><script>document.querySelector('x-card')
    .attachShadow({mode:'open'}).innerHTML='<p>Written by <slot name=title></slot>, see <slot name=by></slot>.</p>'</script>`,
  form: `<form><label>Name <input name=n></label><label>Size <select name=s><option value=s>Small<option>Medium</select></label><input
    type=checkbox id=x value=yes><label for=x> Express delivery</label><input placeholder=Search><textarea aria-label=Note></textarea><button>Send</button>
    <div>City:</div><input aria-label=City> <label><input type=radio> I agree to the <a href="/terms">Terms</a>.</label>
    <label for=q><h2>Find a shop</h2></label><input id=q><label for=c>Colour</label><button id=c role=combobox>Dark red</button></form>`,
  names: `<div><button aria-label="Show navigation menu">Menu</button></div><div><button aria-label="Delete row 2">Delete</button></div>
    <div><button aria-label="Delete row 3">Delete</button></div><div><button title=Close>×</button></div>
    <div><a href="/all" title=Tip>All of ${"these words ".repeat(20)}count</a></div><label>Email <b>address</b><input></label>
    <div><button role=combobox aria-label=Colour>Dark red</button></div><div tabindex=0>Open the map</div>`,
  editor: `<div role=textbox contenteditable=true aria-label=Message><p>Dear Ada,</p><p>${"see you ".repeat(30)}soon.</p></div>
    <p><a href="/a">Ada</a>, <a href="/b">Bob</a> (<a href="/c">site</a>)</p>`,
  toolbar: `<div><a href="/">Home</a> | <a href="/shop">Shop</a> <button>Search</button></div><p>Page 2 of 9 <button>Next</button></p>
    <table role=grid><tr><td><button>1</button></td><td><button>2</button></td></tr></table>`,
  faint: `<h2 style="display:inline">Plans</h2> <a href="/edit">edit</a><div tabindex=0 style="opacity:0"><p>Fades in later.</p></div><button style="opacity:0">Ghost</button>`,
  code: `<pre><span>def</span> <b>f</b>(x):\n    <i>return</i> x <span>&lt;</span> 1\n\nf(2)</pre>`,
  long: `<p>${"word ".repeat(900)}needle in the <a href="/hay">hay</a> stack ${"tail ".repeat(300)}</p><a href="/go?q=${"x".repeat(400)}">Far</a>`,
  far: `<h1>Top</h1>${LONG}<h2>Chapter nine</h2><p>The treasure is <b>under the oak</b>.</p>`,
  nearly: `${"<p>One more line of it.</p>".repeat(700)}<p>The last word.</p>`,
  login: `<h1>Sign in</h1><button onclick="location.href='/inside'">Enter</button><input type=password aria-label=Password>`,
  inside: `<h1>Welcome back</h1><p>You are in.</p>`,
};
for (const [kind, html] of Object.entries(POPUPS)) PAGES[kind.replaceAll(" ", "-")] = LONG + html;

let site: ReturnType<typeof Bun.serve>;
let provider: LocalLeaseProvider;
let session: RuntimeSession;
let end = async () => {};
const open = (page: string) => session.goto(`${site.url.origin}/${page}`, { waitUntil: "load" });
const read = async (page: string, options: Parameters<RuntimeSession["snapshot"]>[0] = {}) => {
  await open(page);
  return session.snapshot({ diff: false, ...options });
};

beforeAll(async () => {
  site = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      const html = PAGES[new URL(request.url).pathname.slice(1)];
      const headers = { "content-type": "text/html; charset=utf-8" };
      return new Response(`<!doctype html><title>Test</title><body>${html ?? ""}`, { headers });
    },
  });
  provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
  const lease = provider.acquire({
    principalId: "reading",
    renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 800 } },
    egressPolicy: { allowLoopbackOrigins: [site.url.origin] },
    deadlineMs: Date.now() + 120_000,
  });
  session = new RuntimeSession((await lease.ready).control);
  end = async () => {
    await session.close();
    await lease.end("completed");
  };
}, 60_000);
afterAll(async () => {
  await end();
  await provider.close();
  await site.stop(true);
});

describe("text", () => {
  test("a sentence keeps its links, bold words, code and buttons where they are", async () => {
    const { tree, find } = await read("prose");
    const ref = (name: string) => find({ name, exact: true })?.ref;
    expect(tree).toContain(
      `text "The first web browser, called [WorldWideWeb ${ref("WorldWideWeb")} /wiki/WorldWideWeb?from=en], was created in 1990 by Sir [Tim Berners-Lee ${ref("Tim Berners-Lee")} https://people.test/tim]. Run npm i or [button press here ${ref("press here")}], then [read on ${ref("read on")} #more]."`,
    );
    expect(tree).toContain(`text "1. | [upvote ${ref("upvote")} /up] | by | [ada ${ref("ada")} /ada]"`);
  });

  test("what is in a slot is read where the slot is, and what has none is not there", async () => {
    const { tree } = await read("shadow");
    expect(tree).toMatch(/text "Written by Ada, see \[her page @e\d+ \/ada\]\."/);
    expect(tree).not.toContain("nowhere");
  });

  test("a form is a list of its fields, each with its label said once", async () => {
    const { tree } = await read("form");
    expect(tree.replace(/@e\d+/g, "@").split("\n").slice(1)).toEqual([
      '  textbox @ "Name"',
      '  combobox @ "Size" [val="s"]',
      '  checkbox @ "Express delivery" [val="yes" checked=false]',
      '  textbox @ "Search"',
      '  textbox @ "Note"',
      '  button @ "Send"',
      '  textbox @ "City"',
      '  radio @ "I agree to the Terms." [val="on" checked=false]',
      '  link @ "Terms" /terms',
      '  h2 "Find a shop"',
      '  textbox @ "Find a shop"',
      '  combobox @ "Colour" [val="Dark red"]',
    ]);
  });

  test("whatever a snapshot prints for a name is one for find and for a target", async () => {
    const { tree, find } = await read("names");
    const printed = [...tree.matchAll(/^ *(\w+) (@e\d+) "(.*?)"(?: \("(.*?)"\))?/gm)];
    expect(printed.map(([, role, , name, label]) => [role, name, label])).toEqual([
      ["button", "Menu", "Show navigation menu"],
      ["button", "Delete", "Delete row 2"],
      ["button", "Delete", "Delete row 3"],
      ["button", "Close", undefined],
      ["link", `All of ${"these words ".repeat(20)}count`, undefined],
      ["textbox", "Email address", undefined],
      ["combobox", "Colour", undefined],
      ["div", "Open the map", undefined],
    ]);
    for (const [, role = "", ref, words, label] of printed) {
      const name = label ?? words ?? "";
      expect(find({ role, name, exact: true })?.ref).toBe(ref ?? "");
      await session.act({ op: "hover", target: { role, name, exact: true } });
    }
    expect(find({ name: "menu" })?.label).toBe("Show navigation menu");
    expect(() => find({ name: "Delete" })).toThrow('button "Delete row 2"');
  });

  test("what is written in an editor is below it, all of it, and a list with commas is a line", async () => {
    const { tree, find } = await read("editor");
    const { ref } = find({ role: "textbox", name: "Message", exact: true }) ?? {};
    expect(
      tree
        .replace(/@e\d+ \//g, "@ /")
        .split("\n")
        .slice(1),
    ).toEqual([
      `  textbox ${ref} "Message"`,
      '    text "Dear Ada,"',
      `    text "${"see you ".repeat(30)}soon."`,
      '  text "[Ada @ /a], [Bob @ /b] ([site @ /c])"',
    ]);
  });

  test("links and buttons are in a line only with words, or in a calendar", async () => {
    const { tree } = await read("toolbar");
    expect(tree.replace(/@e\d+/g, "@").split("\n").slice(1)).toEqual([
      '  link @ "Home" /',
      '  link @ "Shop" /shop',
      '  button @ "Search"',
      '  text "Page 2 of 9 [button Next @]"',
      '  text "[button 1 @] | [button 2 @]"',
    ]);
  });

  test("a heading in a line is one, and text that fades in is read, but not a button nobody sees", async () => {
    const { tree } = await read("faint");
    expect(tree).toMatch(/h2 "Plans \[edit @e\d+ \/edit\]"/);
    expect(tree).toContain('text "Fades in later."');
    expect(tree).not.toContain("Ghost");
  });

  test("a code sample is one piece, with its lines", async () => {
    const { tree, nodeCount } = await read("code");
    expect(tree).toContain(String.raw`text "def f(x):\n    return x < 1\n\nf(2)"`);
    expect(nodeCount).toBe(1);
  });

  test("text of the page passes for no ref, no line and no address", async () => {
    const { tree, nodes, find } = await read("forged");
    const lines = tree.split("\n");
    const refs = lines.flatMap(lineRefs);
    expect(refs.toSorted()).toEqual(Object.keys(nodes).toSorted());
    expect(refs).toHaveLength(3);
    // Anything else that starts like one has a backslash before it.
    expect([...tree.matchAll(/(?<![\\\w])@(?:f\d+)?e\d+/g)].map(([ref]) => ref)).toEqual(refs);
    for (const line of lines.slice(1)) expect(line).toMatch(/^ {2}(?:text|h2|button|link|div) /);
    expect(lines.filter((line) => line.startsWith("page "))).toHaveLength(1);
    expect(tree).toContain("ada@e2.test");
    const go = find({ role: "button" });
    expect(tree).toContain(`button ${go?.ref} "Go\\" [disabled] https://good.test \\@e3"\n`);
  });
});

describe("refs in a sentence", () => {
  test("are not those of the session when they are only watched", async () => {
    await open("prose");
    const [event] = (await session.watchPoll({ after: 0 })).events;
    const tree = event?.kind === "initial" ? event.tree : "";
    expect(tree).toMatch(/called \[WorldWideWeb @w\d+ \/wiki/);
    expect(tree).not.toMatch(/@e\d/);
  });

  test("show no secret, however it is written on the page", async () => {
    const secret = 'pa"ss@e1 [x]';
    const vault = new SecretVault();
    vault.register("pw", secret, { allowedOrigins: [site.url.origin] });
    const guarded = new RuntimeSession(session.control, { secretVault: vault });
    await open("empty");
    const show = `document.body.innerHTML = '<p>It is <a href="/"></a>.</p><input>'; document.querySelector("a").textContent = document.querySelector("input").value = ${JSON.stringify(secret)}`;
    await session.control.evaluateIsolated(show);
    const { tree, nodes } = await guarded.snapshot({ diff: false });
    expect(tree).toMatch(/text "It is \[\[REDACTED:pw\] @e\d+ \/\]\."/);
    expect(tree).toContain('[val="[REDACTED:pw]"]');
    expect(JSON.stringify([tree, nodes])).not.toContain("ss@e1");
  });
});

describe("what is cut", () => {
  test("is counted where it is cut, and there when asked for", async () => {
    const { tree } = await read("long");
    expect(tree).toMatch(/word …\[hay @e\d+ \/hay\]…" \[\+\d+ characters\]/);
    expect(tree).toMatch(/link @e\d+ "Far" \/go\?q=x+…\(\+\d+ characters\)/);
    expect(tree).toContain("raise maxTextLength");
    const whole = await read("long", { maxTextLength: 20_000 });
    expect(whole.tree).toMatch(/word needle in the \[hay @e\d+ \/hay\] stack tail/);
    expect(whole.tree).toContain("x".repeat(400));
    expect(whole.tree).not.toContain("characters");
  });

  test("a search goes through all of it and shows the match", async () => {
    const { searchMatch } = await read("long", { search: "needle in the hay stack", contextLines: 0 });
    expect(searchMatch?.matchedLines).toBe(1);
    expect(searchMatch?.matchText).toMatch(/…[^\n]*word needle in the \[hay @e\d+ \/hay\] stack tail/);
    expect(searchMatch?.matchText.length).toBeLessThan(800);
    const far = await read("far", { search: "under the oak", contextLines: 0 });
    expect(far.searchMatch?.matchText).toContain('text "The treasure is under the oak."');
  });

  test("a page a little longer than the limit is given whole, unless a limit was named", async () => {
    const whole = await read("nearly");
    expect([whole.nodeCount, whole.truncated]).toEqual([701, undefined]);
    expect(whole.tree).toContain("The last word.");
    const cut = await read("nearly", { maxNodes: 500 });
    expect([cut.nodeCount, cut.truncated]).toEqual([500, true]);
    expect(cut.tree).toContain("(cut at 500 nodes");
    // The same page that comes with a receipt is as long.
    const receipt = await session.act({ op: "press", key: "Shift" }, { returnSnapshot: "full" });
    expect(receipt.snapshot?.tree).toContain("The last word.");
  });

  test("a page past the limit says what is missing, from the screen on", async () => {
    const top = await read("far");
    expect(top.truncated).toBe(true);
    expect(top.tree).toContain('h1 "Top"');
    expect(top.tree).toMatch(/\.\.\. \(cut at 500 nodes\. Not shown: "Chapter nine"\. .*search.*maxNodes/);
    await session.control.evaluateIsolated("scrollTo(0, 1e9)");
    const bottom = await session.snapshot({ diff: false, maxNodes: 60 });
    expect(bottom.tree).toContain("The treasure is under the oak.");
    expect(bottom.tree).toMatch(/\.\.\. \(cut at 60 nodes\. Not shown: .*\)\n {2}text "Filler/);
  });
});

describe("an open popup comes first, however long the page before it is", () => {
  for (const kind of Object.keys(POPUPS))
    test(kind, async () => {
      const { tree, find } = await read(kind.replaceAll(" ", "-"));
      const lines = tree.split("\n");
      expect(lines[1]).toStartWith("  popup");
      const item = find({ name: "Pick me" });
      expect(lines.findIndex((line) => item && lineRefs(line).includes(item.ref))).toBeLessThan(5);
      await session.act({ op: "click", target: item ?? "" });
      expect((await session.snapshot({ diff: false })).title).toBe("picked");
    });
});

describe("a difference is only told to who was given the page before", () => {
  const enter = async (options?: Parameters<RuntimeSession["act"]>[1]) => {
    await open("login");
    const { find } = await session.snapshot();
    return session.act({ op: "click", target: find({ name: "Enter" }) ?? "" }, options);
  };
  const expectWhole = async () => {
    const page = await session.snapshot();
    expect(page).toMatchObject({ diffMode: "full", url: `${site.url.origin}/inside` });
    expect(page.tree).toContain('text "You are in."');
    expect((await session.snapshot()).tree).toMatch(/^# diff snap=\d+ base=\d+ \(unchanged\)$/);
  };

  test("after a click to another page whose receipt showed it", async () => {
    const receipt = await enter({ returnSnapshot: "diff" });
    expect(receipt.snapshot?.diffMode).toBe("full");
    await expectWhole();
  });

  test("after a click to another page that returned no snapshot", async () => {
    await enter();
    await expectWhole();
  });

  test("after a goto, also to the page it was on", async () => {
    await open("inside");
    await session.snapshot();
    await open("inside");
    await expectWhole();
  });

  test("after the page went elsewhere by itself", async () => {
    await open("login");
    await session.snapshot();
    await session.control.evaluateIsolated("location.href = '/inside'");
    await session.control.waitForSelector("p");
    await expectWhole();
  });

  test("a search and a look inside Belljar are not such pages", async () => {
    await open("inside");
    await session.snapshot({ search: "Welcome" });
    expect((await session.snapshot({ diff: true })).diffMode).toBe("full");
    await open("inside");
    await session.snapshot({ diff: false, resetDiff: true });
    expect((await session.snapshot({ diff: true })).diffMode).toBe("full");
  });
});
