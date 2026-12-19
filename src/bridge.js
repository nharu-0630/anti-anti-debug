// ISOLATED-world bridge: forwards detection events from the MAIN-world
// hook to the service worker. Page code can forge these events, so the
// counts are informational only.
window.addEventListener('aad:detect', (event) => {
  const kind = event && event.detail && event.detail.kind;
  if (typeof kind !== 'string') return;
  chrome.runtime.sendMessage({ type: 'aad:detect', kind }).catch(() => {});
});
