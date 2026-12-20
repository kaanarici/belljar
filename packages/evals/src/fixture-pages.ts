// SPDX-License-Identifier: Apache-2.0
export const RERENDER_RELIABILITY_HTML = `<!doctype html>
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

export const DIFF_AND_OVERLAY_HTML = `<!doctype html>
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

export const WEBMCP_AND_HANDOFF_HTML = `<!doctype html>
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
