import { FEATURES, hostPatternOf, normalizeFeatures, originOf } from './shared.js';

const FEATURE_LABELS = {
  input: 'featureInput',
  selection: 'featureSelection',
  console: 'featureConsole',
  code: 'featureCode',
  detect: 'featureDetect',
  worker: 'featureWorker',
};

for (const el of document.querySelectorAll('[data-i18n]')) {
  el.textContent = chrome.i18n.getMessage(el.dataset.i18n) || el.dataset.i18n;
}

const errorEl = document.getElementById('error');
const statusEl = document.getElementById('status');
const siteListEl = document.getElementById('site-list');
const noSitesEl = document.getElementById('no-sites');
const defaultsEl = document.getElementById('defaults');

function showError(message) {
  errorEl.textContent = message || '';
  errorEl.hidden = !message;
}

function showStatus(message) {
  statusEl.textContent = message || '';
  statusEl.hidden = !message;
}

function featureCheckboxes(features, onChange) {
  const container = document.createElement('div');
  container.className = 'features';
  for (const name of FEATURES) {
    const label = document.createElement('label');
    label.className = 'row';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.dataset.feature = name;
    checkbox.checked = Boolean(features[name]);
    checkbox.addEventListener('change', () => {
      const next = {};
      for (const box of container.querySelectorAll('input[data-feature]')) {
        next[box.dataset.feature] = box.checked;
      }
      onChange(normalizeFeatures(next));
    });
    const text = document.createElement('span');
    text.textContent = chrome.i18n.getMessage(FEATURE_LABELS[name]) || name;
    label.append(checkbox, text);
    container.appendChild(label);
  }
  return container;
}

async function render() {
  showError('');
  const state = await chrome.runtime.sendMessage({ type: 'aad:getAll' });
  if (!state?.ok) {
    showError('Failed to load settings.');
    return;
  }

  siteListEl.replaceChildren();
  const origins = Object.keys(state.sites).sort();
  noSitesEl.hidden = origins.length > 0;
  for (const origin of origins) {
    const site = state.sites[origin];
    const card = document.createElement('div');
    card.className = 'site';
    card.dataset.origin = origin;

    const head = document.createElement('div');
    head.className = 'site-head';
    const originEl = document.createElement('span');
    originEl.className = 'site-origin';
    originEl.textContent = origin;
    const removeButton = document.createElement('button');
    removeButton.textContent = chrome.i18n.getMessage('removeSite');
    removeButton.addEventListener('click', async () => {
      const response = await chrome.runtime.sendMessage({
        type: 'aad:setSite',
        origin,
        enabled: false,
        features: normalizeFeatures(site.features),
      });
      if (!response?.ok) {
        showError(response?.error || 'Failed to remove site.');
        return;
      }
      await chrome.permissions
        .remove({ origins: [hostPatternOf(origin)] })
        .catch(() => {});
      render();
    });
    head.append(originEl, removeButton);
    card.appendChild(head);

    card.appendChild(
      featureCheckboxes(normalizeFeatures(site.features), async (features) => {
        const response = await chrome.runtime.sendMessage({
          type: 'aad:setSite',
          origin,
          enabled: true,
          features,
        });
        if (!response?.ok) showError(response?.error || 'Failed to update site.');
      }),
    );
    siteListEl.appendChild(card);
  }

  defaultsEl.replaceChildren(
    featureCheckboxes(state.defaults, async (features) => {
      const response = await chrome.runtime.sendMessage({
        type: 'aad:setDefaults',
        features,
      });
      if (!response?.ok) showError(response?.error || 'Failed to save defaults.');
    }),
  );
}

document.getElementById('export').addEventListener('click', async () => {
  const response = await chrome.runtime.sendMessage({ type: 'aad:exportData' });
  if (!response?.ok) {
    showError(response?.error || 'Export failed.');
    return;
  }
  const blob = new Blob([JSON.stringify(response.data, null, 2)], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'anti-anti-debug-settings.json';
  anchor.click();
  URL.revokeObjectURL(url);
});

const importFileEl = document.getElementById('import-file');
document.getElementById('import').addEventListener('click', () => importFileEl.click());
importFileEl.addEventListener('change', async () => {
  showError('');
  showStatus('');
  const file = importFileEl.files?.[0];
  importFileEl.value = '';
  if (!file) return;
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    showError(chrome.i18n.getMessage('importInvalid'));
    return;
  }
  if (!data || data.app !== 'anti-anti-debug' || typeof data.sites !== 'object') {
    showError(chrome.i18n.getMessage('importInvalid'));
    return;
  }
  // Request host permission for every imported origin in one prompt;
  // origins the user declines are skipped by the service worker.
  const origins = Object.keys(data.sites).filter(
    (origin) => originOf(origin) === origin,
  );
  if (origins.length > 0) {
    await chrome.permissions
      .request({ origins: origins.map(hostPatternOf) })
      .catch(() => false);
  }
  const response = await chrome.runtime.sendMessage({ type: 'aad:importData', data });
  if (!response?.ok) {
    showError(response?.error || 'Import failed.');
    return;
  }
  showStatus(
    chrome.i18n.getMessage('importResult', [
      String(response.imported.length),
      String(response.skipped.length),
    ]),
  );
  render();
});

render();
