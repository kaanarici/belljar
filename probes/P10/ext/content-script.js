(() => {
  let docGen = 1;
  let fencedEpoch = 0;
  let quiesced = false;
  const refMap = new Map();
  const executedKeys = new Set();

  function buildSnapshot() {
    refMap.clear();
    const elements = document.querySelectorAll("input, select, button, a[href]");
    const refs = [];
    let idx = 1;
    for (const el of elements) {
      const ref = `e${idx++}`;
      refMap.set(ref, el);
      refs.push({
        ref,
        tag: el.tagName.toLowerCase(),
        id: el.id || "",
        text: (el.textContent || "").trim().slice(0, 80),
      });
    }
    const stepCountEl = document.getElementById("step-count");
    const statusEl = document.getElementById("last-status");
    return {
      ok: true,
      docGen,
      url: location.href,
      title: document.title,
      stepCount: stepCountEl ? Number(stepCountEl.textContent || "0") : 0,
      lastStatus: statusEl ? statusEl.textContent || "" : "",
      refs,
    };
  }

  async function runAct(msg) {
    const epoch = Number(msg.epoch || 0);
    if (quiesced || epoch < fencedEpoch) {
      return { ok: false, code: "turn_fenced", fencedEpoch, epoch };
    }
    if (msg.docGen !== undefined && msg.docGen !== docGen) {
      return { ok: false, code: "stale_ref", currentDocGen: docGen, requestedDocGen: msg.docGen };
    }
    if (msg.stepKey && executedKeys.has(msg.stepKey)) {
      return { ok: true, deduplicated: true, stepKey: msg.stepKey };
    }
    if (msg.delayMs && msg.delayMs > 0) {
      await new Promise((r) => setTimeout(r, msg.delayMs));
      if (quiesced || epoch < fencedEpoch) {
        return { ok: false, code: "turn_fenced_after_delay", fencedEpoch, epoch };
      }
    }
    if (msg.stepKey && executedKeys.has(msg.stepKey)) {
      return { ok: true, deduplicated: true, stepKey: msg.stepKey };
    }

    let target = msg.ref ? refMap.get(msg.ref) : null;
    if (!target && msg.selector) {
      target = document.querySelector(msg.selector);
    }
    if (!target) {
      return { ok: false, code: "ref_not_found", ref: msg.ref, selector: msg.selector };
    }

    if (msg.stepKey) {
      executedKeys.add(msg.stepKey);
    }

    if (msg.action === "commit_step") {
      const noteInput = document.getElementById("note-input");
      if (noteInput && msg.note !== undefined) {
        noteInput.value = String(msg.note);
        noteInput.dispatchEvent(new Event("input", { bubbles: true }));
      }
      if (msg.stepNo !== undefined) target.dataset.step = String(msg.stepNo);
      if (msg.nonce !== undefined) target.dataset.nonce = String(msg.nonce);
      const countEl = document.getElementById("step-count");
      const beforeCount = countEl ? Number(countEl.textContent || "0") : 0;
      target.click();
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const cur = countEl ? Number(countEl.textContent || "0") : 0;
        if (cur > beforeCount) {
          const statusEl = document.getElementById("last-status");
          return {
            ok: true,
            stepKey: msg.stepKey,
            stepCount: cur,
            lastStatus: statusEl ? statusEl.textContent || "" : "",
          };
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      return { ok: false, code: "commit_timeout" };
    }

    if (msg.action === "fill") {
      target.value = String(msg.value ?? "");
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, stepKey: msg.stepKey };
    }

    if (msg.action === "click") {
      target.click();
      return { ok: true, stepKey: msg.stepKey };
    }

    return { ok: false, code: "unknown_action" };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return false;
    if (msg.type === "BEGIN_TURN") {
      const epoch = Number(msg.epoch || 0);
      if (epoch >= fencedEpoch) {
        fencedEpoch = epoch;
        quiesced = false;
      }
      sendResponse({ ok: true, fencedEpoch, docGen });
      return false;
    }
    if (msg.type === "QUIESCE") {
      const epoch = Number(msg.epoch || 0);
      fencedEpoch = Math.max(fencedEpoch, epoch);
      quiesced = true;
      docGen += 1;
      refMap.clear();
      sendResponse({ ok: true, fencedEpoch, docGen });
      return false;
    }
    if (msg.type === "INVALIDATE_REFS") {
      docGen += 1;
      refMap.clear();
      sendResponse({ ok: true, docGen });
      return false;
    }
    if (msg.type === "SNAPSHOT") {
      sendResponse(buildSnapshot());
      return false;
    }
    if (msg.type === "ACT") {
      runAct(msg).then(sendResponse, (err) =>
        sendResponse({ ok: false, code: "act_error", message: String(err) }),
      );
      return true;
    }
    return false;
  });
})();
