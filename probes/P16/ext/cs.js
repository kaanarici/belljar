chrome.runtime.onMessage.addListener((m, _s, reply) => {
  if (!m.bj) return false;
  globalThis.__bj.run(m.ops).then(reply);
  return true;
});
