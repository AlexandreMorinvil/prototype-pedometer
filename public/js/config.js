/**
 * Client connection & device identity configuration.
 * Works in desktop browsers, PWAs, Capacitor Android WebView, and Node.js tests.
 */

const KEYS = Object.freeze({
  serverUrl: 'ped.serverUrl',
  apiToken: 'ped.apiToken',
  clientId: 'ped.clientId',
});

const memoryStorage = new Map();

function readStorage(key) {
  try {
    if (typeof localStorage !== 'undefined') {
      return localStorage.getItem(key) ?? '';
    }
  } catch {
    // Fallback to memory storage
  }
  return memoryStorage.get(key) ?? '';
}

function writeStorage(key, value) {
  try {
    if (typeof localStorage !== 'undefined') {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
      return;
    }
  } catch {
    // Fallback to memory storage
  }
  if (value) memoryStorage.set(key, value);
  else memoryStorage.delete(key);
}

export function isCapacitorNative() {
  try {
    return Boolean(typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.());
  } catch {
    return false;
  }
}

export function normalizeServerUrl(raw) {
  const s = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  return `https://${s}`;
}

export function getClientId() {
  let id = readStorage(KEYS.clientId);
  if (!id) {
    id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `ped-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    writeStorage(KEYS.clientId, id);
  }
  return id;
}

export function getConnectionConfig() {
  const savedUrl = readStorage(KEYS.serverUrl);
  const apiToken = readStorage(KEYS.apiToken);
  return {
    serverUrl: normalizeServerUrl(savedUrl),
    apiToken: apiToken.trim(),
    clientId: getClientId(),
    isNative: isCapacitorNative(),
  };
}

export function saveConnectionConfig({ serverUrl, apiToken } = {}) {
  const normalized = normalizeServerUrl(serverUrl);
  writeStorage(KEYS.serverUrl, normalized);

  const token = String(apiToken ?? '').trim();
  writeStorage(KEYS.apiToken, token);

  return getConnectionConfig();
}

/**
 * Resolves the API base URL.
 * - In a normal browser/PWA served by Node: empty string means same-origin.
 * - In Capacitor native WebView: requires an explicitly configured remote serverUrl.
 */
export function resolveBaseUrl(cfg = getConnectionConfig()) {
  if (cfg?.serverUrl) return normalizeServerUrl(cfg.serverUrl);
  if (cfg?.isNative) return null;
  return '';
}
