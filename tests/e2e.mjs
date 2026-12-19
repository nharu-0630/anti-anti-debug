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
    this.ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
      }
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    const result = new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    this.ws.send(JSON.stringify({ id, method, params }));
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
  const server = createServer((req, res) => {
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
    ]) {
      check(`detection recorded: ${kind}`, (detections[kind] || 0) > 0);
    }

    // Disable again and confirm the page is back to baseline behavior.
    await popup.click('#enabled');
    await waitFor(() =>
      popup.evaluate(
        `chrome.scripting.getRegisteredContentScripts().then((s) => s.length === 0)`,
      ),
    );
    await page.send('Page.reload');
    await waitFor(() => page.evaluate('Boolean(window.__results)'));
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
