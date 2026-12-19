// End-to-end test: loads the extension into a real Chromium, enables
// protection for a local test page through the popup UI, and asserts
// the anti-debug tricks on that page are neutralized.
//
// The shipped manifest uses optional host permissions (requested per
// origin from the popup). The test copy pre-grants the test origin so
// no permission prompt blocks automation; everything else is identical.
//
// Requires a Chromium/Chrome-for-Testing binary that still supports
// --load-extension. Set CHROME_BIN to point at one.

import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  '/opt/meta-chromium/chrome',
  'google-chrome',
  'chromium',
  'chromium-browser',
].filter(Boolean);

let failures = 0;
function check(name, condition, extra = '') {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`);
  if (!condition) failures++;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs = 10000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(`waitFor timed out${lastError ? `: ${lastError.message}` : ''}`);
}

// Minimal CDP client over the per-target WebSocket.
class CdpTarget {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.eventWaiters = new Map();
    this.eventQueue = new Map();
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.method && this.onEvent) this.onEvent(message);
      if (message.method && !message.sessionId) {
        const waiters = this.eventWaiters.get(message.method);
        if (waiters && waiters.length > 0) {
          waiters.shift()(message.params);
        } else {
          const queue = this.eventQueue.get(message.method) || [];
          queue.push(message.params);
          this.eventQueue.set(message.method, queue);
        }
      }
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
      }
    });
  }

  async send(method, params = {}, sessionId) {
    await this.ready;
    const id = this.nextId++;
    const result = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return result;
  }

  async evaluate(expression) {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails) {
      throw new Error(
        `evaluate failed: ${exceptionDetails.exception?.description || exceptionDetails.text}`,
      );
    }
    return result.value;
  }

  async click(selector) {
    const point = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    })()`);
    if (!point) throw new Error(`element not found: ${selector}`);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.send('Input.dispatchMouseEvent', {
        type,
        x: point.x,
        y: point.y,
        button: 'left',
        clickCount: 1,
      });
    }
  }

  clearEvents(method) {
    this.eventQueue.delete(method);
  }

  waitEvent(method, timeoutMs = 5000) {
    const queue = this.eventQueue.get(method);
    if (queue && queue.length > 0) return Promise.resolve(queue.shift());
    return Promise.race([
      new Promise((resolve) => {
        const waiters = this.eventWaiters.get(method) || [];
        waiters.push(resolve);
        this.eventWaiters.set(method, waiters);
      }),
      sleep(timeoutMs).then(() => {
        throw new Error(`timed out waiting for ${method}`);
      }),
    ]);
  }

  close() {
    this.ws.close();
  }
}

async function main() {
  const chromeBin = CHROME_CANDIDATES.find(
    (candidate) => candidate.includes('/') && existsSync(candidate),
  ) || CHROME_CANDIDATES[0];

  // --- test page server ---
  const pageHtml = readFileSync(join(root, 'tests/pages/anti-debug.html'), 'utf8');
  const workerJs = readFileSync(join(root, 'tests/pages/worker.js'), 'utf8');
  const swJs = readFileSync(join(root, 'tests/pages/sw.js'), 'utf8');
  const server = createServer((req, res) => {
    if (req.url === '/worker.js' || req.url === '/sw.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(req.url === '/worker.js' ? workerJs : swJs);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(pageHtml);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const pageUrl = `${origin}/anti-debug.html`;

  // --- extension test copy with pre-granted host permission ---
  const workDir = mkdtempSync(join(tmpdir(), 'aad-e2e-'));
  const extDir = join(workDir, 'extension');
  cpSync(root, extDir, {
    recursive: true,
    filter: (src) => !src.includes(`${join(root, '.git')}`) && !src.includes('node_modules'),
  });
  const manifestPath = join(extDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.host_permissions = ['http://127.0.0.1/*'];
  writeFileSync(manifestPath, JSON.stringify(manifest));

  const profileDir = join(workDir, 'profile');
  const chrome = spawn(
    chromeBin,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--no-first-run',
      `--user-data-dir=${profileDir}`,
      `--load-extension=${extDir}`,
      '--remote-debugging-port=0',
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let chromeLog = '';
  chrome.stderr.on('data', (chunk) => {
    chromeLog += chunk;
  });

  try {
    const portFile = join(profileDir, 'DevToolsActivePort');
    const port = await waitFor(() => {
      if (!existsSync(portFile)) return null;
      return Number(readFileSync(portFile, 'utf8').split('\n')[0]);
    });
    const listTargets = async () =>
      (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const newTarget = async (url) => {
      const response = await fetch(
        `http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`,
        { method: 'PUT' },
      );
      return response.json();
    };

    // Extension id from its service worker target.
    const extensionId = await waitFor(async () => {
      const targets = await listTargets();
      const sw = targets.find(
        (t) => t.type === 'service_worker' && t.url.includes('/src/service-worker.js'),
      );
      return sw ? new URL(sw.url).hostname : null;
    });
    console.log(`extension id: ${extensionId}`);
    console.log(`test origin:  ${origin}`);

    const pageTargetInfo = await newTarget(pageUrl);
    const page = new CdpTarget(pageTargetInfo.webSocketDebuggerUrl);
    await page.send('Page.enable');
    await waitFor(() => page.evaluate('Boolean(window.__results)'));

    const dispatchInputs = `(() => {
      const f12 = new KeyboardEvent('keydown', { key: 'F12', bubbles: true, cancelable: true });
      document.body.dispatchEvent(f12);
      const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      document.body.dispatchEvent(menu);
      const select = new Event('selectstart', { bubbles: true, cancelable: true });
      document.body.dispatchEvent(select);
      return {
        f12DefaultPrevented: f12.defaultPrevented,
        menuDefaultPrevented: menu.defaultPrevented,
        selectDefaultPrevented: select.defaultPrevented,
        results: window.__results,
        userSelect: getComputedStyle(document.body).userSelect,
      };
    })()`;

    // Baseline: protection off, the page's blocking works.
    await page.evaluate('window.__framesReady.then(() => true)');
    const baseline = await page.evaluate(dispatchInputs);
    check('baseline: F12 handler runs', baseline.results.f12HandlerCalled === true);
    check('baseline: contextmenu handler runs', baseline.results.contextMenuHandlerCalled === true);
    check('baseline: console.log overwritten', baseline.results.consoleIntact === false);

    // Enable protection through the popup UI.
    const popupUrl = `chrome-extension://${extensionId}/src/popup.html?origin=${encodeURIComponent(origin)}`;
    const popupTargetInfo = await newTarget(popupUrl);
    const popup = new CdpTarget(popupTargetInfo.webSocketDebuggerUrl);
    await waitFor(() =>
      popup.evaluate(`document.getElementById('origin')?.textContent === ${JSON.stringify(origin)}`),
    );
    await popup.click('#enabled');
    await waitFor(() =>
      popup.evaluate(
        `chrome.scripting.getRegisteredContentScripts().then((s) => s.length >= 2)`,
      ),
    );
    check('popup: enabling registers hook + bridge', true);

    // Also turn on the selection guard (default off).
    await popup.click('[data-feature="selection"]');
    await waitFor(() =>
      popup.evaluate(
        `chrome.scripting.getRegisteredContentScripts().then((s) =>
          s.some((script) => script.js?.includes('src/config/selection.js')))`,
      ),
    );

    // Reload the test page so the hook runs at document_start.
    await page.send('Page.reload');
    await waitFor(() => page.evaluate('Boolean(window.__results)'));
    // Let the timer trap tick a few times (headless timers can lag).
    await waitFor(
      () => page.evaluate('window.__results.trapTicks > 0'),
      5000,
    ).catch(() => {});

    await page.evaluate('window.__framesReady.then(() => true)');
    await page.evaluate('window.__workersReady.then(() => true)');
    await waitFor(() => page.evaluate('window.__results.workerTicks > 0'), 5000).catch(
      () => {},
    );
    const protectedState = await page.evaluate(dispatchInputs);
    console.log('baseline results:', JSON.stringify(baseline.results));
    console.log('protected results:', JSON.stringify(protectedState.results));
    const r = protectedState.results;
    check('protected: F12 handler not called', r.f12HandlerCalled === false);
    check('protected: F12 default not prevented', protectedState.f12DefaultPrevented === false);
    check('protected: contextmenu handler not called', r.contextMenuHandlerCalled === false);
    check('protected: contextmenu default not prevented', protectedState.menuDefaultPrevented === false);
    check('protected: selectstart handler not called', r.selectHandlerCalled === false);
    check('protected: user-select restored', protectedState.userSelect === 'text', protectedState.userSelect);
    check('protected: console.log intact', r.consoleIntact === true);
    check('protected: Function("debugger") sanitized', r.functionResult === 42);
    check('protected: constructor("debugger") sanitized', r.constructorResult === 43);
    check('protected: eval("debugger") sanitized', r.evalResult === 44);
    check('protected: timer trap keeps ticking', r.trapTicks > 0, `ticks=${r.trapTicks}`);
    check('protected: outerWidth spoof locked', r.outerConfigurable === false);
    check('protected: id getter probe not fired', r.idGetterFired === false);
    check('protected: toString getter probe not fired', r.toStringGetterFired === false);
    check('protected: about:blank iframe realm patched', r.iframeInstalled === true);
    check('protected: iframe Function sanitized', r.iframeFunctionResult === 45);
    check('protected: srcdoc iframe realm patched', r.srcdocInstalled === true);
    check('protected: blob iframe realm patched', r.blobInstalled === true);
    const iframeGetterConfigurable = await page.evaluate(
      `Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow').configurable`,
    );
    check('protected: contentWindow getter patched', iframeGetterConfigurable === false);
    const outerEqualsInner = await page.evaluate('window.outerWidth === window.innerWidth');
    check('protected: outerWidth equals innerWidth', outerEqualsInner === true);
    check('protected: blob worker bootstrapped', r.workerInstalled === true);
    check('protected: blob worker Function sanitized', r.workerFunctionResult === 46);
    check('protected: blob worker trap ticks', r.workerTicks > 0, `ticks=${r.workerTicks}`);
    check('protected: file worker bootstrapped', r.fileWorkerInstalled === true);
    check('protected: file worker Function sanitized', r.fileWorkerFunctionResult === 47);
    check('protected: shared worker bootstrapped', r.sharedWorkerInstalled === true);

    // Detection counts recorded by the service worker (messages from
    // the bridge are async, so poll briefly).
    const state = await waitFor(async () => {
      const s = await popup.evaluate(
        `chrome.runtime.sendMessage({ type: 'aad:getState', origin: ${JSON.stringify(origin)} })`,
      );
      return s.detections?.['selection-block'] ? s : null;
    }, 5000).catch(() =>
      popup.evaluate(
        `chrome.runtime.sendMessage({ type: 'aad:getState', origin: ${JSON.stringify(origin)} })`,
      ),
    );
    const detections = state.detections || {};
    console.log('detections:', JSON.stringify(detections));
    for (const kind of [
      'protected-input',
      'contextmenu',
      'selection-block',
      'console-tamper',
      'console-clear',
      'function-debugger',
      'eval-debugger',
      'timer-debugger',
      'console-probe',
      'worker-debugger',
    ]) {
      check(`detection recorded: ${kind}`, (detections[kind] || 0) > 0);
    }

    // --- Presets + options page ---
    await popup.click('[data-preset="full"]');
    await waitFor(() =>
      popup.evaluate(
        `document.querySelector('[data-feature="selection"]').checked === true`,
      ),
    );
    check('preset full: selection enabled', true);
    await popup.click('[data-preset="minimal"]');
    await waitFor(() =>
      popup.evaluate(
        `document.querySelector('[data-feature="code"]').checked === false &&
         document.querySelector('[data-feature="console"]').checked === true`,
      ),
    );
    check('preset minimal: code off, console on', true);
    await popup.click('[data-preset="standard"]');
    await waitFor(() =>
      popup.evaluate(
        `document.querySelector('[data-feature="worker"]').checked === true &&
         document.querySelector('[data-feature="selection"]').checked === false`,
      ),
    );
    check('preset standard: restored defaults', true);

    const optionsTargetInfo = await newTarget(
      `chrome-extension://${extensionId}/src/options.html`,
    );
    const options = new CdpTarget(optionsTargetInfo.webSocketDebuggerUrl);
    await waitFor(() =>
      options.evaluate(`document.querySelectorAll('.site').length === 1`),
    );
    const optionsOrigin = await options.evaluate(
      `document.querySelector('.site').dataset.origin`,
    );
    check('options: enabled site listed', optionsOrigin === origin, optionsOrigin);
    await options.click('#defaults input[data-feature="selection"]');
    await sleep(300);
    await options.send('Page.reload');
    await waitFor(() =>
      options.evaluate(
        `document.querySelector('#defaults input[data-feature="selection"]')?.checked === true`,
      ),
    );
    check('options: default features persist', true);
    await options.click('#defaults input[data-feature="selection"]');
    await sleep(300);
    const exportCheck = await options.evaluate(`(async () => {
      const exported = await chrome.runtime.sendMessage({ type: 'aad:exportData' });
      const imported = await chrome.runtime.sendMessage({
        type: 'aad:importData',
        data: {
          app: 'anti-anti-debug',
          version: 1,
          sites: {
            'http://127.0.0.1:9': { features: { input: true } },
            'not-a-url': { features: {} },
          },
        },
      });
      const all = await chrome.runtime.sendMessage({ type: 'aad:getAll' });
      await chrome.runtime.sendMessage({
        type: 'aad:setSite',
        origin: 'http://127.0.0.1:9',
        enabled: false,
        features: {},
      });
      return {
        exportHasSite: Boolean(exported.data.sites[${JSON.stringify(origin)}]),
        imported: imported.imported,
        skipped: imported.skipped,
        importListed: Boolean(all.sites['http://127.0.0.1:9']),
      };
    })()`);
    check('options: export includes site', exportCheck.exportHasSite);
    check(
      'options: import registers valid origin, skips invalid',
      exportCheck.imported.length === 1 &&
        exportCheck.skipped.length === 1 &&
        exportCheck.importListed,
      JSON.stringify(exportCheck),
    );

    // --- CDP mode PoC ---
    // The test harness itself is an external CDP client with the
    // Debugger domain enabled, simulating DevTools being open. The
    // extension attaching via chrome.debugger at the same time also
    // verifies multi-client coexistence.
    await page.send('Debugger.enable');
    // External client also auto-attaches to child targets (sandboxed
    // iframe, service worker) and holds their pauses for 300ms,
    // simulating DevTools with child targets visible.
    let externalChildPauses = 0;
    page.onEvent = (message) => {
      if (message.method === 'Target.attachedToTarget') {
        (async () => {
          try {
            await page.send('Debugger.enable', {}, message.params.sessionId);
          } finally {
            await page
              .send('Runtime.runIfWaitingForDebugger', {}, message.params.sessionId)
              .catch(() => {});
          }
        })().catch(() => {});
      }
      if (message.method === 'Debugger.paused' && message.sessionId) {
        externalChildPauses++;
        setTimeout(() => {
          page.send('Debugger.resume', {}, message.sessionId).catch(() => {});
        }, 300);
      }
    };
    await page.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });
    await page.evaluate('window.__swReady');
    const runTrap = () =>
      Promise.race([
        page.evaluate('window.__runInlineTrap()'),
        sleep(8000).then(() => { throw new Error('inline trap timed out (page left paused?)'); }),
      ]);
    const trapLine = pageHtml.split('\n').findIndex((line) => line.includes('// inline-trap'));
    console.log(`inline trap line: ${trapLine}`);

    // Baseline: inline debugger pauses until the external client resumes.
    let trapPromise = page.evaluate('window.__runInlineTrap()');
    let paused = await page.waitEvent('Debugger.paused');
    check('cdp baseline: inline debugger pauses', paused.reason === 'other', paused.reason);
    await sleep(300);
    await page.send('Debugger.resume');
    let duration = await trapPromise;
    console.log(`cdp baseline duration: ${duration.toFixed(1)}ms`);
    check('cdp baseline: pause held ~300ms', duration >= 250, `${duration.toFixed(1)}ms`);

    // Baseline child traps: held by the external client.
    duration = await page.evaluate('window.__runSandboxTrap()');
    console.log(`cdp baseline sandbox duration: ${duration.toFixed(1)}ms`);
    check('cdp baseline: sandboxed iframe trap held', duration >= 250, `${duration.toFixed(1)}ms`);
    duration = await page.evaluate('window.__runSwTrap()');
    console.log(`cdp baseline sw duration: ${duration.toFixed(1)}ms`);
    check('cdp baseline: service worker trap held', duration >= 250, `${duration.toFixed(1)}ms`);

    // Open the popup with the tab id so CDP controls are usable.
    const tabId = await popup.evaluate(
      `chrome.tabs.query({}).then((tabs) => tabs.find((t) => t.url?.includes('anti-debug'))?.id)`,
    );
    await popup.send('Page.navigate', {
      url: `${popupUrl}&tabId=${tabId}`,
    });
    await waitFor(() =>
      popup.evaluate(`document.getElementById('origin')?.textContent === ${JSON.stringify(origin)}`),
    );
    const cdpState = () =>
      popup.evaluate(
        `chrome.runtime.sendMessage({ type: 'aad:cdpState', tabId: ${tabId} })`,
      );

    // Resume mode: extension auto-resumes the debugger pause.
    console.log(`cdp tabId: ${tabId}`);
    await popup.click('#cdp-toggle');
    await waitFor(async () => (await cdpState()).active).catch(async (error) => {
      const diag = await popup.evaluate(
        `({ error: document.getElementById('error')?.textContent, toggle: document.getElementById('cdp-toggle')?.textContent })`,
      );
      console.log('cdp start diagnostics:', JSON.stringify(diag));
      throw error;
    });
    trapPromise = page.evaluate('window.__runInlineTrap()');
    duration = await trapPromise;
    console.log(`cdp resume duration: ${duration.toFixed(1)}ms`);
    check('cdp resume: trap completes fast', duration < 100, `${duration.toFixed(1)}ms`);

    // Child targets: extension auto-attached and auto-resumes their
    // traps despite the external client holding pauses.
    await waitFor(async () => {
      const state = await cdpState();
      const types = (state.children || []).map((child) => child.type);
      return types.includes('iframe') && types.includes('service_worker');
    }).catch(async (error) => {
      console.log('cdp children diagnostics:', JSON.stringify(await cdpState()));
      throw error;
    });
    check('cdp children: iframe + service_worker attached', true);
    duration = await page.evaluate('window.__runSandboxTrap()');
    console.log(`cdp sandbox duration: ${duration.toFixed(1)}ms`);
    check('cdp children: sandboxed iframe trap fast', duration < 100, `${duration.toFixed(1)}ms`);
    duration = await page.evaluate('window.__runSwTrap()');
    console.log(`cdp sw duration: ${duration.toFixed(1)}ms`);
    check('cdp children: service worker trap fast', duration < 100, `${duration.toFixed(1)}ms`);

    const pausesBeforeDynamic = externalChildPauses;
    const dynamicDurations = [];
    for (let trial = 0; trial < 5; trial++) {
      dynamicDurations.push(
        await page.evaluate(`new Promise((resolve) => {
          const frame = document.createElement('iframe');
          frame.sandbox = 'allow-scripts';
          frame.srcdoc =
            '<script>const started = performance.now(); debugger;' +
            'parent.postMessage(performance.now() - started, "*");<\\/script>';
          const listener = (event) => {
            if (event.source !== frame.contentWindow) return;
            removeEventListener('message', listener);
            frame.remove();
            resolve(event.data);
          };
          addEventListener('message', listener);
          document.body.appendChild(frame);
        })`),
      );
    }
    console.log(
      `cdp dynamic sandbox durations: ${dynamicDurations.map((d) => d.toFixed(1)).join(', ')}ms ` +
        `(external child pauses observed: ${externalChildPauses - pausesBeforeDynamic})`,
    );
    check(
      'cdp children: dynamic sandboxed iframe first-script trap fast (5 trials)',
      dynamicDurations.every((d) => d < 100),
      dynamicDurations.map((d) => d.toFixed(1)).join(', '),
    );

    // User breakpoint on the line after the trap must NOT be
    // auto-resumed. (A breakpoint on the debugger line itself is
    // indistinguishable from the trap and is resumed; see PLAN.md.)
    const breakpoint = await page.send('Debugger.setBreakpointByUrl', {
      url: pageUrl,
      lineNumber: trapLine + 1,
      columnNumber: 0,
    });
    check('cdp: breakpoint set', Boolean(breakpoint.breakpointId));
    page.clearEvents('Debugger.paused');
    trapPromise = page.evaluate('window.__runInlineTrap()');
    // First pause is the debugger statement (auto-resumed), second is
    // the user breakpoint.
    paused = await page.waitEvent('Debugger.paused');
    if (!(paused.hitBreakpoints || []).length) {
      paused = await page.waitEvent('Debugger.paused');
    }
    check(
      'cdp resume: user breakpoint pauses',
      (paused.hitBreakpoints || []).length > 0,
      JSON.stringify(paused.hitBreakpoints),
    );
    await sleep(300);
    await page.send('Debugger.resume');
    duration = await trapPromise;
    console.log(`cdp breakpoint duration: ${duration.toFixed(1)}ms`);
    check('cdp resume: breakpoint held ~300ms', duration >= 250, `${duration.toFixed(1)}ms`);

    // Stop CDP mode; the inline trap pauses again for the external
    // client (proving detach worked).
    await popup.click('#cdp-toggle'); // stop
    await waitFor(async () => !(await cdpState()).active);
    await page.send('Debugger.removeBreakpoint', {
      breakpointId: breakpoint.breakpointId,
    });
    page.clearEvents('Debugger.paused');
    trapPromise = page.evaluate('window.__runInlineTrap()');
    paused = await page.waitEvent('Debugger.paused');
    check('cdp stopped: inline debugger pauses again', paused.reason === 'other');
    await page.send('Debugger.resume');
    await trapPromise;

    const cdpDetections = await popup.evaluate(
      `chrome.runtime.sendMessage({ type: 'aad:getState', origin: ${JSON.stringify(origin)} })`,
    );
    check(
      'detection recorded: cdp-resume',
      (cdpDetections.detections?.['cdp-resume'] || 0) > 0,
      JSON.stringify(cdpDetections.detections),
    );

    // Disable again and confirm the page is back to baseline behavior.
    // Turn off the external debugger first, or the unprotected page's
    // timer trap would pause it on reload.
    await page.send('Debugger.disable');
    console.log('disabling site protection...');
    await popup.click('#enabled');
    console.log('disable clicked');
    await waitFor(() =>
      popup.evaluate(
        `chrome.scripting.getRegisteredContentScripts().then((s) => s.length === 0)`,
      ),
    );
    console.log('scripts unregistered, reloading page...');
    await page.send('Page.reload');
    await waitFor(() => page.evaluate('Boolean(window.__results)'));
    console.log('page reloaded');
    const afterDisable = await page.evaluate(dispatchInputs);
    check('disabled: F12 handler runs again', afterDisable.results.f12HandlerCalled === true);
    check('disabled: console.log overwritten again', afterDisable.results.consoleIntact === false);

    page.close();
    popup.close();
  } catch (error) {
    failures++;
    console.error('E2E ERROR:', error.message);
    console.error('--- chrome log (tail) ---');
    console.error(chromeLog.split('\n').slice(-30).join('\n'));
  } finally {
    chrome.kill('SIGKILL');
    server.close();
    rmSync(workDir, { recursive: true, force: true });
  }

  console.log(failures === 0 ? '\nAll e2e checks passed.' : `\n${failures} e2e check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
