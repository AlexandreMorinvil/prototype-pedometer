/**
 * Offline-first store + bidirectional sync engine (IndexedDB outbox push,
 * delta pull, optimistic local updates, and live SSE listener).
 */
import { normalizeDayEntry } from '../shared/pedometer-calendar.js';
import { getConnectionConfig, resolveBaseUrl, saveConnectionConfig } from './config.js';
import {
  apiRequest,
  checkHealth,
  importCsv,
  importDocument,
  openEventStream,
  postSync,
} from './api.js';
import { openLocalDb } from './db.js';

function genId() {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `mut-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function deepClone(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}

/**
 * Computes a field-level patch between `oldEntry` and `nextEntry`.
 * Removed keys are encoded as `null` so the server clears them cleanly.
 */
export function diffEntryPatch(oldEntry, nextEntry) {
  const prev = oldEntry || {};
  const next = nextEntry || {};
  const fields = {};
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const k of keys) {
    const hasNext = k in next && next[k] !== undefined && next[k] !== '';
    const hasPrev = k in prev && prev[k] !== undefined && prev[k] !== '';
    if (!hasNext && hasPrev) {
      fields[k] = null;
    } else if (hasNext && JSON.stringify(prev[k]) !== JSON.stringify(next[k])) {
      fields[k] = next[k];
    }
  }
  return Object.keys(fields).length ? fields : null;
}

/**
 * Applies a single local mutation optimistically onto a mutable `{ entries, settings }` doc.
 */
export function applyMutationToDoc(doc, mutation) {
  if (mutation.type === 'entry.patch') {
    const cur = { ...(doc.entries[mutation.dateKey] || {}) };
    for (const [k, v] of Object.entries(mutation.fields || {})) {
      if (v === null || v === undefined || v === '') delete cur[k];
      else cur[k] = deepClone(v);
    }
    if (Array.isArray(cur.hourlySteps) || Array.isArray(cur.hourlyDurationMs)) {
      const normalized = normalizeDayEntry(cur);
      doc.entries[mutation.dateKey] = { ...cur, ...normalized };
    } else if (Object.keys(cur).length) {
      doc.entries[mutation.dateKey] = cur;
    } else {
      delete doc.entries[mutation.dateKey];
    }
  } else if (mutation.type === 'entry.delete') {
    delete doc.entries[mutation.dateKey];
  } else if (mutation.type === 'settings.patch') {
    for (const [section, incoming] of Object.entries(mutation.sections || {})) {
      if (incoming && typeof incoming === 'object' && !Array.isArray(incoming)) {
        const base = doc.settings[section] && typeof doc.settings[section] === 'object' && !Array.isArray(doc.settings[section])
          ? { ...doc.settings[section] }
          : {};
        for (const [k, v] of Object.entries(incoming)) {
          if (v === null || v === undefined) delete base[k];
          else base[k] = deepClone(v);
        }
        doc.settings[section] = base;
      } else {
        doc.settings[section] = deepClone(incoming);
      }
    }
  }
}

export function mapStatusToPill(status, pendingCount = 0) {
  switch (status) {
    case 'synced':
      return pendingCount > 0
        ? { pillClass: 'sync-warn', label: `Pending (${pendingCount})` }
        : { pillClass: 'sync-ok', label: 'Synced' };
    case 'syncing':
      return { pillClass: 'sync-syncing', label: 'Syncing…' };
    case 'offline':
      return { pillClass: 'sync-offline', label: pendingCount > 0 ? `Offline (${pendingCount})` : 'Offline' };
    case 'unconfigured':
      return { pillClass: 'sync-warn', label: 'Local only' };
    case 'auth-required':
      return { pillClass: 'sync-err', label: 'Auth needed' };
    case 'error':
      return { pillClass: 'sync-err', label: 'Sync error' };
    default:
      return { pillClass: 'sync-offline', label: 'Ready' };
  }
}

export function createSyncStore(options = {}) {
  const customDb = options.db || null;
  const memoryOnly = Boolean(options.memoryOnly);
  const enableSse = options.enableSse !== false;
  const syncDebounceMs = Number.isFinite(options.syncDebounceMs) ? options.syncDebounceMs : 80;
  let configOverride = options.config || null;

  let db = null;
  let baseDoc = { entries: {}, settings: {} };
  let viewDoc = { version: 1, rev: 0, updatedAt: null, entries: {}, settings: {} };
  let outbox = [];
  let lastSyncedRev = 0;
  let lastSyncedAt = null;
  let status = 'idle'; // idle | syncing | synced | offline | auth-required | unconfigured | error
  let lastError = null;

  let syncing = false;
  let syncAgain = false;
  let syncTimer = null;
  let retryTimer = null;
  let retryMs = 2000;

  let sseAbort = null;
  let sseReconnectTimer = null;
  let sseRetryMs = 1500;
  let destroyed = false;

  const statusListeners = new Set();
  const remoteChangeListeners = new Set();

  function activeConfig() {
    if (configOverride) {
      return { ...getConnectionConfig(), ...configOverride };
    }
    return getConnectionConfig();
  }

  function rebuildViewDoc() {
    const next = {
      version: 1,
      rev: lastSyncedRev,
      updatedAt: lastSyncedAt,
      entries: deepClone(baseDoc.entries),
      settings: deepClone(baseDoc.settings),
    };
    for (const m of outbox) {
      applyMutationToDoc(next, m);
    }
    viewDoc = next;
  }

  function getStatus() {
    const pill = mapStatusToPill(status, outbox.length);
    return {
      status,
      pillClass: pill.pillClass,
      label: pill.label,
      pendingCount: outbox.length,
      lastSyncedRev,
      lastSyncedAt,
      lastError,
      online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    };
  }

  function emitStatus() {
    const snapshot = getStatus();
    for (const fn of statusListeners) fn(snapshot);
  }

  function emitRemoteChange() {
    for (const fn of remoteChangeListeners) fn(viewDoc);
  }

  function setStatus(nextStatus, errMsg = null) {
    status = nextStatus;
    lastError = errMsg;
    emitStatus();
  }

  function scheduleSync(delayMs = syncDebounceMs) {
    if (destroyed) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { syncNow(); }, delayMs);
  }

  function scheduleRetry() {
    if (destroyed) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      syncNow();
    }, retryMs);
    retryMs = Math.min(60_000, retryMs * 2);
  }

  async function syncNow() {
    if (!db || destroyed) return false;
    const cfg = activeConfig();
    if (resolveBaseUrl(cfg) === null) {
      setStatus('unconfigured', 'Set your server URL in Settings → Data & Multi-Device Sync');
      return false;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setStatus('offline');
      return false;
    }
    if (syncing) {
      syncAgain = true;
      return false;
    }

    syncing = true;
    clearTimeout(retryTimer);
    setStatus('syncing');

    const batch = [...outbox];
    const previousRev = lastSyncedRev;

    try {
      const res = await postSync(
        {
          clientId: cfg.clientId,
          lastSyncedRev,
          mutations: batch.map(({ createdAt, ...m }) => m),
        },
        cfg,
      );

      const appliedIds = res.appliedMutationIds || [];
      const syncedAt = new Date().toISOString();

      await db.applySyncResult({
        appliedMutationIds: appliedIds,
        changes: res.changes,
        serverRev: res.serverRev,
        syncedAt,
      });

      const appliedSet = new Set(appliedIds);
      outbox = outbox.filter((m) => !appliedSet.has(m.id));

      const entryChanges = res.changes?.entries || [];
      const settingChanges = res.changes?.settings || [];
      for (const e of entryChanges) {
        if (e.deletedAt || !e.data || Object.keys(e.data).length === 0) {
          delete baseDoc.entries[e.dateKey];
        } else {
          baseDoc.entries[e.dateKey] = e.data;
        }
      }
      for (const s of settingChanges) {
        baseDoc.settings[s.section] = s.value;
      }

      lastSyncedRev = res.serverRev;
      lastSyncedAt = syncedAt;
      retryMs = 2000;

      rebuildViewDoc();
      setStatus('synced');

      const receivedRemoteData = (entryChanges.length > 0 || settingChanges.length > 0)
        && (res.serverRev > previousRev || batch.length === 0);
      if (receivedRemoteData) {
        emitRemoteChange();
      }

      return true;
    } catch (err) {
      if (err.code === 'AUTH' || err.status === 401) {
        setStatus('auth-required', 'Invalid or missing API token');
      } else if (err.code === 'UNCONFIGURED') {
        setStatus('unconfigured', 'Server URL not configured');
      } else if (err.code === 'NETWORK' || err.status === 0) {
        setStatus('offline', err.message);
        scheduleRetry();
      } else {
        setStatus('error', err.message);
        scheduleRetry();
      }
      return false;
    } finally {
      syncing = false;
      if (syncAgain && !destroyed) {
        syncAgain = false;
        scheduleSync(50);
      }
    }
  }

  function stopLiveEvents() {
    clearTimeout(sseReconnectTimer);
    if (sseAbort) {
      sseAbort.abort();
      sseAbort = null;
    }
  }

  function scheduleSseReconnect() {
    if (destroyed || !enableSse) return;
    clearTimeout(sseReconnectTimer);
    sseReconnectTimer = setTimeout(() => {
      startLiveEvents();
    }, sseRetryMs);
    sseRetryMs = Math.min(30_000, sseRetryMs * 2);
  }

  function startLiveEvents() {
    if (!enableSse || destroyed) return;
    stopLiveEvents();
    const cfg = activeConfig();
    if (resolveBaseUrl(cfg) === null) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

    const ac = new AbortController();
    sseAbort = ac;

    openEventStream({
      signal: ac.signal,
      config: cfg,
      onOpen() {
        sseRetryMs = 1500;
      },
      onEvent(eventName, data) {
        if (eventName === 'ready' && data?.rev > lastSyncedRev) {
          scheduleSync(20);
        } else if (eventName === 'sync' && data?.rev > lastSyncedRev) {
          if (data.sourceClientId !== cfg.clientId) {
            scheduleSync(20);
          }
        }
      },
    }).then(() => {
      if (ac.signal.aborted || destroyed) return;
      scheduleSseReconnect();
    }).catch((err) => {
      if (ac.signal.aborted || destroyed) return;
      if (err.code === 'AUTH' || err.status === 401 || err.code === 'UNCONFIGURED') return;
      scheduleSseReconnect();
    });
  }

  let onlineHandler = null;
  let offlineHandler = null;
  let visibilityHandler = null;

  async function init() {
    db = customDb || await openLocalDb({ memoryOnly });
    const snap = await db.loadSnapshot();
    baseDoc = { entries: snap.entries, settings: snap.settings };
    outbox = snap.outbox;
    lastSyncedRev = snap.lastSyncedRev;
    lastSyncedAt = snap.lastSyncedAt;
    rebuildViewDoc();

    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      onlineHandler = () => {
        retryMs = 2000;
        syncNow();
        startLiveEvents();
      };
      offlineHandler = () => {
        stopLiveEvents();
        setStatus('offline');
      };
      visibilityHandler = () => {
        if (document.visibilityState === 'visible') {
          syncNow();
          if (!sseAbort) startLiveEvents();
        }
      };
      window.addEventListener('online', onlineHandler);
      window.addEventListener('offline', offlineHandler);
      document.addEventListener('visibilitychange', visibilityHandler);
    }

    const cfg = activeConfig();
    if (resolveBaseUrl(cfg) !== null) {
      await syncNow();
      startLiveEvents();
    } else {
      setStatus('unconfigured');
    }

    return viewDoc;
  }

  async function persistOptimisticLocal(mutation) {
    if (!db) return;
    if (mutation.type === 'entry.patch') {
      const next = viewDoc.entries[mutation.dateKey];
      if (next) await db.putLocalEntry(mutation.dateKey, next);
      else await db.deleteLocalEntry(mutation.dateKey);
    } else if (mutation.type === 'entry.delete') {
      await db.deleteLocalEntry(mutation.dateKey);
    } else if (mutation.type === 'settings.patch') {
      for (const section of Object.keys(mutation.sections || {})) {
        if (viewDoc.settings[section] !== undefined) {
          await db.putLocalSetting(section, viewDoc.settings[section]);
        }
      }
    }
  }

  async function enqueue(mutation, { immediateSync = true } = {}) {
    const full = {
      id: genId(),
      createdAt: Date.now(),
      clientUpdatedAt: new Date().toISOString(),
      ...mutation,
    };
    outbox.push(full);
    await db.saveOutboxMutation(full);
    rebuildViewDoc();
    await persistOptimisticLocal(full);
    emitStatus();
    if (immediateSync) scheduleSync(syncDebounceMs);
    return full;
  }

  async function commitEntry(dateKey, entryData, { immediateSync = true } = {}) {
    const normalized = normalizeDayEntry(entryData || {});
    const prevEntry = viewDoc.entries[dateKey];
    const fields = diffEntryPatch(prevEntry, normalized);
    if (!fields) return 0;
    await enqueue({ type: 'entry.patch', dateKey, fields }, { immediateSync });
    return 1;
  }

  async function deleteEntry(dateKey, { immediateSync = true } = {}) {
    await enqueue({ type: 'entry.delete', dateKey }, { immediateSync });
    return 1;
  }

  async function commitEntries(updatedEntriesByKey, { immediateSync = true } = {}) {
    let count = 0;
    for (const [dateKey, nextEntry] of Object.entries(updatedEntriesByKey || {})) {
      if (nextEntry === null) {
        await enqueue({ type: 'entry.delete', dateKey }, { immediateSync: false });
        count += 1;
        continue;
      }
      const normalized = normalizeDayEntry(nextEntry || {});
      const prevEntry = viewDoc.entries[dateKey];
      const fields = diffEntryPatch(prevEntry, normalized);
      if (!fields) continue;
      await enqueue({ type: 'entry.patch', dateKey, fields }, { immediateSync: false });
      count += 1;
    }
    if (count > 0 && immediateSync) scheduleSync(syncDebounceMs);
    return count;
  }

  async function commitSettings(sectionsPatch, { immediateSync = true } = {}) {
    await enqueue({ type: 'settings.patch', sections: sectionsPatch }, { immediateSync });
  }

  async function importBackup(doc, { mode = 'merge', importSettings = true } = {}) {
    const cfg = activeConfig();
    const canCallServer = resolveBaseUrl(cfg) !== null
      && (typeof navigator === 'undefined' || navigator.onLine !== false);

    if (canCallServer) {
      try {
        if (outbox.length) await syncNow();
        await importDocument(doc, { mode, importSettings, config: cfg });
        await syncNow();
        return { mode: 'server' };
      } catch (err) {
        if (err.code === 'AUTH' || err.status === 401) throw err;
      }
    }

    for (const [dateKey, entryData] of Object.entries(doc.entries || {})) {
      if (entryData && typeof entryData === 'object') {
        const normalized = normalizeDayEntry(entryData);
        await enqueue({ type: 'entry.patch', dateKey, fields: normalized }, { immediateSync: false });
      }
    }
    if (importSettings && doc.settings && typeof doc.settings === 'object') {
      await enqueue({ type: 'settings.patch', sections: doc.settings }, { immediateSync: false });
    }
    scheduleSync(syncDebounceMs);
    return { mode: 'offline-queued' };
  }

  async function importCsvBackup(csvText) {
    const cfg = activeConfig();
    const canCallServer = resolveBaseUrl(cfg) !== null
      && (typeof navigator === 'undefined' || navigator.onLine !== false);
    if (canCallServer) {
      try {
        if (outbox.length) await syncNow();
        const res = await importCsv(csvText, cfg);
        await syncNow();
        return { mode: 'server', ...res };
      } catch (err) {
        if (err.code === 'AUTH' || err.status === 401) throw err;
      }
    }
    return { mode: 'offline-local' };
  }

  async function updateConnection({ serverUrl, apiToken }) {
    const prev = activeConfig();
    const next = saveConnectionConfig({ serverUrl, apiToken });
    if (configOverride) {
      configOverride = { ...configOverride, serverUrl: next.serverUrl, apiToken: next.apiToken };
    }
    const serverChanged = prev.serverUrl !== next.serverUrl;

    stopLiveEvents();
    if (serverChanged && db) {
      await db.clearCacheAndCursor();
      baseDoc = { entries: {}, settings: {} };
      lastSyncedRev = 0;
      lastSyncedAt = null;
      rebuildViewDoc();
    }

    if (resolveBaseUrl(activeConfig()) === null) {
      setStatus('unconfigured');
      return { ok: false, reason: 'unconfigured', status: getStatus() };
    }

    const ok = await syncNow();
    if (ok) startLiveEvents();
    return { ok, status: getStatus() };
  }

  function destroy() {
    destroyed = true;
    stopLiveEvents();
    clearTimeout(syncTimer);
    clearTimeout(retryTimer);
    if (typeof window !== 'undefined' && onlineHandler) {
      window.removeEventListener('online', onlineHandler);
      window.removeEventListener('offline', offlineHandler);
    }
    if (typeof document !== 'undefined' && visibilityHandler) {
      document.removeEventListener('visibilitychange', visibilityHandler);
    }
  }

  return {
    init,
    get doc() { return viewDoc; },
    getStatus,
    syncNow,
    commitEntry,
    deleteEntry,
    commitEntries,
    commitSettings,
    importBackup,
    importCsvBackup,
    updateConnection,
    testConnection(override) {
      return checkHealth(override || activeConfig());
    },
    getConnectionConfig: activeConfig,
    apiRequest,
    onStatus(fn) {
      statusListeners.add(fn);
      return () => statusListeners.delete(fn);
    },
    onRemoteChange(fn) {
      remoteChangeListeners.add(fn);
      return () => remoteChangeListeners.delete(fn);
    },
    destroy,
  };
}
