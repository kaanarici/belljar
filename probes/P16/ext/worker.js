// Arm C: the batch interpreter runs in the extension service worker; every
// frame op is one chrome.tabs.sendMessage to that frame's content script.
import { runBatch } from "./batch.js";

let tabId = null;
let cache = null;
let ib = 0; // in-browser message bytes (JSON length of requests + replies)
const waiters = [];
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.tabId !== tabId) return;
  cache = null;
  for (const w of waiters) if (w.frameId === d.frameId) w.committed = true;
});
chrome.webNavigation.onCompleted.addListener((d) => {
  if (d.tabId !== tabId) return;
  for (let i = waiters.length - 1; i >= 0; i--) {
    const w = waiters[i];
    if (w.frameId === d.frameId && w.committed) waiters.splice(i, 1)[0].res();
  }
});

const t = {
  async frames() {
    if (!cache) {
      const fs = await chrome.webNavigation.getAllFrames({ tabId });
      cache = fs.map((f) => ({ key: String(f.frameId), url: f.url, main: f.frameId === 0 }));
    }
    return cache;
  },
  async call(key, ops) {
    const msg = { bj: 1, ops };
    for (let i = 0; i < 400; i++) {
      try {
        const r = await chrome.tabs.sendMessage(tabId, msg, { frameId: Number(key) });
        if (r) {
          ib += JSON.stringify(msg).length + JSON.stringify(r).length;
          return r;
        }
      } catch (err) {
        if (!/Receiving end|message port closed/i.test(String(err))) throw err;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("frame_unreachable");
  },
  armNav(key) {
    return new Promise((res) => waiters.push({ frameId: Number(key), committed: false, res }));
  },
};

globalThis.__bjRun = async (batch) => {
  if (tabId === null) tabId = (await chrome.tabs.query({ url: "http://127.0.0.1/*" }))[0].id;
  ib = 0;
  const res = await runBatch(batch, t);
  return { res, ib };
};
