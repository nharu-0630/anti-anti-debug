// Same-origin worker used by the e2e test.
'use strict';
postMessage({
  type: 'ready',
  installed: Boolean(globalThis.__AAD_WORKER__),
  functionResult: Function('debugger; return 47;')(),
});
setInterval(function () {
  debugger;
  postMessage({ type: 'tick' });
}, 50);
