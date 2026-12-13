/**
 * Offline-first store + bidirectional sync engine (IndexedDB outbox push,
 * delta pull, optimistic local updates, and live SSE listener).
 */
import { emptyHourlyArray, normalizeDayEntry } from '../shared/pedometer-calendar.js';
import { mergeMinuteBuckets, sanitizeMinuteBuckets } from '../shared/pedometer-precision.js';
import { decodeCompactTrack, encodeCompactTrack } from '../shared/pedometer-geo.js';
import { getConnectionConfig, resolveBaseUrl, saveConnectionConfig } from './config.js';
import {
  apiRequest,
  checkHealth,
  getPrecisionDay,
  getWalkTrack as apiGetWalkTrack,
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
 * Applies a single local mutation optimistically onto a mutable `{ entries, settings, walkSessions }` doc.
 */
export function applyMutationToDoc(doc, mutation) {
  if (!doc.walkSessions || typeof doc.walkSessions !== 'object') {
    doc.walkSessions = {};
  }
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
  } else if (mutation.type === 'walk.upsert') {
    const walkId = mutation.walkId || mutation.sessionId || mutation.id;
    if (walkId) {
      const existing = doc.walkSessions[walkId] || {};
      doc.walkSessions[walkId] = {
        id: walkId,
        dateKey: mutation.dateKey || existing.dateKey || '',
        startedAt: mutation.startedAt || existing.startedAt || mutation.clientUpdatedAt || new Date().toISOString(),
        endedAt: mutation.endedAt !== undefined ? mutation.endedAt : (existing.endedAt ?? null),
        meta: {
          ...(existing.meta && typeof existing.meta === 'object' ? deepClone(existing.meta) : {}),
          ...(mutation.meta && typeof mutation.meta === 'object' ? deepClone(mutation.meta) : {}),
        },
        updatedAt: mutation.clientUpdatedAt || new Date().toISOString(),
        deletedAt: null,
      };
    }
  } else if (mutation.type === 'walk.patchMeta') {
    const walkId = mutation.walkId || mutation.sessionId;
    if (walkId && doc.walkSessions[walkId]) {
      const cur = deepClone(doc.walkSessions[walkId]);
      cur.meta = cur.meta && typeof cur.meta === 'object' ? cur.meta : {};
      if (mutation.title !== undefined) cur.meta.title = mutation.title;
      if (mutation.notes !== undefined) cur.meta.notes = mutation.notes;
      cur.updatedAt = mutation.clientUpdatedAt || new Date().toISOString();
      doc.walkSessions[walkId] = cur;
    }
  } else if (mutation.type === 'walk.delete') {
    const walkId = mutation.walkId || mutation.sessionId;
    if (walkId) delete doc.walkSessions[walkId];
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
  let baseDoc = { entries: {}, settings: {}, walkSessions: {} };
  let viewDoc = { version: 1, rev: 0, updatedAt: null, entries: {}, settings: {}, walkSessions: {} };
  let outbox = [];
  let lastSyncedRev = 0;
  let lastSyncedAt = null;
  let status = 'idle'; // idle | syncing | synced | offline | auth-required | unconfigured | error
  let lastError = null;
  const staleMinuteDates = new Set();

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
      walkSessions: deepClone(baseDoc.walkSessions || {}),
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

  async function emitRemoteChange(details = null) {
    const tasks = [];
    for (const fn of remoteChangeListeners) {
      tasks.push(Promise.resolve().then(() => fn(viewDoc, details)).catch(() => {}));
    }
    if (tasks.length) {
      await Promise.all(tasks);
    }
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

    // Capture optimistic state of items pushed in this batch to distinguish
    // genuine remote edits from echoes of this device's own push.
    const pushedEntrySnapshots = new Map();
    const pushedSettingSections = new Map();
    const pushedWalkSnapshots = new Map();
    const pushedMinuteDates = new Set();
    for (const m of batch) {
      if (m.type === 'entry.patch' && m.dateKey) {
        pushedEntrySnapshots.set(m.dateKey, viewDoc.entries[m.dateKey] ? deepClone(viewDoc.entries[m.dateKey]) : null);
      } else if (m.type === 'entry.delete' && m.dateKey) {
        pushedEntrySnapshots.set(m.dateKey, null);
      } else if (m.type === 'settings.patch' && m.sections) {
        for (const section of Object.keys(m.sections)) {
          pushedSettingSections.set(section, viewDoc.settings[section] !== undefined ? deepClone(viewDoc.settings[section]) : null);
        }
      } else if (m.type === 'minuteBuckets.put' && m.dateKey) {
        pushedMinuteDates.add(m.dateKey);
      } else if ((m.type === 'walk.upsert' || m.type === 'walk.patchMeta') && (m.walkId || m.sessionId)) {
        const wid = m.walkId || m.sessionId;
        pushedWalkSnapshots.set(wid, viewDoc.walkSessions[wid] ? deepClone(viewDoc.walkSessions[wid]) : null);
      } else if (m.type === 'walk.delete' && (m.walkId || m.sessionId)) {
        pushedWalkSnapshots.set(m.walkId || m.sessionId, null);
      }
    }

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
      const walkChanges = res.changes?.walkSessions || [];
      const changedMinuteDates = Array.isArray(res.changedMinuteDates) ? res.changedMinuteDates : [];
      const remoteEntryChanges = [];
      const remoteSettingChanges = [];
      const remoteWalkChanges = [];
      const remoteMinuteDates = [];

      for (const e of entryChanges) {
        const isDeleted = Boolean(e.deletedAt || !e.data || Object.keys(e.data).length === 0);
        if (isDeleted) {
          delete baseDoc.entries[e.dateKey];
        } else {
          baseDoc.entries[e.dateKey] = e.data;
        }

        if (!pushedEntrySnapshots.has(e.dateKey)) {
          remoteEntryChanges.push(e);
        } else {
          const pushed = pushedEntrySnapshots.get(e.dateKey);
          const sameAsPushed = isDeleted
            ? pushed === null
            : (pushed !== null && JSON.stringify(normalizeDayEntry(pushed)) === JSON.stringify(normalizeDayEntry(e.data)));
          if (!sameAsPushed) {
            remoteEntryChanges.push(e);
          }
        }
      }
      for (const s of settingChanges) {
        baseDoc.settings[s.section] = s.value;
        if (!pushedSettingSections.has(s.section)) {
          remoteSettingChanges.push(s);
        } else if (JSON.stringify(pushedSettingSections.get(s.section)) !== JSON.stringify(s.value)) {
          remoteSettingChanges.push(s);
        }
      }
      for (const w of walkChanges) {
        if (!w?.id) continue;
        if (w.deletedAt) {
          delete baseDoc.walkSessions[w.id];
        } else {
          baseDoc.walkSessions[w.id] = w;
        }
        if (!pushedWalkSnapshots.has(w.id)) {
          remoteWalkChanges.push(w);
        } else {
          const pushed = pushedWalkSnapshots.get(w.id);
          const sameAsPushed = w.deletedAt
            ? pushed === null
            : (pushed !== null && pushed.meta?.title === w.meta?.title && pushed.meta?.notes === w.meta?.notes);
          if (!sameAsPushed) {
            remoteWalkChanges.push(w);
          }
        }
      }
      for (const dk of changedMinuteDates) {
        if (!pushedMinuteDates.has(dk)) {
          staleMinuteDates.add(dk);
          remoteMinuteDates.push(dk);
        }
      }

      lastSyncedRev = res.serverRev;
      lastSyncedAt = syncedAt;
      retryMs = 2000;

      rebuildViewDoc();
      setStatus('synced');

      const receivedRemoteData = (
        entryChanges.length > 0
        || settingChanges.length > 0
        || walkChanges.length > 0
        || remoteMinuteDates.length > 0
      ) && (res.serverRev > previousRev || batch.length === 0);
      if (receivedRemoteData) {
        await emitRemoteChange({
          entryChanges,
          remoteEntryChanges,
          settingChanges,
          remoteSettingChanges,
          walkChanges,
          remoteWalkChanges,
          changedMinuteDates,
          remoteMinuteDates,
          serverRev: res.serverRev,
        });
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
    baseDoc = {
      entries: snap.entries || {},
      settings: snap.settings || {},
      walkSessions: snap.walkSessions || {},
    };
    outbox = snap.outbox || [];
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
    } else if (mutation.type === 'minuteBuckets.put') {
      const existing = await db.getMinuteBuckets?.(mutation.dateKey);
      const nextBuckets = mutation.merge && existing?.buckets
        ? mergeMinuteBuckets(existing.buckets, mutation.buckets)
        : sanitizeMinuteBuckets(mutation.buckets);
      await db.putMinuteBuckets?.(mutation.dateKey, nextBuckets, mutation.clientUpdatedAt);
    } else if (mutation.type === 'walk.upsert') {
      const wid = mutation.walkId || mutation.sessionId;
      if (wid && viewDoc.walkSessions[wid]) {
        await db.putWalkSession?.(viewDoc.walkSessions[wid]);
      }
      if (wid && (Array.isArray(mutation.compactTrack) || Array.isArray(mutation.trackPoints))) {
        const pts = Array.isArray(mutation.trackPoints)
          ? mutation.trackPoints
          : decodeCompactTrack(mutation.startedAt, mutation.compactTrack);
        await db.putWalkTrack?.({
          sessionId: wid,
          startedAt: mutation.startedAt || null,
          points: pts,
          updatedAt: mutation.clientUpdatedAt,
        });
      }
    } else if (mutation.type === 'walk.patchMeta') {
      const wid = mutation.walkId || mutation.sessionId;
      if (wid && viewDoc.walkSessions[wid]) {
        await db.putWalkSession?.(viewDoc.walkSessions[wid]);
      }
    } else if (mutation.type === 'walk.delete') {
      const wid = mutation.walkId || mutation.sessionId;
      if (wid) {
        await db.deleteWalkSession?.(wid);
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

  async function commitMinuteBuckets(dateKey, buckets, { merge = true, immediateSync = true } = {}) {
    const clean = sanitizeMinuteBuckets(buckets);
    staleMinuteDates.delete(dateKey);
    await enqueue({
      type: 'minuteBuckets.put',
      dateKey,
      buckets: clean,
      merge: Boolean(merge),
    }, { immediateSync });
    return clean;
  }

  async function loadDayPrecision(dateKey, { nativeBridge = null, forceRefresh = false } = {}) {
    if (!dateKey) return { dateKey: '', buckets: [], updatedAt: null, source: 'empty' };

    const cfg = activeConfig();
    const canFetchServer = resolveBaseUrl(cfg) !== null
      && (typeof navigator === 'undefined' || navigator.onLine !== false);

    // 1. Android Native SQLite is instant & authoritative locally
    if (nativeBridge?.isNativeAndroid?.() && typeof nativeBridge.getDayMinuteBuckets === 'function') {
      let localBuckets = [];
      try {
        const res = await nativeBridge.getDayMinuteBuckets(dateKey);
        localBuckets = sanitizeMinuteBuckets(res?.buckets || []);
      } catch {
        const cached = await db?.getMinuteBuckets?.(dateKey);
        localBuckets = sanitizeMinuteBuckets(cached?.buckets || []);
      }

      if (canFetchServer && (forceRefresh || staleMinuteDates.has(dateKey))) {
        try {
          const remote = await getPrecisionDay(dateKey, cfg);
          const merged = mergeMinuteBuckets(localBuckets, remote?.buckets || []);
          staleMinuteDates.delete(dateKey);
          await db?.putMinuteBuckets?.(dateKey, merged, remote?.updatedAt || new Date().toISOString());
          if (merged.length > localBuckets.length && typeof nativeBridge.replaceDayMinuteBuckets === 'function') {
            await nativeBridge.replaceDayMinuteBuckets(dateKey, merged).catch(() => {});
          }
          return { dateKey, buckets: merged, updatedAt: remote?.updatedAt || null, source: 'native+server' };
        } catch {
          // Fall back to local native SQLite
        }
      }
      return { dateKey, buckets: localBuckets, updatedAt: new Date().toISOString(), source: 'native' };
    }

    // 2. Web / Desktop: check IndexedDB cache first (and Browser Simulator if populated)
    let cached = await db?.getMinuteBuckets?.(dateKey);
    let simBuckets = [];
    if (nativeBridge && !nativeBridge.isNativeAndroid?.() && typeof nativeBridge.getDayMinuteBuckets === 'function') {
      try {
        const simRes = await nativeBridge.getDayMinuteBuckets(dateKey);
        simBuckets = sanitizeMinuteBuckets(simRes?.buckets || []);
      } catch {
        simBuckets = [];
      }
    }

    const needsServerFetch = canFetchServer && (forceRefresh || staleMinuteDates.has(dateKey) || !cached);
    if (needsServerFetch) {
      try {
        const remote = await getPrecisionDay(dateKey, cfg);
        const serverBuckets = sanitizeMinuteBuckets(remote?.buckets || []);
        const hasPendingOutbox = outbox.some((m) => m.type === 'minuteBuckets.put' && m.dateKey === dateKey);
        let combined = serverBuckets;
        if (hasPendingOutbox && cached?.buckets?.length) {
          combined = mergeMinuteBuckets(cached.buckets, serverBuckets);
        }
        if (simBuckets.length) {
          combined = mergeMinuteBuckets(combined, simBuckets);
        }
        staleMinuteDates.delete(dateKey);
        const updatedAt = remote?.updatedAt || new Date().toISOString();
        await db?.putMinuteBuckets?.(dateKey, combined, updatedAt);
        return { dateKey, buckets: combined, updatedAt, source: 'server' };
      } catch {
        // Offline or server error — fall through to cache
      }
    }

    const cachedBuckets = sanitizeMinuteBuckets(cached?.buckets || []);
    const mergedLocal = simBuckets.length ? mergeMinuteBuckets(cachedBuckets, simBuckets) : cachedBuckets;
    return {
      dateKey,
      buckets: mergedLocal,
      updatedAt: cached?.updatedAt || null,
      source: cached ? 'cache' : (simBuckets.length ? 'simulator' : 'empty'),
    };
  }

  async function commitWalkSession(session, pointsOrCompact = [], { immediateSync = true } = {}) {
    if (!session || !session.id) throw new Error('Walk session id is required');
    const startedAt = session.startedAt || new Date().toISOString();
    const isCompact = Array.isArray(pointsOrCompact) && pointsOrCompact.length > 0 && Array.isArray(pointsOrCompact[0]);
    const compactTrack = isCompact
      ? pointsOrCompact
      : encodeCompactTrack(startedAt, Array.isArray(pointsOrCompact) ? pointsOrCompact : []);
    const decodedPoints = isCompact
      ? decodeCompactTrack(startedAt, compactTrack)
      : (Array.isArray(pointsOrCompact) ? pointsOrCompact : []);

    await db?.putWalkTrack?.({
      sessionId: session.id,
      startedAt,
      points: decodedPoints,
      updatedAt: new Date().toISOString(),
    });

    await enqueue({
      type: 'walk.upsert',
      walkId: session.id,
      dateKey: session.dateKey,
      startedAt,
      endedAt: session.endedAt ?? null,
      meta: deepClone(session.meta || {}),
      compactTrack,
    }, { immediateSync });

    return viewDoc.walkSessions[session.id];
  }

  async function patchWalkMeta(walkId, { title, notes }, { immediateSync = true } = {}) {
    if (!walkId) throw new Error('walkId is required');
    const patch = { type: 'walk.patchMeta', walkId };
    if (title !== undefined) patch.title = title;
    if (notes !== undefined) patch.notes = notes;
    await enqueue(patch, { immediateSync });
    return viewDoc.walkSessions[walkId] || null;
  }

  async function deleteWalkSession(walkId, { immediateSync = true } = {}) {
    if (!walkId) throw new Error('walkId is required');
    await enqueue({ type: 'walk.delete', walkId }, { immediateSync });
    return true;
  }

  async function loadWalkTrack(sessionId, { nativeBridge = null, forceRefresh = false } = {}) {
    if (!sessionId) return null;

    // 1. Check Android native SQLite or local IndexedDB cache (unless forcing server refresh)
    if (!forceRefresh) {
      if (nativeBridge?.isNativeAndroid?.() && typeof nativeBridge.getWalkTrack === 'function') {
        try {
          const nativeTrack = await nativeBridge.getWalkTrack(sessionId);
          if (nativeTrack && Array.isArray(nativeTrack.points) && nativeTrack.points.length > 0) {
            await db?.putWalkTrack?.({
              sessionId,
              startedAt: nativeTrack.startedAt || null,
              points: nativeTrack.points,
              updatedAt: new Date().toISOString(),
            });
            return {
              sessionId,
              startedAt: nativeTrack.startedAt || null,
              points: nativeTrack.points,
              source: 'native',
            };
          }
        } catch {
          // Fall through to IndexedDB / server
        }
      }

      const cached = await db?.getWalkTrack?.(sessionId);
      if (cached && Array.isArray(cached.points) && cached.points.length > 0) {
        return {
          sessionId,
          startedAt: cached.startedAt || null,
          points: cached.points,
          updatedAt: cached.updatedAt || null,
          source: 'cache',
        };
      }

      if (nativeBridge && !nativeBridge.isNativeAndroid?.() && typeof nativeBridge.getWalkTrack === 'function') {
        try {
          const simTrack = await nativeBridge.getWalkTrack(sessionId);
          if (simTrack && Array.isArray(simTrack.points) && simTrack.points.length > 0) {
            await db?.putWalkTrack?.({
              sessionId,
              startedAt: simTrack.startedAt || null,
              points: simTrack.points,
              updatedAt: new Date().toISOString(),
            });
            return {
              sessionId,
              startedAt: simTrack.startedAt || null,
              points: simTrack.points,
              source: 'simulator',
            };
          }
        } catch {
          // Fall through to server
        }
      }
    }

    // 2. Lazy-fetch from server if online
    const cfg = activeConfig();
    const canFetchServer = resolveBaseUrl(cfg) !== null
      && (typeof navigator === 'undefined' || navigator.onLine !== false);
    if (canFetchServer) {
      try {
        const remote = await apiGetWalkTrack(sessionId, cfg);
        const points = Array.isArray(remote?.points)
          ? remote.points
          : (Array.isArray(remote?.compactTrack)
            ? decodeCompactTrack(remote.startedAt, remote.compactTrack)
            : []);
        const record = {
          sessionId,
          startedAt: remote?.startedAt || viewDoc.walkSessions[sessionId]?.startedAt || null,
          points,
          updatedAt: remote?.updatedAt || new Date().toISOString(),
        };
        await db?.putWalkTrack?.(record);
        return { ...record, source: 'server' };
      } catch {
        // Fall back to cache even if empty
      }
    }

    const fallback = await db?.getWalkTrack?.(sessionId);
    return fallback ? { ...fallback, source: 'cache' } : { sessionId, startedAt: null, points: [], source: 'empty' };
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
      baseDoc = { entries: {}, settings: {}, walkSessions: {} };
      staleMinuteDates.clear();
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
    commitMinuteBuckets,
    loadDayPrecision,
    commitWalkSession,
    patchWalkMeta,
    deleteWalkSession,
    loadWalkTrack,
    getStaleMinuteDates: () => [...staleMinuteDates],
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

// --- Native SQLite <-> IndexedDB <-> Server Reconciliation Helpers ---

function hourlyArraysEqual(a, b) {
  if (!a || !b) return false;
  for (let i = 0; i < 24; i += 1) {
    if ((a.hourlySteps?.[i] || 0) !== (b.hourlySteps?.[i] || 0)) return false;
    if ((a.hourlyDurationMs?.[i] || 0) !== (b.hourlyDurationMs?.[i] || 0)) return false;
  }
  return true;
}

function hasAnyHigherHour(candidate, existing) {
  for (let i = 0; i < 24; i += 1) {
    if ((candidate.hourlySteps?.[i] || 0) > (existing.hourlySteps?.[i] || 0)) return true;
  }
  return false;
}

/**
 * Pure reconciliation plan between Native Android SQLite `hourly_steps` days
 * and IndexedDB/Server `docEntries`.
 *
 * Rules:
 * - If native has a day missing from IndexedDB (with steps > 0), commit to store/server.
 * - If native has higher sensor totals (or longer active duration at equal steps) than IndexedDB:
 *   - For today: always commit upward (including new steps accumulated after a manual edit).
 *   - For past days: commit upward unless IndexedDB holds a remote manual edit (`pedometerSource === 'manual'`).
 * - If IndexedDB holds a past-day manual edit that differs from native SQLite, schedule a native replace.
 * - If IndexedDB holds historical days missing from native SQLite, schedule additive import into native SQLite.
 */
export function reconcileNativeHistory({ nativeDays = [], docEntries = {}, todayDateKey = '' }) {
  const toCommitToStore = {};
  const toImportIntoNative = [];
  const toReplaceInNative = [];

  const nativeByDate = new Map();
  for (const raw of nativeDays || []) {
    if (!raw?.dateKey) continue;
    nativeByDate.set(raw.dateKey, normalizeDayEntry(raw));
  }

  for (const [dateKey, nativeNorm] of nativeByDate.entries()) {
    const rawExisting = docEntries?.[dateKey];
    const existing = rawExisting ? normalizeDayEntry(rawExisting) : null;

    if (!existing) {
      if (nativeNorm.steps > 0) {
        toCommitToStore[dateKey] = nativeNorm;
      }
      continue;
    }

    const isToday = Boolean(todayDateKey && dateKey === todayDateKey);
    const isManual = existing.pedometerSource === 'manual';

    if (isManual && !isToday) {
      if (!hourlyArraysEqual(nativeNorm, existing)) {
        toReplaceInNative.push({
          dateKey,
          hourlySteps: [...existing.hourlySteps],
          hourlyDurationMs: [...existing.hourlyDurationMs],
        });
      }
      continue;
    }

    const nativeHasMore = nativeNorm.steps > existing.steps
      || (nativeNorm.steps === existing.steps && nativeNorm.activeDurationMs > existing.activeDurationMs)
      || (!isManual && isToday && hasAnyHigherHour(nativeNorm, existing));

    if (nativeHasMore) {
      toCommitToStore[dateKey] = nativeNorm;
    }
  }

  for (const [dateKey, rawEntry] of Object.entries(docEntries || {})) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;
    if (nativeByDate.has(dateKey)) continue;
    const norm = normalizeDayEntry(rawEntry);
    if (norm.steps > 0) {
      toImportIntoNative.push({ dateKey, ...norm });
    }
  }

  return { toCommitToStore, toImportIntoNative, toReplaceInNative };
}

/**
 * Applies genuine remote server entry updates/deletes down into Native Android SQLite
 * so desktop/other-device edits stay 100% consistent with on-device storage.
 */
export async function applyRemoteEntryChangesToNative(nativeBridge, remoteEntryChanges = []) {
  if (!nativeBridge?.isNativeAndroid?.() || !Array.isArray(remoteEntryChanges) || remoteEntryChanges.length === 0) {
    return 0;
  }
  let applied = 0;
  for (const change of remoteEntryChanges) {
    if (!change?.dateKey) continue;
    const isDeleted = Boolean(change.deletedAt || !change.data || Object.keys(change.data).length === 0);
    if (isDeleted) {
      await nativeBridge.replaceNativeDayHourly(change.dateKey, emptyHourlyArray(), emptyHourlyArray());
    } else {
      const norm = normalizeDayEntry(change.data);
      await nativeBridge.replaceNativeDayHourly(change.dateKey, norm.hourlySteps, norm.hourlyDurationMs);
    }
    applied += 1;
  }
  return applied;
}

/**
 * Mirrors genuine remote server walk session metadata edits and tombstone deletions
 * down into Native Android SQLite so desktop edits stay persisted on-device and
 * remotely deleted walks cannot be resurrected by native reconciliation on relaunch.
 */
export async function applyRemoteWalkChangesToNative(nativeBridge, remoteWalkChanges = []) {
  if (!nativeBridge?.isNativeAndroid?.() || !Array.isArray(remoteWalkChanges) || remoteWalkChanges.length === 0) {
    return 0;
  }
  let applied = 0;
  for (const change of remoteWalkChanges) {
    if (!change?.id) continue;
    if (change.deletedAt) {
      if (typeof nativeBridge.deleteWalkSession === 'function') {
        await nativeBridge.deleteWalkSession(change.id);
        applied += 1;
      }
    } else if (change.meta && typeof nativeBridge.updateWalkMeta === 'function') {
      const patch = {};
      if (typeof change.meta.title === 'string') patch.title = change.meta.title;
      if (typeof change.meta.notes === 'string') patch.notes = change.meta.notes;
      if (Object.keys(patch).length > 0) {
        await nativeBridge.updateWalkMeta(change.id, patch);
        applied += 1;
      }
    }
  }
  return applied;
}

/**
 * Throttles live step ticks to the sync outbox:
 * - Flushes immediately when step delta >= `stepThreshold` (default 20 steps)
 *   or when the calendar date changes.
 * - Otherwise flushes on a max-wait timer (`intervalMs`, default 30,000 ms).
 * - Exposes `flush()` for STOP, manual edit, app pause, or manual sync trigger.
 */
export function createLiveStepSyncThrottler({
  stepThreshold = 20,
  intervalMs = 30_000,
  onCommit,
} = {}) {
  let baselineDateKey = null;
  let baselineSteps = 0;
  let pending = null;
  let timer = null;

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  async function flush() {
    clearTimer();
    if (!pending) return false;
    const { dateKey, entry } = pending;
    pending = null;
    baselineDateKey = dateKey;
    baselineSteps = entry.steps;
    if (typeof onCommit === 'function') {
      await onCommit(dateKey, entry);
    }
    return true;
  }

  function seed(dateKey, steps = 0) {
    baselineDateKey = dateKey;
    baselineSteps = Math.max(0, Math.floor(Number(steps) || 0));
  }

  function cancel(dateKey = null, nextSteps = null) {
    clearTimer();
    if (!dateKey || pending?.dateKey === dateKey) {
      pending = null;
    }
    if (dateKey && nextSteps != null) {
      seed(dateKey, nextSteps);
    }
  }

  function record(dateKey, entry) {
    const normalized = normalizeDayEntry(entry || {});
    if (pending && pending.dateKey !== dateKey) {
      flush().catch(() => {});
    }

    pending = { dateKey, entry: normalized };

    const crossedThreshold = baselineDateKey !== dateKey
      || Math.abs(normalized.steps - baselineSteps) >= stepThreshold;

    if (crossedThreshold) {
      return flush();
    }

    if (!timer) {
      timer = setTimeout(() => {
        flush().catch(() => {});
      }, intervalMs);
    }
    return Promise.resolve(false);
  }

  function hasPending() {
    return pending !== null;
  }

  function destroy() {
    clearTimer();
    pending = null;
  }

  return {
    seed,
    record,
    cancel,
    flush,
    hasPending,
    destroy,
  };
}

/**
 * Throttles today's sparse minute-bucket sync pushes (~2 minutes by default)
 * while supporting immediate flush on app background, manual sync, or date rollover.
 */
export function createMinuteBucketsSyncThrottler({
  intervalMs = 120_000,
  onCommit,
} = {}) {
  let pending = null;
  let timer = null;

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  async function flush() {
    clearTimer();
    if (!pending) return false;
    const { dateKey, buckets } = pending;
    pending = null;
    if (typeof onCommit === 'function') {
      await onCommit(dateKey, buckets);
    }
    return true;
  }

  function record(dateKey, buckets) {
    if (!dateKey || !Array.isArray(buckets)) return;
    if (pending && pending.dateKey !== dateKey) {
      flush().catch(() => {});
    }
    pending = { dateKey, buckets: sanitizeMinuteBuckets(buckets) };
    if (!timer) {
      timer = setTimeout(() => {
        flush().catch(() => {});
      }, intervalMs);
    }
  }

  function hasPending() {
    return pending !== null;
  }

  function destroy() {
    clearTimer();
    pending = null;
  }

  return {
    record,
    flush,
    hasPending,
    destroy,
  };
}
