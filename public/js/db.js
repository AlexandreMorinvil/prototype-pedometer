/**
 * IndexedDB offline storage (`pedometer_sync_v1`, schema v2) for entries, settings,
 * sync cursor metadata, pending mutation outbox, lazy-loaded minuteBuckets,
 * lightweight walkSessions summaries, and LRU-capped walkTracks cache —
 * with an in-memory fallback for Node.js tests and restricted WebViews.
 */

const DB_NAME = 'pedometer_sync_v1';
const DB_VERSION = 2;
const DEFAULT_MAX_CACHED_TRACKS = 100;

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

function clone(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}

export function createMemoryDb({ maxCachedTracks = DEFAULT_MAX_CACHED_TRACKS } = {}) {
  const entries = new Map();
  const settings = new Map();
  const outbox = new Map();
  const meta = new Map();
  const minuteBuckets = new Map();
  const walkSessions = new Map();
  const walkTracks = new Map();

  function evictTracksIfNeeded() {
    if (walkTracks.size <= maxCachedTracks) return;
    const sorted = [...walkTracks.values()].sort(
      (a, b) => (a.lastAccessedAt || 0) - (b.lastAccessedAt || 0),
    );
    const excess = walkTracks.size - maxCachedTracks;
    for (let i = 0; i < excess; i += 1) {
      walkTracks.delete(sorted[i].sessionId);
    }
  }

  return {
    isMemoryFallback: true,
    dbVersion: DB_VERSION,

    async loadSnapshot() {
      const activeEntries = {};
      for (const [k, v] of entries.entries()) {
        if (!v.deletedAt && v.data && Object.keys(v.data).length > 0) {
          activeEntries[k] = clone(v.data);
        }
      }
      const settingsObj = {};
      for (const [k, v] of settings.entries()) {
        settingsObj[k] = clone(v.value);
      }
      const activeWalks = {};
      for (const [id, w] of walkSessions.entries()) {
        if (!w.deletedAt) {
          activeWalks[id] = clone(w);
        }
      }
      const outboxList = [...outbox.values()]
        .map((m) => clone(m))
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

      // Deliberately do NOT eagerly load minuteBuckets or walkTracks into RAM
      return {
        entries: activeEntries,
        settings: settingsObj,
        walkSessions: activeWalks,
        outbox: outboxList,
        lastSyncedRev: Number(meta.get('lastSyncedRev') || 0),
        lastSyncedAt: meta.get('lastSyncedAt') || null,
      };
    },

    async putLocalEntry(dateKey, data) {
      if (!data || Object.keys(data).length === 0) {
        entries.delete(dateKey);
        return;
      }
      entries.set(dateKey, {
        dateKey,
        data: clone(data),
        deletedAt: null,
        updatedAt: new Date().toISOString(),
      });
    },

    async deleteLocalEntry(dateKey) {
      entries.delete(dateKey);
    },

    async putLocalSetting(section, value) {
      settings.set(section, {
        section,
        value: clone(value),
        updatedAt: new Date().toISOString(),
      });
    },

    async getMinuteBuckets(dateKey) {
      const rec = minuteBuckets.get(dateKey);
      return rec ? clone(rec) : null;
    },

    async putMinuteBuckets(dateKey, buckets, updatedAt = new Date().toISOString()) {
      minuteBuckets.set(dateKey, {
        dateKey,
        buckets: clone(Array.isArray(buckets) ? buckets : []),
        updatedAt,
      });
    },

    async deleteMinuteBuckets(dateKey) {
      minuteBuckets.delete(dateKey);
    },

    async getWalkSession(id) {
      const rec = walkSessions.get(id);
      return rec && !rec.deletedAt ? clone(rec) : null;
    },

    async putWalkSession(session) {
      if (!session || !session.id) return;
      if (session.deletedAt) {
        walkSessions.delete(session.id);
        return;
      }
      walkSessions.set(session.id, clone({
        ...session,
        deletedAt: null,
        updatedAt: session.updatedAt || new Date().toISOString(),
      }));
    },

    async deleteWalkSession(id) {
      walkSessions.delete(id);
      walkTracks.delete(id);
    },

    async getWalkTrack(sessionId) {
      const rec = walkTracks.get(sessionId);
      if (!rec) return null;
      rec.lastAccessedAt = Date.now();
      return clone(rec);
    },

    async putWalkTrack(track) {
      if (!track || !track.sessionId) return;
      walkTracks.set(track.sessionId, clone({
        sessionId: track.sessionId,
        startedAt: track.startedAt || null,
        points: Array.isArray(track.points) ? track.points : [],
        updatedAt: track.updatedAt || new Date().toISOString(),
        lastAccessedAt: Date.now(),
      }));
      evictTracksIfNeeded();
    },

    async deleteWalkTrack(sessionId) {
      walkTracks.delete(sessionId);
    },

    async saveOutboxMutation(mutation) {
      outbox.set(mutation.id, clone(mutation));
    },

    async applySyncResult({ appliedMutationIds = [], changes = {}, serverRev, syncedAt } = {}) {
      for (const id of appliedMutationIds) outbox.delete(id);
      for (const e of changes.entries || []) {
        if (e.deletedAt || !e.data || Object.keys(e.data).length === 0) {
          entries.delete(e.dateKey);
        } else {
          entries.set(e.dateKey, clone(e));
        }
      }
      for (const s of changes.settings || []) {
        settings.set(s.section, clone(s));
      }
      for (const w of changes.walkSessions || []) {
        if (!w?.id) continue;
        if (w.deletedAt) {
          walkSessions.delete(w.id);
          walkTracks.delete(w.id);
        } else {
          walkSessions.set(w.id, clone(w));
        }
      }
      if (serverRev != null) meta.set('lastSyncedRev', Number(serverRev));
      if (syncedAt) meta.set('lastSyncedAt', syncedAt);
    },

    async clearCacheAndCursor() {
      entries.clear();
      settings.clear();
      minuteBuckets.clear();
      walkSessions.clear();
      walkTracks.clear();
      meta.set('lastSyncedRev', 0);
      meta.delete('lastSyncedAt');
    },
  };
}

export async function openLocalDb({ memoryOnly = false, maxCachedTracks = DEFAULT_MAX_CACHED_TRACKS } = {}) {
  if (memoryOnly || typeof indexedDB === 'undefined') {
    return createMemoryDb({ maxCachedTracks });
  }

  let db;
  try {
    db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('entries')) d.createObjectStore('entries', { keyPath: 'dateKey' });
        if (!d.objectStoreNames.contains('settings')) d.createObjectStore('settings', { keyPath: 'section' });
        if (!d.objectStoreNames.contains('outbox')) d.createObjectStore('outbox', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'key' });
        if (!d.objectStoreNames.contains('minuteBuckets')) {
          d.createObjectStore('minuteBuckets', { keyPath: 'dateKey' });
        }
        if (!d.objectStoreNames.contains('walkSessions')) {
          const ws = d.createObjectStore('walkSessions', { keyPath: 'id' });
          ws.createIndex('byDate', 'dateKey', { unique: false });
        }
        if (!d.objectStoreNames.contains('walkTracks')) {
          d.createObjectStore('walkTracks', { keyPath: 'sessionId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return createMemoryDb({ maxCachedTracks });
  }

  return {
    isMemoryFallback: false,
    dbVersion: DB_VERSION,

    async loadSnapshot() {
      const tx = db.transaction(['entries', 'settings', 'walkSessions', 'outbox', 'meta'], 'readonly');
      const [entryRows, settingRows, walkRows, outboxRows, metaRows] = await Promise.all([
        reqToPromise(tx.objectStore('entries').getAll()),
        reqToPromise(tx.objectStore('settings').getAll()),
        reqToPromise(tx.objectStore('walkSessions').getAll()),
        reqToPromise(tx.objectStore('outbox').getAll()),
        reqToPromise(tx.objectStore('meta').getAll()),
      ]);
      const metaMap = Object.fromEntries(metaRows.map((m) => [m.key, m.value]));
      const entries = {};
      for (const row of entryRows) {
        if (!row.deletedAt && row.data && Object.keys(row.data).length > 0) {
          entries[row.dateKey] = row.data;
        }
      }
      const settings = {};
      for (const row of settingRows) {
        settings[row.section] = row.value;
      }
      const walkSessions = {};
      for (const row of walkRows) {
        if (!row.deletedAt && row.id) {
          walkSessions[row.id] = row;
        }
      }
      outboxRows.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      return {
        entries,
        settings,
        walkSessions,
        outbox: outboxRows,
        lastSyncedRev: Number(metaMap.lastSyncedRev || 0),
        lastSyncedAt: metaMap.lastSyncedAt || null,
      };
    },

    async putLocalEntry(dateKey, data) {
      const tx = db.transaction(['entries'], 'readwrite');
      if (!data || Object.keys(data).length === 0) {
        tx.objectStore('entries').delete(dateKey);
      } else {
        tx.objectStore('entries').put({
          dateKey,
          data: clone(data),
          deletedAt: null,
          updatedAt: new Date().toISOString(),
        });
      }
      await txDone(tx);
    },

    async deleteLocalEntry(dateKey) {
      const tx = db.transaction(['entries'], 'readwrite');
      tx.objectStore('entries').delete(dateKey);
      await txDone(tx);
    },

    async putLocalSetting(section, value) {
      const tx = db.transaction(['settings'], 'readwrite');
      tx.objectStore('settings').put({
        section,
        value: clone(value),
        updatedAt: new Date().toISOString(),
      });
      await txDone(tx);
    },

    async getMinuteBuckets(dateKey) {
      const tx = db.transaction(['minuteBuckets'], 'readonly');
      const rec = await reqToPromise(tx.objectStore('minuteBuckets').get(dateKey));
      return rec || null;
    },

    async putMinuteBuckets(dateKey, buckets, updatedAt = new Date().toISOString()) {
      const tx = db.transaction(['minuteBuckets'], 'readwrite');
      tx.objectStore('minuteBuckets').put({
        dateKey,
        buckets: clone(Array.isArray(buckets) ? buckets : []),
        updatedAt,
      });
      await txDone(tx);
    },

    async deleteMinuteBuckets(dateKey) {
      const tx = db.transaction(['minuteBuckets'], 'readwrite');
      tx.objectStore('minuteBuckets').delete(dateKey);
      await txDone(tx);
    },

    async getWalkSession(id) {
      const tx = db.transaction(['walkSessions'], 'readonly');
      const rec = await reqToPromise(tx.objectStore('walkSessions').get(id));
      return rec && !rec.deletedAt ? rec : null;
    },

    async putWalkSession(session) {
      if (!session || !session.id) return;
      const tx = db.transaction(['walkSessions'], 'readwrite');
      if (session.deletedAt) {
        tx.objectStore('walkSessions').delete(session.id);
      } else {
        tx.objectStore('walkSessions').put(clone({
          ...session,
          deletedAt: null,
          updatedAt: session.updatedAt || new Date().toISOString(),
        }));
      }
      await txDone(tx);
    },

    async deleteWalkSession(id) {
      const tx = db.transaction(['walkSessions', 'walkTracks'], 'readwrite');
      tx.objectStore('walkSessions').delete(id);
      tx.objectStore('walkTracks').delete(id);
      await txDone(tx);
    },

    async getWalkTrack(sessionId) {
      const tx = db.transaction(['walkTracks'], 'readwrite');
      const store = tx.objectStore('walkTracks');
      const rec = await reqToPromise(store.get(sessionId));
      if (!rec) return null;
      rec.lastAccessedAt = Date.now();
      store.put(rec);
      await txDone(tx);
      return rec;
    },

    async putWalkTrack(track) {
      if (!track || !track.sessionId) return;
      const tx = db.transaction(['walkTracks'], 'readwrite');
      const store = tx.objectStore('walkTracks');
      store.put(clone({
        sessionId: track.sessionId,
        startedAt: track.startedAt || null,
        points: Array.isArray(track.points) ? track.points : [],
        updatedAt: track.updatedAt || new Date().toISOString(),
        lastAccessedAt: Date.now(),
      }));
      const all = await reqToPromise(store.getAll());
      if (all.length > maxCachedTracks) {
        all.sort((a, b) => (a.lastAccessedAt || 0) - (b.lastAccessedAt || 0));
        const excess = all.length - maxCachedTracks;
        for (let i = 0; i < excess; i += 1) {
          store.delete(all[i].sessionId);
        }
      }
      await txDone(tx);
    },

    async deleteWalkTrack(sessionId) {
      const tx = db.transaction(['walkTracks'], 'readwrite');
      tx.objectStore('walkTracks').delete(sessionId);
      await txDone(tx);
    },

    async saveOutboxMutation(mutation) {
      const tx = db.transaction(['outbox'], 'readwrite');
      tx.objectStore('outbox').put(mutation);
      await txDone(tx);
    },

    async applySyncResult({ appliedMutationIds = [], changes = {}, serverRev, syncedAt } = {}) {
      const tx = db.transaction(
        ['entries', 'settings', 'walkSessions', 'walkTracks', 'outbox', 'meta'],
        'readwrite',
      );
      const entriesStore = tx.objectStore('entries');
      const settingsStore = tx.objectStore('settings');
      const walksStore = tx.objectStore('walkSessions');
      const tracksStore = tx.objectStore('walkTracks');
      const outboxStore = tx.objectStore('outbox');
      const metaStore = tx.objectStore('meta');

      for (const id of appliedMutationIds) {
        outboxStore.delete(id);
      }
      for (const e of changes.entries || []) {
        if (e.deletedAt || !e.data || Object.keys(e.data).length === 0) {
          entriesStore.delete(e.dateKey);
        } else {
          entriesStore.put(e);
        }
      }
      for (const s of changes.settings || []) {
        settingsStore.put(s);
      }
      for (const w of changes.walkSessions || []) {
        if (!w?.id) continue;
        if (w.deletedAt) {
          walksStore.delete(w.id);
          tracksStore.delete(w.id);
        } else {
          walksStore.put(w);
        }
      }
      if (serverRev != null) {
        metaStore.put({ key: 'lastSyncedRev', value: Number(serverRev) });
      }
      if (syncedAt) {
        metaStore.put({ key: 'lastSyncedAt', value: syncedAt });
      }
      await txDone(tx);
    },

    async clearCacheAndCursor() {
      const tx = db.transaction(
        ['entries', 'settings', 'minuteBuckets', 'walkSessions', 'walkTracks', 'meta'],
        'readwrite',
      );
      tx.objectStore('entries').clear();
      tx.objectStore('settings').clear();
      tx.objectStore('minuteBuckets').clear();
      tx.objectStore('walkSessions').clear();
      tx.objectStore('walkTracks').clear();
      tx.objectStore('meta').put({ key: 'lastSyncedRev', value: 0 });
      tx.objectStore('meta').delete('lastSyncedAt');
      await txDone(tx);
    },
  };
}
