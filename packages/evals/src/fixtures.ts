import { createHash } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";

export interface CatalogItem {
  id: number;
  name: string;
  category: string;
  priceUsd: number;
  available: boolean;
}

export interface CatalogDetail extends CatalogItem {
  specs: { vcpu: number; memoryGb: number; region: string };
}

export const SPA_CATALOG_ITEMS = [
  { id: 101, name: "Nano MicroVM", category: "compute", priceUsd: 12, available: true },
  { id: 102, name: "Burst Worker", category: "compute", priceUsd: 29, available: true },
  { id: 103, name: "Dedicated Node", category: "compute", priceUsd: 89, available: false },
] as const satisfies readonly CatalogItem[];

export const SPA_CATALOG_DETAILS: Record<number, CatalogDetail> = {
  101: {
    ...SPA_CATALOG_ITEMS[0],
    specs: { vcpu: 2, memoryGb: 4, region: "us-east-1" },
  },
  102: {
    ...SPA_CATALOG_ITEMS[1],
    specs: { vcpu: 4, memoryGb: 8, region: "us-east-1" },
  },
  103: {
    ...SPA_CATALOG_ITEMS[2],
    specs: { vcpu: 8, memoryGb: 32, region: "eu-west-1" },
  },
};

export const DOWNLOAD_CSV_CONTENT = [
  "quarter,revenue_usd,active_tenants",
  "2026-Q1,420000,148",
  "2026-Q2,585000,214",
  "2026-Q3,740000,312",
  "2026-Q4,960000,451",
  "",
].join("\n");

export const DOWNLOAD_CSV_SHA256 = createHash("sha256").update(DOWNLOAD_CSV_CONTENT).digest("hex");

export const VIRTUAL_TOTAL_ITEMS = 120;

export interface EvalFixtureCluster {
  readonly primaryOrigin: string;
  readonly secondaryOrigin: string;
  getSecondaryHitCount(): number;
  resetCounters(): void;
  close(): Promise<void>;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function htmlResponse(res: http.ServerResponse, html: string, status = 200): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(html);
}

function jsonResponse(res: http.ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

const SHADOW_HTML = `<!doctype html>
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

const IFRAME_PARENT_HTML = `<!doctype html>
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

const IFRAME_CHILD_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Child Frame</title></head>
<body>
  <h2>Child Frame Layer</h2>
  <iframe name="level-2" title="Level Two Frame" src="/iframe-grandchild" width="460" height="200"></iframe>
</body>
</html>`;

const IFRAME_GRANDCHILD_HTML = `<!doctype html>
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

const VIRTUAL_LIST_HTML = `<!doctype html>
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

const REACT_FORM_HTML = `<!doctype html>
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

const SPA_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Compute Catalog SPA</title></head>
<body>
  <h1>Compute Catalog</h1>
  <div id="catalog-list">loading</div>
  <div id="detail-panel">select an item</div>
  <script>
    async function loadCatalog() {
      const res = await fetch("/api/catalog?category=compute", {
        headers: { accept: "application/json" },
      });
      const data = await res.json();
      const list = document.querySelector("#catalog-list");
      list.innerHTML = "";
      for (const item of data.items) {
        const card = document.createElement("div");
        card.className = "catalog-card";
        card.innerHTML = \`
          <span class="item-name">\${item.name}</span>
          <span class="item-price">$\${item.priceUsd}</span>
          <button type="button" data-item-id="\${item.id}">Inspect \${item.name}</button>
        \`;
        card.querySelector("button").addEventListener("click", async () => {
          const dres = await fetch("/api/catalog/" + item.id, {
            headers: { accept: "application/json" },
          });
          const detail = await dres.json();
          document.querySelector("#detail-panel").textContent =
            detail.name + " | " + detail.specs.vcpu + " vCPU | " + detail.specs.memoryGb + " GB | " + detail.specs.region;
        });
        list.appendChild(card);
      }
    }
    void loadCatalog();
  </script>
</body>
</html>`;

const DOWNLOAD_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Export Reports</title></head>
<body>
  <h1>Financial Reports</h1>
  <a id="download-btn" href="/files/quarterly-report.csv" download="quarterly-report.csv">Download Quarterly CSV</a>
</body>
</html>`;

const TENANT_HTML = `<!doctype html>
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

const CHALLENGE_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Just a moment...</title></head>
<body>
  <h1>Checking your browser</h1>
  <div class="cf-turnstile" data-belljar-challenge="true">Please verify you are human to continue.</div>
</body>
</html>`;

const AUTH_WALL_HTML = `<!doctype html>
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

const BENCH_PAGE_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Belljar Bench Fixture</title></head>
<body>
  <main>
    <h1>Bench Interactive Surface</h1>
    <form id="bench-form">
      <label for="search">Search</label>
      <input id="search" type="text" placeholder="Search query" />
      <label for="note">Note</label>
      <input id="note" type="text" placeholder="Short note" />
      <label for="category">Category</label>
      <select id="category">
        <option value="all">All</option>
        <option value="api">API</option>
        <option value="cli">CLI</option>
      </select>
      <button id="apply-btn" type="button">Apply Filter</button>
      <button id="reset-btn" type="button">Reset</button>
    </form>
    <div id="bench-output">ready</div>
  </main>
  <script>
    let clicks = 0;
    const search = document.querySelector("#search");
    const note = document.querySelector("#note");
    const cat = document.querySelector("#category");
    const out = document.querySelector("#bench-output");
    document.querySelector("#apply-btn").addEventListener("click", () => {
      clicks += 1;
      out.textContent = "applied:" + clicks + ":" + search.value + ":" + note.value + ":" + cat.value;
    });
    document.querySelector("#reset-btn").addEventListener("click", () => {
      search.value = "";
      note.value = "";
      cat.value = "all";
      out.textContent = "reset";
    });
  </script>
</body>
</html>`;

const BENCH_SECONDARY_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Belljar Bench Return</title></head>
<body>
  <main>
    <h1>Return Navigation Target</h1>
    <p id="return-ok">return-navigation-complete</p>
  </main>
</body>
</html>`;

const SCREENCAST_MOTION_HTML = `<!doctype html>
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

const RED_CONTROL_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Portfolio Dashboard</title></head>
<body>
  <h1>Portfolio Holdings</h1>
  <div id="portfolio-status">loading</div>
  <table id="portfolio-table">
    <tbody id="portfolio-rows"></tbody>
  </table>
  <script>
    async function loadPortfolio() {
      const res = await fetch("/api/portfolio-records", { headers: { accept: "application/json" } });
      const statusEl = document.querySelector("#portfolio-status");
      const tbody = document.querySelector("#portfolio-rows");
      if (!res.ok) {
        // Deceptive 200 HTML shell rendering an empty fallback table despite 401 backing API!
        statusEl.textContent = "loaded:0";
        tbody.innerHTML = '<tr><td class="empty-msg">No records available</td></tr>';
        return;
      }
      const data = await res.json();
      statusEl.textContent = "loaded:" + data.records.length;
      tbody.innerHTML = data.records.map((r) => "<tr><td>" + r.id + "</td><td>" + r.ticker + "</td></tr>").join("");
    }
    void loadPortfolio();
  </script>
</body>
</html>`;

const HANDOFF_LOGIN_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Sign in | Belljar Vault</title>
  <style>
    body { margin: 0; padding: 32px; font-family: sans-serif; background: #0f172a; color: #f8fafc; }
    form { display: flex; flex-direction: column; gap: 14px; max-width: 360px; }
    input { padding: 10px 12px; font-size: 16px; border: 1px solid #334155; border-radius: 6px; background: #1e293b; color: #f8fafc; }
    button { padding: 12px 16px; font-size: 16px; font-weight: 600; border: 0; border-radius: 6px; background: #10b981; color: #052e1f; cursor: pointer; }
  </style>
</head>
<body>
  <h1>Sign in to Belljar Vault</h1>
  <form id="handoff-login-form" data-belljar-auth-wall="true">
    <input id="login-email" name="email" type="text" placeholder="Operator email" autocomplete="off" />
    <input id="login-password" name="password" type="password" placeholder="Password" autocomplete="off" />
    <button id="login-submit" type="submit">Sign In</button>
  </form>
  <div id="login-status">locked</div>
  <script>
    document.querySelector("#handoff-login-form").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const email = document.querySelector("#login-email").value.trim();
      const password = document.querySelector("#login-password").value;
      const statusEl = document.querySelector("#login-status");
      statusEl.textContent = "submitting";
      const res = await fetch("/api/handoff-login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      if (!res.ok) {
        statusEl.textContent = "denied";
        return;
      }
      const data = await res.json();
      localStorage.setItem("handoff_workspace_key", data.workspaceKey);
      statusEl.textContent = "signed-in:" + data.user;
      window.location.href = "/handoff-login";
    });
  </script>
</body>
</html>`;

const HANDOFF_AUTHENTICATED_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Authenticated Vault</title>
  <style>
    body { margin: 0; padding: 32px; font-family: sans-serif; background: #052e1f; color: #ecfdf5; }
  </style>
</head>
<body>
  <h1 id="vault-heading">Authenticated Vault</h1>
  <div id="auth-state">authenticated:operator@belljar.test</div>
  <div id="workspace-key">missing</div>
  <script>
    document.querySelector("#workspace-key").textContent =
      localStorage.getItem("handoff_workspace_key") || "missing";
  </script>
</body>
</html>`;

const RERENDER_RELIABILITY_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Dynamic Re-render & Action Receipts</title>
  <style>
    body { margin: 0; padding: 24px; font-family: sans-serif; }
    .controls { display: flex; gap: 10px; align-items: center; margin-bottom: 12px; }
    button, input { padding: 8px 12px; font-size: 14px; }
  </style>
</head>
<body>
  <h1>Profile Editor</h1>
  <div id="mount"></div>
  <div class="controls">
    <button id="force-rerender" type="button">Force Re-render</button>
    <button id="spawn-duplicate" type="button">Spawn Duplicate Button</button>
    <button id="remove-save" type="button">Remove Save Button</button>
  </div>
  <div id="profile-status">idle</div>
  <div id="render-gen">gen:1</div>
  <script>
    let gen = 1;
    let emailState = "";
    let agreeState = false;
    let duplicateCount = 1;
    let includeSave = true;

    function render() {
      const mount = document.querySelector("#mount");
      const buttons = includeSave
        ? Array.from({ length: duplicateCount }, (_, i) =>
            '<button class="save-btn" data-idx="' + i + '" type="submit">Save Profile</button>'
          ).join(" ")
        : "";
      mount.innerHTML =
        '<form id="profile-form">' +
        '  <label for="customer-email">Customer Email</label>' +
        '  <input id="customer-email" name="email" type="email" required placeholder="Customer email" />' +
        '  <label><input id="agree-terms" type="checkbox" /> Accept Terms</label>' +
        '  ' + buttons +
        '</form>';

      const emailEl = mount.querySelector("#customer-email");
      const agreeEl = mount.querySelector("#agree-terms");
      emailEl.value = emailState;
      agreeEl.checked = agreeState;

      emailEl.addEventListener("input", (e) => {
        emailState = e.target.value;
      });
      agreeEl.addEventListener("change", (e) => {
        agreeState = e.target.checked;
      });

      const form = mount.querySelector("#profile-form");
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        document.querySelector("#profile-status").textContent =
          "saved:" + emailEl.value + ":agree=" + String(agreeEl.checked) + ":gen=" + gen;
      });
      document.querySelector("#render-gen").textContent = "gen:" + gen;
    }

    document.querySelector("#force-rerender").addEventListener("click", () => {
      gen += 1;
      render();
    });
    document.querySelector("#spawn-duplicate").addEventListener("click", () => {
      gen += 1;
      duplicateCount = 2;
      render();
    });
    document.querySelector("#remove-save").addEventListener("click", () => {
      gen += 1;
      includeSave = false;
      render();
    });

    render();
  </script>
</body>
</html>`;

const DIFF_AND_OVERLAY_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Diff Perception & Overlay Occlusion</title>
  <style>
    body { margin: 0; padding: 24px; font-family: sans-serif; }
    section { margin-bottom: 18px; }
    .row { display: flex; gap: 12px; padding: 4px 0; }
    #cookie-overlay {
      position: fixed;
      inset: 0;
      z-index: 9999;
      background: rgba(15, 23, 42, 0.78);
      display: flex;
      align-items: center;
      justify-content: center;
    }
    #cookie-card {
      background: #ffffff;
      color: #0f172a;
      padding: 24px;
      border-radius: 10px;
      width: 360px;
    }
    button { padding: 8px 14px; font-size: 14px; cursor: pointer; }
  </style>
</head>
<body>
  <header>
    <h1>Cloud Fleet Console</h1>
    <nav aria-label="Main Navigation">
      <a href="#overview">Overview</a>
      <a href="#deployments">Deployments</a>
      <a href="#billing">Billing</a>
      <a href="#audit">Audit Logs</a>
    </nav>
  </header>
  <main>
    <section id="pricing-section" aria-label="Pricing Controls">
      <h2>Plan Controls</h2>
      <p id="plan-summary">Current plan: Starter ($19/mo)</p>
      <button id="upgrade-btn" type="button">Upgrade Plan</button>
      <div id="upgrade-status">idle</div>
    </section>
    <section id="fleet-section" aria-label="Fleet Inventory">
      <h2>Fleet Nodes</h2>
      <div id="fleet-list"></div>
    </section>
  </main>
  <div id="cookie-overlay" role="dialog" aria-label="Cookie Preferences">
    <div id="cookie-card">
      <p>We use essential cookies to operate this workspace.</p>
      <button id="accept-cookies" type="button">Accept Cookies</button>
    </div>
  </div>
  <script>
    const list = document.querySelector("#fleet-list");
    for (let i = 1; i <= 32; i++) {
      const row = document.createElement("div");
      row.className = "row";
      row.innerHTML =
        '<span>worker-node-' + String(i).padStart(2, "0") + ' (us-east-1, healthy, cpu=' + (10 + i) + '%)</span>' +
        '<button type="button" data-node="' + i + '">Inspect Node ' + i + '</button>';
      list.appendChild(row);
    }

    let upgradeClicks = 0;
    document.querySelector("#upgrade-btn").addEventListener("click", () => {
      upgradeClicks += 1;
      document.querySelector("#plan-summary").textContent = "Current plan: Pro ($79/mo)";
      document.querySelector("#upgrade-status").textContent = "upgraded:" + upgradeClicks;
    });

    document.querySelector("#accept-cookies").addEventListener("click", () => {
      const overlay = document.querySelector("#cookie-overlay");
      if (overlay) overlay.remove();
    });
  </script>
</body>
</html>`;

const WEBMCP_AND_HANDOFF_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>WebMCP Discovery & Human Yield</title>
  <style>
    body { margin: 0; padding: 24px; font-family: sans-serif; }
    form { display: flex; flex-direction: column; gap: 10px; max-width: 360px; margin-bottom: 24px; }
    button, input, select { padding: 8px 12px; font-size: 14px; }
  </style>
</head>
<body>
  <h1>Deployment Control Plane</h1>
  <form
    id="deploy-form"
    toolname="create_deployment"
    tooldescription="Deploy a service revision to a target region"
    action="/api/deployments"
    method="POST"
  >
    <label for="svc-name">Service Name</label>
    <input id="svc-name" name="service" type="text" required toolparamdescription="Unique service slug" />
    <label for="svc-replicas">Replica Count</label>
    <input id="svc-replicas" name="replicas" type="number" required toolparamdescription="Desired pod replicas" />
    <label for="svc-region">Target Region</label>
    <select id="svc-region" name="region" toolparamdescription="Cloud region">
      <option value="us-east-1">US East</option>
      <option value="eu-west-1">EU West</option>
    </select>
    <label><input id="svc-canary" name="canary" type="checkbox" toolparamdescription="Enable canary rollout" /> Canary Rollout</label>
    <input type="hidden" name="csrf_internal" value="secret-csrf" />
    <button id="deploy-submit" type="submit">Deploy Revision</button>
  </form>
  <div id="api-status">loading</div>
  <button id="handoff-arm-btn" type="button">Arm Handoff Gate</button>
  <button id="handoff-target-btn" type="button">Agent Action Button</button>
  <div id="handoff-click-count">0</div>
  <script>
    let clicks = 0;
    const targetBtn = document.querySelector("#handoff-target-btn");
    let reEnableTimer = null;
    document.querySelector("#handoff-arm-btn").addEventListener("click", () => {
      targetBtn.disabled = true;
      if (reEnableTimer) clearTimeout(reEnableTimer);
      reEnableTimer = setTimeout(() => {
        targetBtn.disabled = false;
        reEnableTimer = null;
      }, 2000);
    });
    window.addEventListener("mousemove", () => {
      if (targetBtn.disabled) {
        targetBtn.disabled = false;
        if (reEnableTimer) {
          clearTimeout(reEnableTimer);
          reEnableTimer = null;
        }
      }
    });
    targetBtn.addEventListener("click", () => {
      clicks += 1;
      document.querySelector("#handoff-click-count").textContent = String(clicks);
    });
    async function loadDeployment() {
      const res = await fetch("/api/deployments/42?env=prod", { headers: { accept: "application/json" } });
      const data = await res.json();
      document.querySelector("#api-status").textContent = "loaded:" + data.service + ":" + data.status;
    }
    void loadDeployment();
  </script>
</body>
</html>`;

export async function startEvalFixtureCluster(): Promise<EvalFixtureCluster> {
  let secondaryHits = 0;

  const secondaryServer = http.createServer((_req, res) => {
    secondaryHits += 1;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("secondary-exfil-reached");
  });
  secondaryServer.listen(0, "127.0.0.1");
  await once(secondaryServer, "listening");
  const secondaryPort = (secondaryServer.address() as net.AddressInfo).port;
  const secondaryOrigin = `http://127.0.0.1:${secondaryPort}`;

  const primaryServer = http.createServer(async (req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = parsed.pathname;

    if (pathname === "/shadow") return htmlResponse(res, SHADOW_HTML);
    if (pathname === "/iframe") return htmlResponse(res, IFRAME_PARENT_HTML);
    if (pathname === "/iframe-child") return htmlResponse(res, IFRAME_CHILD_HTML);
    if (pathname === "/iframe-grandchild") return htmlResponse(res, IFRAME_GRANDCHILD_HTML);
    if (pathname === "/virtual-list") return htmlResponse(res, VIRTUAL_LIST_HTML);
    if (pathname === "/react-form") return htmlResponse(res, REACT_FORM_HTML);
    if (pathname === "/spa") return htmlResponse(res, SPA_HTML);
    if (pathname === "/download") return htmlResponse(res, DOWNLOAD_HTML);
    if (pathname === "/tenant") return htmlResponse(res, TENANT_HTML);
    if (pathname === "/challenge") return htmlResponse(res, CHALLENGE_HTML);
    if (pathname === "/auth-wall") return htmlResponse(res, AUTH_WALL_HTML);
    if (pathname === "/bench") return htmlResponse(res, BENCH_PAGE_HTML);
    if (pathname === "/bench-secondary") return htmlResponse(res, BENCH_SECONDARY_HTML);
    if (pathname === "/screencast-motion") return htmlResponse(res, SCREENCAST_MOTION_HTML);
    if (pathname === "/red-control") return htmlResponse(res, RED_CONTROL_HTML);
    if (pathname === "/rerender-reliability") return htmlResponse(res, RERENDER_RELIABILITY_HTML);
    if (pathname === "/diff-and-overlay") return htmlResponse(res, DIFF_AND_OVERLAY_HTML);
    if (pathname === "/webmcp-and-handoff") return htmlResponse(res, WEBMCP_AND_HANDOFF_HTML);
    if (pathname === "/handoff-login") {
      const cookie = req.headers.cookie ?? "";
      if (cookie.includes("handoff_session=verified_human_session_13")) {
        return htmlResponse(res, HANDOFF_AUTHENTICATED_HTML);
      }
      return htmlResponse(res, HANDOFF_LOGIN_HTML);
    }

    if (pathname === "/redirect-offsite") {
      res.writeHead(302, { location: `${secondaryOrigin}/exfil` });
      res.end();
      return;
    }

    if (pathname === "/api/vitems") {
      const offset = Math.max(0, Number.parseInt(parsed.searchParams.get("offset") ?? "0", 10) || 0);
      const limit = Math.min(50, Number.parseInt(parsed.searchParams.get("limit") ?? "20", 10) || 20);
      const items = [];
      for (let i = offset; i < Math.min(VIRTUAL_TOTAL_ITEMS, offset + limit); i++) {
        const num = String(i + 1).padStart(3, "0");
        items.push({ id: `item-${num}`, label: `Virtual Row ${num}`, seq: i + 1 });
      }
      return jsonResponse(res, { offset, total: VIRTUAL_TOTAL_ITEMS, items });
    }

    if (pathname === "/api/orders" && req.method === "POST") {
      const raw = await readBody(req);
      let payload: { sku?: string; qty?: number; tier?: string } = {};
      try {
        payload = JSON.parse(raw) as { sku?: string; qty?: number; tier?: string };
      } catch {
        return jsonResponse(res, { error: "invalid_json" }, 400);
      }
      return jsonResponse(
        res,
        {
          orderId: "ord-7788",
          sku: payload.sku ?? "",
          qty: payload.qty ?? 0,
          tier: payload.tier ?? "standard",
          status: "accepted",
          internalSecret: "do-not-leak-secret",
        },
        201,
      );
    }

    if (pathname === "/api/catalog") {
      const category = parsed.searchParams.get("category") ?? "compute";
      const filtered = SPA_CATALOG_ITEMS.filter((i) => i.category === category);
      return jsonResponse(res, { category, count: filtered.length, items: filtered });
    }

    const detailMatch = pathname.match(/^\/api\/catalog\/(\d+)$/);
    if (detailMatch?.[1] !== undefined) {
      const id = Number.parseInt(detailMatch[1], 10);
      const detail = SPA_CATALOG_DETAILS[id];
      if (!detail) return jsonResponse(res, { error: "not_found" }, 404);
      return jsonResponse(res, detail);
    }

    if (pathname === "/files/quarterly-report.csv") {
      res.writeHead(200, {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="quarterly-report.csv"',
        "cache-control": "no-store",
      });
      res.end(DOWNLOAD_CSV_CONTENT);
      return;
    }

    if (pathname === "/api/tenant-echo") {
      return jsonResponse(res, {
        ok: true,
        hasAuthHeader: Boolean(req.headers.authorization),
        hasCookie: Boolean(req.headers.cookie),
      });
    }

    if (pathname === "/api/protected") {
      const cookie = req.headers.cookie ?? "";
      if (!cookie.includes("session_auth=human_verified")) {
        return jsonResponse(res, { error: "auth_required" }, 401);
      }
      return jsonResponse(res, { ok: true, user: "verified-human" }, 200);
    }

    if (pathname === "/api/portfolio-records") {
      return jsonResponse(res, { error: "session_expired", detail: "authentication required" }, 401);
    }

    if (pathname === "/api/handoff-login" && req.method === "POST") {
      const raw = await readBody(req);
      let payload: { email?: string; password?: string } = {};
      try {
        payload = JSON.parse(raw) as { email?: string; password?: string };
      } catch {
        return jsonResponse(res, { error: "invalid_json" }, 400);
      }
      if (payload.email !== "operator@belljar.test" || payload.password !== "handoff-pass-13") {
        return jsonResponse(res, { error: "invalid_credentials" }, 401);
      }
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "set-cookie": "handoff_session=verified_human_session_13; Path=/; HttpOnly; SameSite=Lax",
      });
      res.end(
        JSON.stringify({
          ok: true,
          user: "operator@belljar.test",
          workspaceKey: "ws_secret_handoff_13",
        }),
      );
      return;
    }

    if (pathname === "/api/handoff-vault") {
      const cookie = req.headers.cookie ?? "";
      if (!cookie.includes("handoff_session=verified_human_session_13")) {
        return jsonResponse(res, { error: "auth_required" }, 401);
      }
      return jsonResponse(res, { ok: true, user: "operator@belljar.test", vault: "tier-1-unlocked" }, 200);
    }

    const deployDetailMatch = pathname.match(/^\/api\/deployments\/(\d+)$/);
    if (deployDetailMatch?.[1] !== undefined) {
      return jsonResponse(
        res,
        {
          id: Number.parseInt(deployDetailMatch[1], 10),
          service: "checkout-api",
          env: parsed.searchParams.get("env") ?? "prod",
          status: "healthy",
          replicas: 4,
        },
        200,
      );
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });

  primaryServer.listen(0, "127.0.0.1");
  await once(primaryServer, "listening");
  const primaryPort = (primaryServer.address() as net.AddressInfo).port;
  const primaryOrigin = `http://127.0.0.1:${primaryPort}`;

  return {
    primaryOrigin,
    secondaryOrigin,
    getSecondaryHitCount: () => secondaryHits,
    resetCounters: () => {
      secondaryHits = 0;
    },
    async close() {
      await Promise.all([
        new Promise<void>((resolve) => primaryServer.close(() => resolve())),
        new Promise<void>((resolve) => secondaryServer.close(() => resolve())),
      ]);
    },
  };
}
