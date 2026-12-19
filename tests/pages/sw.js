// Test service worker: runs an inline debugger trap on request and
// reports how long it took (i.e. how long the pause was held).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('message', (event) => {
  if (event.data !== 'trap') return;
  const started = performance.now();
  debugger;
  event.ports[0].postMessage(performance.now() - started);
});
