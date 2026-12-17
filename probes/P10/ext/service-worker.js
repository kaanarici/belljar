const workerInstanceId = `sw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
let activeEpoch = 0;
let quiesced = false;
let inFlightCount = 0;
let quiesceWaiters = [];

function notifyQuiesceWaiters() {
  if (inFlightCount === 0 && quiesceWaiters.length > 0) {
    const list = quiesceWaiters;
    quiesceWaiters = [];
    for (const resolve of list) resolve();
  }
}

async function getStepRecord(stepKey) {
  if (!stepKey) return null;
  const key = `step:${stepKey}`;
  const res = await chrome.storage.session.get(key);
  return res[key] ?? null;
}

async function setStepRecord(stepKey, record) {
  if (!stepKey) return;
  const key = `step:${stepKey}`;
  await chrome.storage.session.set({ [key]: record });
}

async function findFixtureTab(urlPrefix) {
  const tabs = await chrome.tabs.query({});
  if (urlPrefix) {
    const matched = tabs.find((t) => typeof t.url === "string" && t.url.startsWith(urlPrefix));
    if (matched) return matched;
  }
  const httpTab = tabs.find((t) => typeof t.url === "string" && t.url.startsWith("http://127.0.0.1"));
  return httpTab || tabs[0] || null;
}

async function sendTabMessageSafe(tabId, payload) {
  try {
    return await chrome.tabs.sendMessage(tabId, payload);
  } catch (err) {
    return { ok: false, code: "tab_message_failed", message: String(err) };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === "WAKE_PING") {
    sendResponse({ ok: true, workerInstanceId });
    return false;
  }
  return false;
});

globalThis.__belljarExt = {
  ping() {
    return {
      ok: true,
      workerInstanceId,
      activeEpoch,
      quiesced,
      inFlightCount,
    };
  },

  async beginTurn(epoch) {
    const t0 = performance.now();
    activeEpoch = Math.max(activeEpoch, Number(epoch || 0));
    quiesced = false;
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (tab.id !== undefined && tab.url && tab.url.startsWith("http://127.0.0.1")) {
        await sendTabMessageSafe(tab.id, { type: "BEGIN_TURN", epoch: activeEpoch });
      }
    }
    return { ok: true, activeEpoch, workerInstanceId, ms: performance.now() - t0 };
  },

  async quiesce(epoch) {
    const t0 = performance.now();
    const fenceEpoch = Math.max(activeEpoch + 1, Number(epoch || 0));
    activeEpoch = fenceEpoch;
    quiesced = true;
    const tabs = await chrome.tabs.query({});
    const acks = [];
    for (const tab of tabs) {
      if (tab.id !== undefined && tab.url && tab.url.startsWith("http://127.0.0.1")) {
        acks.push(await sendTabMessageSafe(tab.id, { type: "QUIESCE", epoch: fenceEpoch }));
      }
    }
    if (inFlightCount > 0) {
      await Promise.race([
        new Promise((resolve) => quiesceWaiters.push(resolve)),
        new Promise((resolve) => setTimeout(resolve, 400)),
      ]);
    }
    return {
      ok: true,
      quiescedEpoch: fenceEpoch,
      workerInstanceId,
      inFlightCount,
      acks: acks.length,
      barrierMs: performance.now() - t0,
    };
  },

  async snapshot(options = {}) {
    const tab = await findFixtureTab(options.urlPrefix);
    if (!tab || tab.id === undefined) {
      return { ok: false, code: "no_tab" };
    }
    return await sendTabMessageSafe(tab.id, { type: "SNAPSHOT" });
  },

  async invalidateRefs() {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (tab.id !== undefined && tab.url && tab.url.startsWith("http://127.0.0.1")) {
        await sendTabMessageSafe(tab.id, { type: "INVALIDATE_REFS" });
      }
    }
    return { ok: true };
  },

  async act(req) {
    const epoch = Number(req.epoch || 0);
    if (quiesced || epoch < activeEpoch) {
      return { ok: false, code: "turn_fenced", activeEpoch, epoch, workerInstanceId };
    }
    if (req.stepKey) {
      const existing = await getStepRecord(req.stepKey);
      if (existing) {
        return {
          ok: true,
          deduplicated: true,
          priorState: existing.state,
          stepKey: req.stepKey,
          workerInstanceId,
        };
      }
    }
    const tab = await findFixtureTab(req.urlPrefix);
    if (!tab || tab.id === undefined) {
      return { ok: false, code: "no_tab" };
    }
    inFlightCount += 1;
    try {
      if (quiesced || epoch < activeEpoch) {
        return { ok: false, code: "turn_fenced", activeEpoch, epoch, workerInstanceId };
      }
      if (req.stepKey) {
        await setStepRecord(req.stepKey, { state: "dispatched", epoch, workerInstanceId, ts: Date.now() });
      }
      const res = await sendTabMessageSafe(tab.id, {
        type: "ACT",
        epoch,
        docGen: req.docGen,
        stepKey: req.stepKey,
        ref: req.ref,
        selector: req.selector,
        action: req.action,
        note: req.note,
        value: req.value,
        stepNo: req.stepNo,
        nonce: req.nonce,
        delayMs: req.delayMs,
      });
      if (req.stepKey && res && res.ok) {
        await setStepRecord(req.stepKey, { state: "committed", epoch, workerInstanceId, ts: Date.now() });
      }
      return { ...res, workerInstanceId };
    } finally {
      inFlightCount = Math.max(0, inFlightCount - 1);
      notifyQuiesceWaiters();
    }
  },
};
