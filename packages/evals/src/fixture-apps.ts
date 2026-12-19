export const VIRTUAL_TOTAL_ITEMS = 120;

export const SHADOW_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Nested Shadow DOM App</title></head>
<body>
  <h1>Nested Web Components</h1>
  <outer-panel id="panel"></outer-panel>
  <div id="host-log">waiting</div>
  <script>
    class InnerCard extends HTMLElement {
      constructor() {
        super();
        const root = this.attachShadow({ mode: "open" });
        root.innerHTML = \`
          <div class="card">
            <label for="shadow-note">Approval note</label>
            <input id="shadow-note" type="text" placeholder="Enter approval note" />
            <button id="shadow-confirm" type="button">Confirm Shadow Action</button>
            <span id="shadow-status">idle</span>
          </div>
        \`;
        const input = root.querySelector("#shadow-note");
        const btn = root.querySelector("#shadow-confirm");
        const status = root.querySelector("#shadow-status");
        btn.addEventListener("click", () => {
          const note = input.value.trim();
          status.textContent = "confirmed:" + note;
          this.dispatchEvent(new CustomEvent("shadow-confirmed", {
            detail: { note },
            bubbles: true,
            composed: true,
          }));
        });
      }
    }
    class OuterPanel extends HTMLElement {
      constructor() {
        super();
        const root = this.attachShadow({ mode: "open" });
        root.innerHTML = \`
          <section>
            <h2>Outer Shadow Container</h2>
            <inner-card></inner-card>
            <p id="outer-summary">count:0</p>
          </section>
        \`;
        let count = 0;
        root.addEventListener("shadow-confirmed", (ev) => {
          count += 1;
          root.querySelector("#outer-summary").textContent = "count:" + count + ":" + ev.detail.note;
          document.querySelector("#host-log").textContent = "host-received:" + ev.detail.note;
        });
      }
    }
    customElements.define("inner-card", InnerCard);
    customElements.define("outer-panel", OuterPanel);
  </script>
</body>
</html>`;

export const IFRAME_PARENT_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Nested Iframe App</title></head>
<body>
  <h1>Nested Iframe Host</h1>
  <div id="parent-ack">pending</div>
  <iframe name="level-1" title="Level One Frame" src="/iframe-child" width="520" height="280"></iframe>
  <script>
    window.addEventListener("message", (event) => {
      if (event.data && event.data.type === "grandchild-ack") {
        document.querySelector("#parent-ack").textContent = "acked:" + event.data.code;
      }
    });
  </script>
</body>
</html>`;

export const IFRAME_CHILD_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Child Frame</title></head>
<body>
  <h2>Child Frame Layer</h2>
  <iframe name="level-2" title="Level Two Frame" src="/iframe-grandchild" width="460" height="200"></iframe>
</body>
</html>`;

export const IFRAME_GRANDCHILD_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Grandchild Frame</title></head>
<body>
  <p id="grandchild-secret">grandchild-payload-42</p>
  <button id="grandchild-btn" type="button">Acknowledge Grandchild</button>
  <span id="grandchild-state">idle</span>
  <script>
    document.querySelector("#grandchild-btn").addEventListener("click", () => {
      document.querySelector("#grandchild-state").textContent = "acknowledged";
      window.top.postMessage({ type: "grandchild-ack", code: "42" }, "*");
    });
  </script>
</body>
</html>`;

export const VIRTUAL_LIST_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Virtualized Infinite Scroll</title>
  <style>
    #viewport { height: 300px; width: 420px; overflow-y: auto; border: 1px solid #ccc; position: relative; }
    #spacer { position: relative; width: 100%; }
    .vrow { position: absolute; left: 0; right: 0; height: 30px; line-height: 30px; padding: 0 8px; box-sizing: border-box; }
  </style>
</head>
<body>
  <h1>Virtualized Catalog</h1>
  <div id="loaded-count">0</div>
  <div id="viewport"><div id="spacer"></div></div>
  <script>
    const ROW_H = 30;
    const TOTAL = ${VIRTUAL_TOTAL_ITEMS};
    const PAGE_SIZE = 20;
    const viewport = document.querySelector("#viewport");
    const spacer = document.querySelector("#spacer");
    const loadedEl = document.querySelector("#loaded-count");
    const items = [];
    let fetching = false;

    async function fetchNextPage() {
      if (fetching || items.length >= TOTAL) return;
      fetching = true;
      try {
        const res = await fetch("/api/vitems?offset=" + items.length + "&limit=" + PAGE_SIZE);
        const data = await res.json();
        for (const row of data.items) items.push(row);
        spacer.style.height = (items.length * ROW_H) + "px";
        loadedEl.textContent = String(items.length);
        renderWindow();
      } finally {
        fetching = false;
      }
    }

    function renderWindow() {
      const start = Math.max(0, Math.floor(viewport.scrollTop / ROW_H) - 1);
      const visibleCount = Math.ceil(viewport.clientHeight / ROW_H) + 3;
      const end = Math.min(items.length, start + visibleCount);
      spacer.innerHTML = "";
      for (let i = start; i < end; i++) {
        const item = items[i];
        const div = document.createElement("div");
        div.className = "vrow";
        div.dataset.itemId = item.id;
        div.style.top = (i * ROW_H) + "px";
        div.textContent = item.id + " :: " + item.label;
        spacer.appendChild(div);
      }
      if (end >= items.length - 4 && items.length < TOTAL) {
        void fetchNextPage();
      }
    }

    viewport.addEventListener("scroll", renderWindow);
    void fetchNextPage();
  </script>
</body>
</html>`;

export const REACT_FORM_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Controlled Form Hydration</title></head>
<body>
  <h1>Order Console</h1>
  <form id="order-form" data-hydrated="false">
    <label for="sku">SKU</label>
    <input id="sku" name="sku" type="text" disabled placeholder="SKU code" />
    <label for="qty">Quantity</label>
    <input id="qty" name="qty" type="text" disabled placeholder="Quantity" />
    <label for="tier">Priority Tier</label>
    <select id="tier" name="tier" disabled>
      <option value="standard">Standard</option>
      <option value="express">Express</option>
    </select>
    <button id="submit-order" type="submit" disabled>Submit Order</button>
  </form>
  <div id="order-result">unhydrated</div>
  <script>
    // Simulate async SSR hydration race: controls become interactive 65ms after DOM load.
    setTimeout(() => {
      const form = document.querySelector("#order-form");
      const skuInput = document.querySelector("#sku");
      const qtyInput = document.querySelector("#qty");
      const tierSelect = document.querySelector("#tier");
      const submitBtn = document.querySelector("#submit-order");
      const resultEl = document.querySelector("#order-result");

      const state = { sku: "", qty: "", tier: "standard" };

      skuInput.disabled = false;
      qtyInput.disabled = false;
      tierSelect.disabled = false;
      submitBtn.disabled = false;
      form.dataset.hydrated = "true";
      resultEl.textContent = "hydrated";

      // React-style controlled input handlers that enforce uppercase SKU & numeric qty.
      skuInput.addEventListener("input", (e) => {
        state.sku = e.target.value.toUpperCase();
        e.target.value = state.sku;
      });
      qtyInput.addEventListener("input", (e) => {
        state.qty = e.target.value.replace(/[^0-9]/g, "");
        e.target.value = state.qty;
      });
      tierSelect.addEventListener("change", (e) => {
        state.tier = e.target.value;
      });

      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        resultEl.textContent = "submitting";
        const res = await fetch("/api/orders", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "authorization": "Bearer super-secret-order-token",
            "x-api-key": "sk_live_secret_999",
          },
          body: JSON.stringify({
            sku: state.sku,
            qty: Number(state.qty),
            tier: state.tier,
            apiKey: "inline-body-secret-should-redact",
          }),
        });
        const data = await res.json();
        resultEl.textContent = "accepted:" + data.orderId + ":" + data.sku + ":" + data.qty + ":" + data.tier;
      });
    }, 65);
  </script>
</body>
</html>`;

export const DOWNLOAD_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Export Reports</title></head>
<body>
  <h1>Financial Reports</h1>
  <a id="download-btn" href="/files/quarterly-report.csv" download="quarterly-report.csv">Download Quarterly CSV</a>
</body>
</html>`;

export const TENANT_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Tenant Workspace</title></head>
<body>
  <h1>Tenant Workspace</h1>
  <input id="tenant-token" type="text" placeholder="Tenant token" />
  <button id="send-auth-req" type="button">Call Protected API</button>
  <div id="tenant-status">idle</div>
  <script>
    document.querySelector("#send-auth-req").addEventListener("click", async () => {
      const tok = document.querySelector("#tenant-token").value;
      const res = await fetch("/api/tenant-echo", {
        headers: {
          authorization: "Bearer " + tok,
          "x-auth-token": "hdr-" + tok,
        },
      });
      const data = await res.json();
      document.querySelector("#tenant-status").textContent = "echo:" + data.ok;
    });
  </script>
</body>
</html>`;

export const CHALLENGE_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Just a moment...</title></head>
<body>
  <h1>Checking your browser</h1>
  <div class="cf-turnstile" data-belljar-challenge="true">Please verify you are human to continue.</div>
</body>
</html>`;

export const AUTH_WALL_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Sign in</title></head>
<body>
  <h1>Sign in to continue</h1>
  <form data-belljar-auth-wall="true">
    <input id="email" type="email" placeholder="Email" />
    <input id="password" type="password" placeholder="Password" />
    <button type="submit">Sign In</button>
  </form>
</body>
</html>`;

export const SCREENCAST_MOTION_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Headless Screencast Motion Fixture</title>
  <style>
    body { margin: 0; padding: 24px; font-family: sans-serif; background: #101828; color: #f8fafc; }
    #stage { width: 480px; height: 180px; display: flex; align-items: center; justify-content: center; font-size: 32px; border-radius: 12px; background: #1d4ed8; }
  </style>
</head>
<body>
  <h1>Screencast Capture</h1>
  <div id="stage">frame-0</div>
  <button id="step-frame" type="button">Next Frame</button>
  <script>
    const colors = ["#1d4ed8", "#047857", "#b45309", "#7c3aed", "#be123c"];
    const stage = document.querySelector("#stage");
    let tick = 0;
    function renderTick() {
      tick += 1;
      stage.style.background = colors[tick % colors.length];
      stage.textContent = "frame-" + tick;
    }
    document.querySelector("#step-frame").addEventListener("click", renderTick);
    setInterval(renderTick, 35);
  </script>
</body>
</html>`;
