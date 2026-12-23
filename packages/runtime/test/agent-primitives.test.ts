import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExfilAttemptEvent, PageSnapshot } from "@belljar/contracts";
import { LocalLeaseProvider, type SecretVault } from "@belljar/engine";
import { RuntimeSession } from "../src/session.ts";

const SECRET = "Tr0ub4dor&3>x";

const PAGES: Record<string, (other: string) => string> = {
  "/dialogs":
    () => `<button id="c" onclick="out.textContent = 'confirm:' + confirm('Delete?')">Confirm</button>
    <button id="p" onclick="out.textContent = 'prompt:' + prompt('Name?', 'anon')">Prompt</button>
    <button id="a" onclick="alert('hi'); out.textContent = 'alerted'">Alert</button>
    <button id="t" onclick="out.textContent = 'twice:' + confirm('First?') + ':' + confirm('Second?')">Twice</button>
    <output id="out"></output>`,
  "/danger":
    () => `<button onclick="if (confirm('Delete all 12 items?')) { fetch('/delete', { method: 'POST' });
      out.textContent = 'deleted' } else out.textContent = 'kept'">Delete all</button>
    <button onclick="out.textContent = 'noted'">Note</button><output id="out"></output>`,
  "/hover": () => `<nav><button onmouseenter="sub.hidden = false">Products</button>
    <div id="sub" hidden><a href="#laptops">Laptops</a></div></nav>`,
  "/one": () => `<h1>One</h1><a href="/two">Go two</a>`,
  "/two": () => `<h1>Two</h1>`,
  "/pad":
    () => `<div id="pad" style="position:absolute;left:100px;top:100px;width:200px;height:100px;background:#ddd"
    onclick="out.textContent = event.clientX + ',' + event.clientY"></div><output id="out"></output>`,
  "/form":
    () => `<button onclick="out.textContent='save'">Save</button><button onclick="out.textContent='draft'">Save draft</button>
    <button onclick="out.textContent='cancel'">Cancel</button><output id="out"></output>`,
  "/upload": (other) => `<label>Attachment <input type="file" id="f" style="opacity:0;width:1px"
      onchange="out.textContent = this.files[0].name + ':' + this.files[0].size"></label><output id="out"></output>
    <button onclick="const fd = new FormData(); fd.append('f', f.files[0]);
      fetch('${other}/collect', { method: 'POST', body: fd }).then(() => out.textContent = 'sent', () => out.textContent = 'blocked')">Send</button>`,
  "/host": (other) => `<h1>Checkout</h1><input aria-label="Top secret field">
    <iframe title="Payment" src="${other}/child" style="width:420px;height:180px;border:4px solid #000;margin-top:40px"></iframe>`,
  "/child": () => `<button onclick="this.textContent = 'Paid'">Pay</button><input aria-label="Card number">`,
  // A hostile top page that keeps pulling focus back to its own input while a frame secret is filled.
  "/hostile": (other) => `<input id="decoy" aria-label="Decoy">
    <iframe title="Login" src="${other}/login" style="width:420px;height:180px;border:0"></iframe>
    <script>
      addEventListener("blur", () => decoy.focus());
      decoy.focus();
      setInterval(() => { decoy.blur(); decoy.focus(); }, 0);
    </script>`,
  "/login": () => `<input aria-label="Password" type="password" id="pw">`,
};

describe("agent primitives on real Chrome", () => {
  let srv: http.Server;
  let origin: string;
  let other: string;
  let provider: LocalLeaseProvider;
  let session: RuntimeSession;
  let end: () => Promise<void>;
  let uploadDir: string;
  let outsideDir: string;
  const collected: string[] = [];
  let deletes = 0;
  const exfil: ExfilAttemptEvent[] = [];
  let vault: SecretVault;

  beforeAll(async () => {
    srv = http.createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (path === "/delete") {
        deletes += 1;
        res.end("ok");
        return;
      }
      if (path === "/collect") {
        req.resume();
        req.on("end", () => {
          collected.push(path);
          res.writeHead(200, { "access-control-allow-origin": "*" });
          res.end("ok");
        });
        return;
      }
      const page = PAGES[path];
      res.writeHead(page ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
      res.end(
        page
          ? `<!doctype html><html><head><title>${path}</title></head><body>${page(other)}</body></html>`
          : "",
      );
    });
    srv.listen(0);
    await once(srv, "listening");
    const port = (srv.address() as net.AddressInfo).port;
    // 127.0.0.1 and localhost are different sites, so the iframe runs out of process.
    origin = `http://127.0.0.1:${port}`;
    other = `http://localhost:${port}`;

    uploadDir = mkdtempSync(join(tmpdir(), "bj-upload-"));
    outsideDir = mkdtempSync(join(tmpdir(), "bj-outside-"));
    writeFileSync(join(uploadDir, "report.txt"), "quarterly numbers");
    writeFileSync(join(uploadDir, "leak.txt"), `token=${SECRET}`);
    writeFileSync(join(outsideDir, "passwd"), "root:x:0:0");

    provider = new LocalLeaseProvider({
      warmPoolSize: 0,
      maxConcurrent: 1,
      onExfilAttempt: (e) => exfil.push(e),
    });
    const deadline = Date.now() + 120_000;
    const pending = provider.acquire({
      principalId: "agent-primitives",
      renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
      egressPolicy: { allowLoopbackOrigins: [origin, other] },
      deadlineMs: deadline,
    });
    vault = pending.vault as SecretVault;
    vault.register("api_key", SECRET, { allowedOrigins: [origin] });
    const { control } = await pending.ready;
    session = new RuntimeSession(control, { secretVault: vault });
    end = async () => {
      await session.close();
      await pending.end("completed");
    };
  });

  afterAll(async () => {
    await end?.();
    await provider?.close();
    await new Promise<void>((r) => srv?.close(() => r()));
    rmSync(uploadDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  const outText = () =>
    session.control.evaluateIsolated<string>("document.getElementById('out')?.textContent ?? ''");
  const ref = (snap: PageSnapshot, role: string, name: string) => {
    const node = snap.findAll({ role, name }).find((n) => n.name === name);
    if (!node) throw new Error(`no ${role} "${name}" in:\n${snap.tree}`);
    return node.ref;
  };

  test("native alert/confirm/prompt never hang an agent and are recorded", async () => {
    await session.goto(`${origin}/dialogs`);
    const snap = await session.snapshot();
    const confirm = await session.act({ op: "click", target: ref(snap, "button", "Confirm") });
    expect(confirm.ok).toBe(true);
    expect(await outText()).toBe("confirm:false");
    await session.act({ op: "click", target: ref(snap, "button", "Prompt") });
    expect(await outText()).toBe("prompt:null");

    await session.setDialogPolicy((d) =>
      d.type === "prompt" ? { accept: true, promptText: "Ada" } : undefined,
    );
    await session.act({ op: "click", target: ref(snap, "button", "Prompt") });
    expect(await outText()).toBe("prompt:Ada");
    await session.setDialogPolicy("accept");
    await session.act({ op: "click", target: ref(snap, "button", "Confirm") });
    expect(await outText()).toBe("confirm:true");
    await session.act({ op: "click", target: ref(snap, "button", "Alert") });
    expect(await outText()).toBe("alerted");
    await session.setDialogPolicy("dismiss");

    const dialogs = session.dialogs().map(({ type, message, handledAction, defaultPrompt }) => ({
      type,
      message,
      handledAction,
      ...(defaultPrompt ? { defaultPrompt } : {}),
    }));
    expect(dialogs).toEqual([
      { type: "confirm", message: "Delete?", handledAction: "dismissed" },
      { type: "prompt", message: "Name?", handledAction: "dismissed", defaultPrompt: "anon" },
      { type: "prompt", message: "Name?", handledAction: "accepted", defaultPrompt: "anon" },
      { type: "confirm", message: "Delete?", handledAction: "accepted" },
      { type: "alert", message: "hi", handledAction: "accepted" },
    ]);
    expect(session.dialogs().every((d) => d.url.startsWith(origin) && d.timestampMs > 0)).toBe(true);
  });

  test("a one-shot accept answers only the next dialog and queues behind in-flight actions", async () => {
    await session.goto(`${origin}/dialogs`);
    const snap = await session.snapshot();
    const twice = ref(snap, "button", "Twice");
    await session.setDialogPolicy({ accept: true, once: true });
    const first = await session.act({ op: "click", target: twice });
    expect(await outText()).toBe("twice:true:false");
    expect(first.dialogs?.map((d) => `${d.message}:${d.handledAction}`)).toEqual([
      "First?:accepted",
      "Second?:dismissed",
    ]);
    await session.act({ op: "click", target: twice });
    expect(await outText()).toBe("twice:false:false");

    // A policy set while an action runs waits for it, so that action's dialogs keep the earlier answer.
    const inFlight = session.act({ op: "click", target: twice });
    const queued = session.setDialogPolicy("accept");
    expect((await inFlight).dialogs?.map((d) => d.handledAction)).toEqual(["dismissed", "dismissed"]);
    await queued;
    await session.act({ op: "click", target: twice });
    expect(await outText()).toBe("twice:true:true");
    await session.setDialogPolicy("dismiss");
  });

  test("a one-shot accept expires after the next act or run, even a refused one", async () => {
    await session.goto(`${origin}/danger`);
    const snap = await session.snapshot();
    const del = ref(snap, "button", "Delete all");
    const brief = (r: { dialogs?: { message: string; handledAction: string }[] }) =>
      r.dialogs?.map((d) => `${d.message}:${d.handledAction}`);

    await session.setDialogPolicy({ accept: true, once: true });
    const refused = await session.act({ op: "click", target: del, snapshotId: snap.snapshotId + 1_000 });
    expect(refused).toMatchObject({ ok: false, effect: "refused", evidence: { reason: "stale_snapshot" } });
    expect(refused.dialogs).toBeUndefined();
    expect(brief(await session.act({ op: "click", target: del }))).toEqual([
      "Delete all 12 items?:dismissed",
    ]);
    expect(await outText()).toBe("kept");

    // A run() that opens no dialog spends the one-shot accept too.
    await session.setDialogPolicy({ accept: true, once: true });
    const quiet = await session.run([{ op: "click", target: ref(snap, "button", "Note") }]);
    expect(quiet.ok).toBe(true);
    expect(quiet.dialogs).toBeUndefined();
    expect(brief(await session.run([{ op: "click", target: del }]))).toEqual([
      "Delete all 12 items?:dismissed",
    ]);
    expect(await outText()).toBe("kept");
    expect(deletes).toBe(0);
  });

  test("hover opens a hover menu; back and forward walk history", async () => {
    await session.goto(`${origin}/hover`);
    const before = await session.snapshot();
    expect(before.tree).not.toContain("Laptops");
    const hover = await session.act({ op: "hover", target: ref(before, "button", "Products") });
    expect(hover).toMatchObject({ ok: true, effect: "confirmed" });
    expect((await session.snapshot()).tree).toContain("Laptops");

    await session.goto(`${origin}/one`);
    await session.goto(`${origin}/two`);
    const back = await session.act({ op: "back" });
    expect(back).toMatchObject({ ok: true, url: `${origin}/one`, evidence: { urlChanged: true } });
    const forward = await session.act({ op: "forward" });
    expect(forward).toMatchObject({ ok: true, url: `${origin}/two` });
    const none = await session.act({ op: "forward" });
    expect(none).toMatchObject({ ok: false, effect: "refused", evidence: { reason: "target_not_found" } });
  });

  test("point clicks dispatch raw coordinates; a role and a name find what is on the page now", async () => {
    await session.goto(`${origin}/pad`);
    const point = await session.act({ op: "click", target: { x: 150, y: 130 } });
    expect(point).toMatchObject({ ok: true, target: "point(150,130)" });
    expect(await outText()).toBe("150,130");
    expect(await session.act({ op: "click", target: { x: -1, y: 5 } })).toMatchObject({
      ok: false,
      evidence: { reason: "target_not_found" },
    });

    await session.goto(`${origin}/form`);
    // No snapshot since navigating.
    const named = (name: string) =>
      ({ op: "click", target: { role: "button", name }, timeoutMs: 100 }) as const;
    expect(await session.act(named("Cancel"))).toMatchObject({ ok: true, target: 'button "Cancel"' });
    const missing = await session.act(named("Discard"));
    expect(missing).toMatchObject({ ok: false, evidence: { reason: "target_not_found" } });
    expect(missing.error).toStartWith('There is no button "Discard" on the page; there is button "');
    await session.act({ op: "click", target: { role: "button", name: "save" } });
    expect(await outText()).toBe("save");
    await session.act({ op: "click", target: { role: "button", name: "Save d" } });
    expect(await outText()).toBe("draft");
    expect(await session.act({ op: "click", target: { role: "button" } })).toMatchObject({
      ok: false,
      evidence: { reason: "ambiguous_ref" },
    });
    expect(
      await session.act({
        op: "click",
        target: { role: "button", name: "Sav", exact: true },
        timeoutMs: 100,
      }),
    ).toMatchObject({
      ok: false,
      evidence: { reason: "target_not_found" },
    });
  });

  test("upload sends only the session's own files: no path of this machine, no way around by .. or a link", async () => {
    await session.goto(`${origin}/upload`);
    await session.snapshot();
    const input = "#f";
    const outside = join(uploadDir, "report.txt");
    expect(await session.act({ op: "upload", target: input, files: [outside] })).toMatchObject({
      effect: "refused",
      evidence: { reason: "upload_path_refused" },
    });
    const { path: report } = await session.uploadFile("report.txt", outside);
    const own = dirname(report);
    symlinkSync(join(outsideDir, "passwd"), join(own, "link-out"));
    const ok = await session.act({ op: "upload", target: input, files: [report] });
    expect(ok).toMatchObject({ ok: true, effect: "confirmed" });
    expect(await outText()).toBe("report.txt:17");

    for (const files of [
      [join(outsideDir, "passwd")],
      [`${own}/../../${outsideDir.split("/").pop()}/passwd`],
      [join(own, "link-out")],
      ["report.txt"],
      [own],
      [join(own, "missing.txt")],
      [],
    ]) {
      const refused = await session.act({ op: "upload", target: input, files });
      expect(refused).toMatchObject({
        ok: false,
        effect: "refused",
        evidence: { reason: "upload_path_refused" },
      });
    }
    expect(await session.act({ op: "upload", target: "h1", files: [report] })).toMatchObject({ ok: false });
  });

  test("an uploaded file carrying a secret never leaves for an out-of-scope origin", async () => {
    await session.goto(`${origin}/upload`);
    const snap = await session.snapshot();
    collected.length = 0;
    exfil.length = 0;
    const { path } = await session.uploadFile("leak.txt", join(uploadDir, "leak.txt"));
    await session.act({ op: "upload", target: "#f", files: [path] });
    await session.act({ op: "click", target: ref(snap, "button", "Send") });
    for (let i = 0; i < 40 && (await outText()) !== "blocked"; i++) await Bun.sleep(50);
    expect(await outText()).toBe("blocked");
    expect(collected).toEqual([]);
    // Chrome sends a disk-backed file part without inline bytes, so the tripwire cannot read it and refuses it.
    expect(exfil.at(-1)).toMatchObject({ secretName: "api_key", location: "body", encoding: "unscannable" });
    const blocked = session.receipts().filter((r) => r.url.endsWith("/collect") && r.allowed === false);
    expect(blocked.map((r) => r.blockedReason)).toContain("exfiltration_unscannable_body");
  });

  test("cross-origin iframes are snapshotted with frame refs and can be acted on", async () => {
    await session.goto(`${origin}/host`, { waitUntil: "load" });
    let snap = await session.snapshot();
    for (let i = 0; i < 20 && !snap.tree.includes("Pay"); i++) {
      await Bun.sleep(100);
      snap = await session.snapshot();
    }
    expect(snap.tree).toContain("iframe[Payment]");
    expect(snap.tree).not.toContain("[cross-origin]");
    const pay = snap.findAll({ role: "button", name: "Pay" })[0];
    const card = snap.findAll({ role: "textbox", name: "Card number" })[0];
    expect(pay?.ref).toMatch(/^@f\d+e\d+$/);
    expect(card?.ref).toMatch(/^@f\d+e\d+$/);
    expect(pay?.framePath).toEqual(["Payment"]);
    // Rects are in top-page coordinates: below the iframe's 40px margin and 4px border.
    expect(pay?.rect?.y).toBeGreaterThan(40);

    const controls = await session.snapshot({ interactive: true, diff: false });
    expect(controls.tree).toContain('iframe[Payment]\n    frame "/child"');
    expect(controls.tree).toContain(`button ${pay?.ref} "Pay"`);
    expect(controls.find({ role: "button", name: "Pay" })?.ref).toBe(pay?.ref);
    expect(controls.find({ role: "textbox", name: "Card number" })?.ref).toBe(card?.ref);

    const fill = await session.act({ op: "fill", target: card?.ref ?? "", value: "4242 4242" });
    expect(fill).toMatchObject({ ok: true, effect: "confirmed", evidence: { valueReadback: "4242 4242" } });
    const click = await session.act({ op: "click", target: { role: "button", name: "Pay" } });
    expect(click).toMatchObject({ ok: true });
    const after = await session.snapshot();
    expect(after.findAll({ role: "button", name: "Paid" })).toHaveLength(1);

    // A secret allowed on the top page is refused inside the cross-origin frame.
    const leak = await session.act({ op: "fill", target: card?.ref ?? "", secret: "api_key" });
    expect(leak).toMatchObject({
      ok: false,
      effect: "refused",
      evidence: { reason: "secret_origin_refused" },
    });
    const top = after.findAll({ role: "textbox", name: "Top secret field" })[0];
    expect(await session.act({ op: "fill", target: top?.ref ?? "", secret: "api_key" })).toMatchObject({
      ok: true,
    });
  });

  test("a frame secret never reaches a focus-stealing top page", async () => {
    const FRAME_SECRET = "Tr0ub4dor&3>x-frame-only";
    // Registered mid-session with a scope disjoint from api_key, so the socket rules change while a
    // navigation request is paused (this used to deadlock on a repeat Network.enable).
    vault.register("frame_pw", FRAME_SECRET, { allowedOrigins: [other] });
    // A busy agent host widens the gap between focusing the frame field and dispatching input.
    const hog = setInterval(() => {
      const t = performance.now();
      while (performance.now() - t < 5) {}
    }, 0);
    try {
      await session.goto(`${origin}/hostile`, { waitUntil: "load" });
      let snap = await session.snapshot();
      for (let i = 0; i < 20 && !snap.tree.includes("Password"); i++) {
        await Bun.sleep(100);
        snap = await session.snapshot();
      }
      const pw = snap.findAll({ role: "textbox", name: "Password" })[0]?.ref ?? "";
      const frameIndex = Number(/^@f(\d+)e/.exec(pw)?.[1]);
      expect(Number.isInteger(frameIndex)).toBe(true);
      const decoy = () => session.control.evaluateIsolated<string>("document.getElementById('decoy').value");
      const field = () =>
        session.control.evaluateIsolated<string>("document.getElementById('pw').value", frameIndex);

      for (let run = 0; run < 3; run++) {
        const fill = await session.act({ op: "fill", target: pw, secret: "frame_pw" });
        expect(fill).toMatchObject({ ok: true, effect: "confirmed" });
        expect(await decoy()).toBe("");
        expect(await field()).toBe(FRAME_SECRET);
      }

      await session.control.evaluateIsolated("document.getElementById('pw').value = ''", frameIndex);
      const typed = await session.act({ op: "type", target: pw, secret: "frame_pw" });
      expect(typed.ok).toBe(true);
      expect(await decoy()).toBe("");
      expect(await field()).toBe(FRAME_SECRET);
    } finally {
      clearInterval(hog);
    }
  }, 60_000);

  test("a TOTP secret fills the current code and is redacted everywhere the agent can see", async () => {
    const seed = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
    vault.register("otp", seed, { allowedOrigins: [origin], type: "totp" });
    await session.goto(`${origin}/host`, { waitUntil: "load" });
    const snap = await session.snapshot();
    const field = ref(snap, "textbox", "Top secret field");
    const receipt = await session.act({ op: "fill", target: field, secret: "otp" });
    expect(receipt).toMatchObject({ ok: true, evidence: { valueReadback: "[REDACTED:otp]" } });
    const typed = await session.control.evaluateIsolated<string>("document.querySelector('input').value");
    expect(typed).toMatch(/^\d{6}$/);
    const after = await session.snapshot();
    expect(JSON.stringify([receipt, after.tree, after.nodes])).not.toContain(typed);
    expect(after.tree).toContain("[REDACTED:otp]");
    expect(JSON.stringify(receipt)).not.toContain(seed);
  });
});
