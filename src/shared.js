// Shared constants and helpers for the service worker and the popup.

export const FEATURES = ['input', 'selection', 'console', 'code', 'detect', 'worker'];

export const DEFAULT_FEATURES = {
  input: true,
  selection: false,
  console: true,
  code: true,
  detect: true,
  worker: true,
};

// Built-in feature presets, applied from the popup / options page.
export const PRESETS = {
  standard: { ...DEFAULT_FEATURES },
  full: {
    input: true,
    selection: true,
    console: true,
    code: true,
    detect: true,
    worker: true,
  },
  minimal: {
    input: true,
    selection: false,
    console: true,
    code: false,
    detect: false,
    worker: false,
  },
};

export function normalizeFeatures(features) {
  const out = { ...DEFAULT_FEATURES };
  if (features && typeof features === 'object') {
    for (const name of FEATURES) {
      if (typeof features[name] === 'boolean') out[name] = features[name];
    }
  }
  return out;
}

// FNV-1a hash, used to derive a stable registration id from an origin.
export function originHash(origin) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < origin.length; i++) {
    hash ^= origin.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

export function registrationIds(origin) {
  const hash = originHash(origin);
  return { main: `aad-main-${hash}`, bridge: `aad-bridge-${hash}` };
}

// Only http/https origins can be protected. Returns null otherwise.
export function originOf(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function hostPatternOf(origin) {
  return `${origin}/*`;
}
