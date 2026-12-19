// Service worker: owns per-origin enablement.
//
// The MAIN-world hook is registered only for enabled origins, so the
// registration itself is the on/off switch. Feature flags are passed by
// registering small config/*.js files ahead of hook.js, because a
// MAIN-world script cannot read chrome.storage and an async lookup
// would lose the race against page scripts.

import {
  FEATURES,
  normalizeFeatures,
  registrationIds,
  originOf,
  hostPatternOf,
} from './shared.js';

const SITES_KEY = 'sites';
const DETECTIONS_KEY = 'detections';

async function getSites() {
  const stored = await chrome.storage.local.get(SITES_KEY);
  return stored[SITES_KEY] || {};
}

async function saveSites(sites) {
  await chrome.storage.local.set({ [SITES_KEY]: sites });
}

function scriptsFor(origin, features) {
  const ids = registrationIds(origin);
  const matches = [hostPatternOf(origin)];
  const configFiles = FEATURES.filter((name) => features[name]).map(
    (name) => `src/config/${name}.js`,
  );
  const mainJs = [...configFiles];
  if (features.code) mainJs.push('src/sanitize.js');
  mainJs.push('src/hook.js');
  return [
    {
      id: ids.main,
      matches,
      js: mainJs,
      runAt: 'document_start',
      world: 'MAIN',
      allFrames: true,
      matchOriginAsFallback: true,
      persistAcrossSessions: true,
    },
    {
      id: ids.bridge,
      matches,
      js: ['src/bridge.js'],
      runAt: 'document_start',
      allFrames: true,
      matchOriginAsFallback: true,
      persistAcrossSessions: true,
    },
  ];
}

async function unregister(origin) {
  const ids = registrationIds(origin);
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [ids.main, ids.bridge] });
  } catch {
    // Not registered; nothing to do.
  }
}

async function register(origin, features) {
  await unregister(origin);
  await chrome.scripting.registerContentScripts(scriptsFor(origin, features));
}

// Reconcile persisted registrations with stored sites on startup, in
// case they drifted (extension update, manual changes, ...).
async function reconcile() {
  const sites = await getSites();
  const wanted = new Map();
  for (const [origin, site] of Object.entries(sites)) {
    for (const script of scriptsFor(origin, normalizeFeatures(site.features))) {
      wanted.set(script.id, script);
    }
  }
  let existing = [];
  try {
    existing = await chrome.scripting.getRegisteredContentScripts();
  } catch {
    existing = [];
  }
  const stale = existing
    .filter((script) => script.id.startsWith('aad-') && !wanted.has(script.id))
    .map((script) => script.id);
  if (stale.length > 0) {
    try {
      await chrome.scripting.unregisterContentScripts({ ids: stale });
    } catch {
      // Best effort.
    }
  }
  for (const [origin, site] of Object.entries(sites)) {
    try {
      await register(origin, normalizeFeatures(site.features));
    } catch {
      // Host permission may have been revoked; keep the stored site so
      // re-granting permission restores protection.
    }
  }
}

chrome.runtime.onInstalled.addListener(() => {
  reconcile();
});
chrome.runtime.onStartup.addListener(() => {
  reconcile();
});

async function getDetections() {
  const stored = await chrome.storage.session.get(DETECTIONS_KEY);
  return stored[DETECTIONS_KEY] || {};
}

// Detections arrive in bursts (a page can trip several guards during
// load), so serialize the read-modify-write to avoid lost updates.
let detectionQueue = Promise.resolve();
function recordDetection(origin, kind) {
  detectionQueue = detectionQueue.then(async () => {
    const detections = await getDetections();
    const forOrigin = detections[origin] || {};
    forOrigin[kind] = (forOrigin[kind] || 0) + 1;
    detections[origin] = forOrigin;
    await chrome.storage.session.set({ [DETECTIONS_KEY]: detections });
  });
  return detectionQueue;
}

async function updateBadge(tabId, url) {
  const origin = originOf(url || '');
  let text = '';
  if (origin) {
    const sites = await getSites();
    if (sites[origin]) text = 'ON';
  }
  try {
    await chrome.action.setBadgeText({ tabId, text });
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#1a7f37' });
    }
  } catch {
    // Tab may already be gone.
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === 'complete') {
    updateBadge(tabId, tab.url);
  }
});
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    updateBadge(tabId, tab.url);
  } catch {
    // Tab may already be gone.
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      if (message.type === 'aad:detect') {
        const origin = originOf(sender.tab?.url || sender.url || '');
        if (origin && typeof message.kind === 'string') {
          await recordDetection(origin, message.kind);
        }
        sendResponse({ ok: true });
        return;
      }

      if (message.type === 'aad:getState') {
        const sites = await getSites();
        const detections = await getDetections();
        const site = sites[message.origin] || null;
        sendResponse({
          ok: true,
          enabled: Boolean(site),
          features: normalizeFeatures(site?.features),
          detections: detections[message.origin] || {},
        });
        return;
      }

      if (message.type === 'aad:setSite') {
        const { origin, enabled } = message;
        const features = normalizeFeatures(message.features);
        const sites = await getSites();
        if (enabled) {
          // Throws if host permission for the origin was not granted;
          // the popup requests it before sending this message.
          await register(origin, features);
          sites[origin] = { features, updatedAt: Date.now() };
        } else {
          await unregister(origin);
          delete sites[origin];
        }
        await saveSites(sites);
        if (typeof message.tabId === 'number') {
          const tabs = await chrome.tabs.query({});
          for (const tab of tabs) {
            if (originOf(tab.url || '') === origin) updateBadge(tab.id, tab.url);
          }
        }
        sendResponse({ ok: true });
        return;
      }

      if (message.type === 'aad:clearDetections') {
        await detectionQueue;
        const detections = await getDetections();
        delete detections[message.origin];
        await chrome.storage.session.set({ [DETECTIONS_KEY]: detections });
        sendResponse({ ok: true });
        return;
      }

      sendResponse({ ok: false, error: 'unknown message' });
    } catch (error) {
      sendResponse({ ok: false, error: String(error?.message || error) });
    }
  })();
  return true; // async sendResponse
});
