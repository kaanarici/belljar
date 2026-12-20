// Frame helper shared verbatim by both arms. Runs in an isolated world
// (CDP createIsolatedWorld for A/B, extension content script for C).
// Ref = `${docGen}.${idx}.${fp}`; the interpreter prefixes the frame key.
(() => {
  if (globalThis.__bj) return;
  const docGen = Math.random().toString(36).slice(2, 10);
  const reg = [];

  const ROLE = { BUTTON: "button", A: "link", SELECT: "combobox", TEXTAREA: "textbox" };
  function role(el) {
    const r = el.getAttribute("role");
    if (r) return r;
    if (el.tagName === "INPUT") return ["button", "submit"].includes(el.type) ? "button" : "textbox";
    if (el.tagName === "A") return el.hasAttribute("href") ? "link" : "";
    return ROLE[el.tagName] || "";
  }
  function name(el) {
    const al = el.getAttribute("aria-label");
    if (al) return al.trim();
    if (el.id && el.labels && el.labels.length) return el.labels[0].textContent.trim();
    const t = (el.textContent || "").replace(/\s+/g, " ").trim();
    return t || el.getAttribute("title") || el.getAttribute("placeholder") || "";
  }
  function visible(el) {
    if (el.closest("[aria-hidden=true],[hidden]")) return false;
    return el.checkVisibility ? el.checkVisibility({ visibilityProperty: true }) : !!el.offsetParent;
  }
  function fp(el) {
    const s = `${el.tagName}|${role(el)}|${name(el)}|${el.id}`;
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    return (h >>> 0).toString(36);
  }
  function refOf(el) {
    let idx = reg.findIndex((w) => w.deref() === el);
    if (idx < 0) idx = reg.push(new WeakRef(el)) - 1;
    return `${docGen}.${idx}.${fp(el)}`;
  }
  // Large extractions skip the O(n) dedupe scan.
  function newRef(el) {
    return `${docGen}.${reg.push(new WeakRef(el)) - 1}.${fp(el)}`;
  }
  function resolve(ref) {
    const [g, i, f] = String(ref).split(".");
    if (g !== docGen) return { refusal: "stale_document" };
    const el = reg[Number(i)]?.deref();
    if (!el || !el.isConnected) return { refusal: "stale_node" };
    if (fp(el) !== f) return { refusal: "stale_fingerprint" };
    return { el };
  }
  const SEL = "a[href],button,input,select,textarea,[role]";
  function observe(q) {
    const out = [];
    for (const el of document.querySelectorAll(SEL)) {
      if (!visible(el)) continue;
      const r = role(el);
      if (q.role && r !== q.role) continue;
      const n = name(el);
      if (q.name !== undefined && n !== q.name) continue;
      out.push({ ref: refOf(el), role: r, name: n, tag: el.tagName.toLowerCase() });
    }
    return out;
  }
  function check(e) {
    const el = document.querySelector(e.selector);
    return !!el && (el.textContent || "").trim() === e.text;
  }
  function waitFor(e, ms = 5000) {
    if (check(e)) return Promise.resolve(true);
    return new Promise((res) => {
      const mo = new MutationObserver(() => {
        if (check(e)) done(true);
      });
      const t = setTimeout(() => done(false), ms);
      function done(v) {
        mo.disconnect();
        clearTimeout(t);
        res(v);
      }
      mo.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    });
  }
  async function act(op) {
    let el;
    if (op.ref) {
      const r = resolve(op.ref);
      if (r.refusal) return { ok: false, refusal: r.refusal };
      el = r.el;
      if (!visible(el) || el.disabled) return { ok: false, refusal: "not_actionable" };
    } else {
      const c = observe(op.query);
      if (c.length !== 1) return { ok: false, refusal: c.length ? "ambiguous" : "not_found", candidates: c.length };
      el = resolve(c[0].ref).el;
    }
    const ref = refOf(el);
    el.scrollIntoView({ block: "center" });
    if (op.action === "click") el.click();
    else {
      const proto = el.tagName === "SELECT" ? HTMLSelectElement : el.tagName === "TEXTAREA" ? HTMLTextAreaElement : HTMLInputElement;
      Object.getOwnPropertyDescriptor(proto.prototype, "value").set.call(el, op.value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
    const e = op.expect || {};
    if (e.navigation) return { ok: true, ref, navigating: true };
    let verified = true;
    if (op.action !== "click") verified = el.value === op.value;
    if (e.selector) verified = verified && (await waitFor(e));
    return { ok: verified, ref, verified, ...(verified ? {} : { refusal: "postcondition_failed" }) };
  }
  function extract(s) {
    const rows = document.querySelectorAll(s.rows);
    const out = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const v = {};
      for (const k in s.fields) {
        const f = s.fields[k];
        const el = f.sel ? row.querySelector(f.sel) : row;
        let x = el == null ? null : f.attr ? el.getAttribute(f.attr) : el.textContent.trim();
        if (x != null && f.type === "int") x = Number(x);
        if (x != null && f.type === "url") x = new URL(x, document.baseURI).href;
        v[k] = x;
      }
      v._ref = newRef(row);
      out[i] = v;
    }
    return { url: location.href, docGen, rows: out };
  }
  function readAttr(op) {
    return op.refs.map((ref) => {
      const r = resolve(ref);
      return r.refusal ? { refusal: r.refusal } : { value: r.el.getAttribute(op.attr) };
    });
  }
  async function run(ops) {
    const out = [];
    for (const op of ops) {
      if (op.op === "observe") out.push(observe(op.query));
      else if (op.op === "act") out.push(await act(op));
      else if (op.op === "check") out.push({ ok: await waitFor(op.expect) });
      else if (op.op === "extract") out.push(extract(op.schema));
      else if (op.op === "readAttr") out.push(readAttr(op));
      else if (op.op === "docGen") out.push(docGen);
      else out.push({ ok: false, refusal: "bad_op" });
    }
    return out;
  }
  globalThis.__bj = { run, docGen };
})();
