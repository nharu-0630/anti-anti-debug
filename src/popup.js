import { FEATURES, PRESETS, hostPatternOf, originOf } from './shared.js';

const DETECTION_LABELS = {
  'protected-input': 'detectProtectedInput',
  contextmenu: 'detectContextmenu',
  'selection-block': 'detectSelectionBlock',
  'console-tamper': 'detectConsoleTamper',
  'console-clear': 'detectConsoleClear',
  'function-debugger': 'detectFunctionDebugger',
  'eval-debugger': 'detectEvalDebugger',
  'timer-debugger': 'detectTimerDebugger',
  'code-tamper': 'detectCodeTamper',
  'console-probe': 'detectConsoleProbe',
  'iframe-realm': 'detectIframeRealm',
  'cdp-resume': 'detectCdpResume',
  'worker-debugger': 'detectWorkerDebugger',
};

for (const el of document.querySelectorAll('[data-i18n]')) {
  el.textContent = chrome.i18n.getMessage(el.dataset.i18n) || el.dataset.i18n;
}

const enabledEl = document.getElementById('enabled');
const featuresEl = document.getElementById('features');
const originEl = document.getElementById('origin');
const errorEl = document.getElementById('error');
const detectionListEl = document.getElementById('detection-list');
const noDetectionsEl = document.getElementById('no-detections');

let tabId = null;
let origin = null;

function currentFeatures() {
  const features = {};
  for (const name of FEATURES) {
    features[name] = document.querySelector(`[data-feature="${name}"]`).checked;
  }
  return features;
}

function renderDetections(detections) {
  detectionListEl.replaceChildren();
  const entries = Object.entries(detections || {});
  noDetectionsEl.hidden = entries.length > 0;
  for (const [kind, count] of entries) {
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = chrome.i18n.getMessage(DETECTION_LABELS[kind] || '') || kind;
    const value = document.createElement('span');
    value.textContent = String(count);
    li.append(label, value);
    detectionListEl.appendChild(li);
  }
}

function showError(message) {
  errorEl.textContent = message || '';
  errorEl.hidden = !message;
}

async function apply() {
  showError('');
  const enabled = enabledEl.checked;
  if (enabled) {
    // Optional host permission, requested per origin from this user
    // gesture so the extension holds no broad host access by default.
    const granted = await chrome.permissions.request({
      origins: [hostPatternOf(origin)],
    });
    if (!granted) {
      enabledEl.checked = false;
      featuresEl.disabled = true;
      showError(chrome.i18n.getMessage('permissionDenied'));
      return;
    }
  }
  const response = await chrome.runtime.sendMessage({
    type: 'aad:setSite',
    origin,
    enabled,
    features: currentFeatures(),
    tabId,
  });
  if (!response?.ok) {
    showError(response?.error || 'Failed to update site settings.');
    return;
  }
  featuresEl.disabled = !enabled;
  if (!enabled) {
    // Give the host permission back when protection is turned off.
    await chrome.permissions.remove({ origins: [hostPatternOf(origin)] }).catch(() => {});
  }
}

async function init() {
  // Query parameters allow opening the popup as a full page for a
  // specific origin (used by the e2e test).
  const params = new URLSearchParams(location.search);
  if (params.get('origin')) {
    origin = params.get('origin');
    tabId = params.get('tabId') ? Number(params.get('tabId')) : null;
  } else {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab?.id ?? null;
    origin = originOf(tab?.url || '');
  }

  if (!origin) {
    document.getElementById('unsupported').hidden = false;
    document.getElementById('controls').hidden = true;
    return;
  }
  originEl.textContent = origin;

  const state = await chrome.runtime.sendMessage({ type: 'aad:getState', origin });
  enabledEl.checked = Boolean(state?.enabled);
  for (const name of FEATURES) {
    document.querySelector(`[data-feature="${name}"]`).checked =
      state?.features?.[name] ?? true;
  }
  featuresEl.disabled = !enabledEl.checked;
  renderDetections(state?.detections);

  enabledEl.addEventListener('change', apply);
  for (const name of FEATURES) {
    document
      .querySelector(`[data-feature="${name}"]`)
      .addEventListener('change', () => {
        if (enabledEl.checked) apply();
      });
  }
  for (const button of document.querySelectorAll('[data-preset]')) {
    button.addEventListener('click', () => {
      const preset = PRESETS[button.dataset.preset];
      if (!preset) return;
      for (const name of FEATURES) {
        document.querySelector(`[data-feature="${name}"]`).checked = preset[name];
      }
      if (enabledEl.checked) apply();
    });
  }
  document.getElementById('open-options').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });
  document.getElementById('reload').addEventListener('click', async () => {
    if (typeof tabId === 'number') {
      await chrome.tabs.reload(tabId);
      window.close();
    }
  });
  document.getElementById('clear-detections').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'aad:clearDetections', origin });
    renderDetections({});
  });

  // CDP mode is per-tab and independent of site enablement.
  const cdpToggle = document.getElementById('cdp-toggle');
  const cdpStatus = document.getElementById('cdp-status');
  let cdpActive = false;
  const renderCdp = () => {
    cdpStatus.hidden = !cdpActive;
    cdpToggle.textContent = chrome.i18n.getMessage(cdpActive ? 'cdpStop' : 'cdpStart');
  };
  if (typeof tabId === 'number') {
    const cdpState = await chrome.runtime.sendMessage({ type: 'aad:cdpState', tabId });
    cdpActive = Boolean(cdpState?.active);
  } else {
    cdpToggle.disabled = true;
  }
  renderCdp();
  cdpToggle.addEventListener('click', async () => {
    showError('');
    if (typeof tabId !== 'number') return;
    const response = cdpActive
      ? await chrome.runtime.sendMessage({ type: 'aad:cdpStop', tabId })
      : await chrome.runtime.sendMessage({
          type: 'aad:cdpStart',
          tabId,
          origin,
        });
    if (!response?.ok) {
      showError(response?.error || 'CDP mode failed.');
      return;
    }
    cdpActive = !cdpActive;
    renderCdp();
  });
}

init();
