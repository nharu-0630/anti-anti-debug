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
const DEFAULTS_KEY = 'defaultFeatures';

async function getSites() {
  const stored = await chrome.storage.local.get(SITES_KEY);
  return stored[SITES_KEY] || {};
}

async function saveSites(sites) {
  await chrome.storage.local.set({ [SITES_KEY]: sites });
}

async function getDefaults() {
  const stored = await chrome.storage.local.get(DEFAULTS_KEY);
  return normalizeFeatures(stored[DEFAULTS_KEY]);
}

function scriptsFor(origin, features) {
  const ids = registrationIds(origin);
  const matches = [hostPatternOf(origin)];
  const configFiles = FEATURES.filter((name) => features[name]).map(
    (name) => `src/config/${name}.js`,
  );
  const mainJs = [...configFiles];
  if (features.code || features.worker) mainJs.push('src/sanitize.js');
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

// If the user revokes a site's host permission from Chrome's UI, drop
// the site so stored state matches reality. Re-granting reconciles.
chrome.permissions.onRemoved.addListener(async (permissions) => {
  const removedOrigins = permissions.origins || [];
  if (removedOrigins.length === 0) return;
  const sites = await getSites();
  let changed = false;
  for (const origin of Object.keys(sites)) {
    if (removedOrigins.includes(hostPatternOf(origin))) {
      await unregister(origin);
      delete sites[origin];
      changed = true;
    }
  }
  if (changed) await saveSites(sites);
});
chrome.permissions.onAdded.addListener(() => {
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

// --- CDP mode ---
// Inline/external-script `debugger` statements and direct eval cannot
// be rewritten from a content script. CDP mode attaches to the tab via
// chrome.debugger (Chrome shows a "debugging" banner while attached)
// and auto-resumes pauses caused by `debugger` statements, while
// preserving the user's own breakpoints.
//
// PoC finding (2026-12-19, Chrome for Testing 159): the alternatives
// Debugger.setSkipAllPauses and Debugger.setBlackboxPatterns only
// affect this extension's own debugger session; a pause in DevTools
// (a separate client) still happens. With DevTools closed a
// `debugger` statement does not pause at all, so those modes are
// useless and were dropped. Auto-resume measured ~7ms per trap,
// well under typical timing-detection thresholds (~100ms).
const cdpSessions = new Map(); // tabId -> { origin, scripts, sourceCache, children }
// Child targets: flat sessions (Chrome 125+) let the tab session
// auto-attach to related targets the content script cannot reach:
// out-of-process / sandboxed iframes, dedicated/shared workers and the
// page's service worker. Each child gets its own Debugger.enable and
// the same source-verified auto-resume.
async function cdpEnableTarget(tabId, sessionId) {
  const target = sessionId ? { tabId, sessionId } : { tabId };
  await chrome.debugger.sendCommand(target, 'Debugger.enable');
  // Recurse: nested OOPIFs / nested workers are only visible from
  // their parent target's session.
  try {
    await chrome.debugger.sendCommand(target, 'Target.setAutoAttach', {
      autoAttach: true,
      // Hold new child targets until Debugger.enable lands on them,
      // so a trap in their first script cannot pause in DevTools
      // before this session is ready. Released in the
      // attachedToTarget handler below.
      waitForDebuggerOnStart: true,
      flatten: true,
    });
  } catch {
    // Some target types do not support auto-attach; Debugger.enable
    // on the target itself is the essential part.
  }
}

async function cdpStart(tabId, origin) {
  await cdpStop(tabId);
  await chrome.debugger.attach({ tabId }, '1.3');
  // Register the session before Debugger.enable so the scriptParsed
  // replay for already-loaded scripts is captured.
  cdpSessions.set(tabId, {
    origin,
    scripts: new Map(),
    sourceCache: new Map(),
    children: new Map(), // sessionId -> { type, url, scripts, sourceCache }
  });
  try {
    await cdpEnableTarget(tabId, null);
  } catch (error) {
    cdpSessions.delete(tabId);
    try {
      await chrome.debugger.detach({ tabId });
    } catch {
      // Already detached.
    }
    throw error;
  }
}

async function cdpStop(tabId) {
  if (!cdpSessions.has(tabId)) return;
  cdpSessions.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Already detached (tab closed, DevTools took over, ...).
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (typeof source.tabId !== 'number') return;
  const session = cdpSessions.get(source.tabId);
  if (!session) return;
  if (method === 'Target.attachedToTarget') {
    const child = {
      type: params.targetInfo?.type || '',
      url: params.targetInfo?.url || '',
      scripts: new Map(),
      sourceCache: new Map(),
    };
    session.children.set(params.sessionId, child);
    (async () => {
      try {
        await cdpEnableTarget(source.tabId, params.sessionId);
      } finally {
        // Always release a target held by waitForDebuggerOnStart,
        // even if enabling failed, so the page never hangs.
        await chrome.debugger
          .sendCommand(
            { tabId: source.tabId, sessionId: params.sessionId },
            'Runtime.runIfWaitingForDebugger',
          )
          .catch(() => {});
      }
    })().catch(() => {});
    return;
  }
  if (method === 'Target.detachedFromTarget') {
    session.children.delete(params.sessionId);
    return;
  }
  // Events from a child target carry its sessionId in the source.
  const context = source.sessionId
    ? session.children.get(source.sessionId)
    : session;
  if (!context) return;
  const target = source.sessionId
    ? { tabId: source.tabId, sessionId: source.sessionId }
    : { tabId: source.tabId };
  if (method === 'Debugger.scriptParsed') {
    // Remember each script's start line so pause locations in inline
    // scripts can be mapped into the script source.
    context.scripts.set(params.scriptId, params.startLine || 0);
    return;
  }
  if (method !== 'Debugger.paused') return;
  if (params.hitBreakpoints && params.hitBreakpoints.length > 0) return;
  if (params.reason === 'exception' || params.reason === 'promiseRejection') return;
  // Breakpoints set by another client (DevTools) are not visible in
  // this session's hitBreakpoints, so verify the pause location is
  // actually a `debugger` statement before resuming. A user breakpoint
  // on the very same line as a `debugger` statement is indistinguishable
  // and will be resumed; breakpoints on other lines are preserved.
  (async () => {
    const location = params.callFrames?.[0]?.location;
    if (location?.scriptId) {
      try {
        let lines = context.sourceCache.get(location.scriptId);
        if (!lines) {
          const { scriptSource } = await chrome.debugger.sendCommand(
            target,
            'Debugger.getScriptSource',
            { scriptId: location.scriptId },
          );
          lines = scriptSource.split('\n');
          context.sourceCache.set(location.scriptId, lines);
        }
        const startLine = context.scripts.get(location.scriptId) || 0;
        const line = lines[location.lineNumber - startLine] || '';
        if (!/(^|[;{}])\s*debugger\b/.test(line)) return;
      } catch {
        // Source unavailable; fall through and resume.
      }
    }
    await chrome.debugger.sendCommand(target, 'Debugger.resume');
    await recordDetection(session.origin, 'cdp-resume');
  })().catch(() => {});
});

chrome.debugger.onDetach.addListener((source) => {
  if (typeof source.tabId === 'number') cdpSessions.delete(source.tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  cdpSessions.delete(tabId);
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
          features: site ? normalizeFeatures(site.features) : await getDefaults(),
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

      if (message.type === 'aad:cdpStart') {
        await cdpStart(message.tabId, message.origin);
        sendResponse({ ok: true });
        return;
      }

      if (message.type === 'aad:cdpStop') {
        await cdpStop(message.tabId);
        sendResponse({ ok: true });
        return;
      }

      if (message.type === 'aad:cdpState') {
        const session = cdpSessions.get(message.tabId);
        sendResponse({
          ok: true,
          active: Boolean(session),
          children: session
            ? [...session.children.values()].map(({ type, url }) => ({ type, url }))
            : [],
        });
        return;
      }

      if (message.type === 'aad:getAll') {
        sendResponse({
          ok: true,
          sites: await getSites(),
          defaults: await getDefaults(),
        });
        return;
      }

      if (message.type === 'aad:setDefaults') {
        const defaults = normalizeFeatures(message.features);
        await chrome.storage.local.set({ [DEFAULTS_KEY]: defaults });
        sendResponse({ ok: true, defaults });
        return;
      }

      if (message.type === 'aad:exportData') {
        sendResponse({
          ok: true,
          data: {
            app: 'anti-anti-debug',
            version: 1,
            exportedAt: new Date().toISOString(),
            defaults: await getDefaults(),
            sites: await getSites(),
          },
        });
        return;
      }

      if (message.type === 'aad:importData') {
        const data = message.data || {};
        if (data.defaults) {
          await chrome.storage.local.set({
            [DEFAULTS_KEY]: normalizeFeatures(data.defaults),
          });
        }
        const sites = await getSites();
        const imported = [];
        const skipped = [];
        for (const [origin, site] of Object.entries(data.sites || {})) {
          if (!originOf(origin) || originOf(origin) !== origin) {
            skipped.push(origin);
            continue;
          }
          const features = normalizeFeatures(site?.features);
          try {
            // Throws when host permission for the origin is missing;
            // the options page requests it before importing.
            await register(origin, features);
            sites[origin] = { features, updatedAt: Date.now() };
            imported.push(origin);
          } catch {
            skipped.push(origin);
          }
        }
        await saveSites(sites);
        sendResponse({ ok: true, imported, skipped });
        return;
      }

      sendResponse({ ok: false, error: 'unknown message' });
    } catch (error) {
      sendResponse({ ok: false, error: String(error?.message || error) });
    }
  })();
  return true; // async sendResponse
});
