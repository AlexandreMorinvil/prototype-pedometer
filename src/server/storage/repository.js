import zlib from 'node:zlib';
import {
  DATE_KEY_RE,
  MAX_BUCKET_STEPS,
  MAX_BUCKET_DURATION_MS,
  sanitizeHourlyArray,
} from '../../../public/shared/pedometer-calendar.js';
import {
  mergeMinuteBuckets,
  sanitizeMinuteBuckets,
} from '../../../public/shared/pedometer-precision.js';
import {
  computeBoundingBox,
  computeElevationGainMeters,
  computeTrackDistanceMeters,
  computeWalkSplits,
  decodeCompactTrack,
  encodeCompactTrack,
  encodePolyline,
  simplifyDouglasPeucker,
} from '../../../public/shared/pedometer-geo.js';

export { DATE_KEY_RE };
export const WALK_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

const CORE_PEDOMETER_ENTRY_FIELDS = [
  'steps',
  'activeDurationMs',
  'hourlySteps',
  'hourlyDurationMs',
  'pedometerSource',
];

export function normalizeTimestamp(ts, fallback = new Date().toISOString()) {
  if (typeof ts !== 'string' || !ts.trim()) return fallback;
  const parsed = Date.parse(ts);
  if (Number.isNaN(parsed)) return fallback;
  return new Date(parsed).toISOString();
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function parseJson(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function sumArray(arr) {
  let total = 0;
  for (let i = 0; i < arr.length; i += 1) total += arr[i];
  return total;
}

function deserializeEntryRow(row) {
  if (!row) return null;
  return {
    dateKey: row.date_key,
    data: parseJson(row.data_json, {}),
    fieldTimestamps: parseJson(row.field_ts_json, {}),
    rev: row.rev,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
  };
}

function deserializeSettingsRow(row) {
  if (!row) return null;
  return {
    section: row.section,
    value: parseJson(row.value_json, {}),
    fieldTimestamps: parseJson(row.field_ts_json, {}),
    rev: row.rev,
    updatedAt: row.updated_at,
  };
}

function deserializeMinuteBucketRow(row) {
  if (!row) return null;
  return {
    dateKey: row.date_key,
    buckets: parseJson(row.buckets_json, []),
    rev: row.rev,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
  };
}

function deserializeWalkSessionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    dateKey: row.date_key,
    startedAt: row.started_at,
    endedAt: row.ended_at ?? null,
    meta: parseJson(row.meta_json, {}),
    rev: row.rev,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
  };
}

function sanitizeWalkMeta(rawMeta, trackPoints = null) {
  const src = isPlainObject(rawMeta) ? rawMeta : {};
  const meta = {};
  for (const [k, v] of Object.entries(src)) {
    if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    meta[k] = v;
  }

  meta.title = typeof meta.title === 'string' ? meta.title.slice(0, 200) : '';
  meta.notes = typeof meta.notes === 'string' ? meta.notes.slice(0, 4000) : '';

  if (Array.isArray(trackPoints) && trackPoints.length > 0) {
    if (meta.pointCount === undefined || meta.pointCount === null) {
      meta.pointCount = trackPoints.length;
    }
    if (meta.gpsDistanceM === undefined || meta.gpsDistanceM === null) {
      meta.gpsDistanceM = Math.round(computeTrackDistanceMeters(trackPoints) * 10) / 10;
    }
    if (meta.bbox === undefined) {
      meta.bbox = computeBoundingBox(trackPoints);
    }
    if (typeof meta.polyline !== 'string' || !meta.polyline) {
      const simplified = simplifyDouglasPeucker(trackPoints, 2.5);
      meta.polyline = encodePolyline(simplified, 5);
    }
    if (!Array.isArray(meta.splits)) {
      meta.splits = computeWalkSplits(trackPoints, 1000);
    }
    if (meta.elevationGainM === undefined || meta.elevationGainM === null) {
      meta.elevationGainM = computeElevationGainMeters(trackPoints);
    }
  }

  return meta;
}

export function createRepository(db) {
  let txDepth = 0;

  const stmts = {
    getMeta: db.prepare('SELECT value FROM sync_meta WHERE key = ?'),
    setMeta: db.prepare(
      'INSERT INTO sync_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ),
    countEntries: db.prepare('SELECT COUNT(*) AS count FROM entries'),
    getEntry: db.prepare('SELECT * FROM entries WHERE date_key = ?'),
    upsertEntry: db.prepare(`
      INSERT INTO entries (date_key, data_json, field_ts_json, rev, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(date_key) DO UPDATE SET
        data_json = excluded.data_json,
        field_ts_json = excluded.field_ts_json,
        rev = excluded.rev,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at
    `),
    listEntriesAll: db.prepare('SELECT * FROM entries ORDER BY date_key ASC'),
    listEntriesActive: db.prepare('SELECT * FROM entries WHERE deleted_at IS NULL ORDER BY date_key ASC'),
    listEntriesSince: db.prepare('SELECT * FROM entries WHERE rev > ? ORDER BY rev ASC, date_key ASC'),
    getSettingsSection: db.prepare('SELECT * FROM settings WHERE section = ?'),
    upsertSettings: db.prepare(`
      INSERT INTO settings (section, value_json, field_ts_json, rev, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(section) DO UPDATE SET
        value_json = excluded.value_json,
        field_ts_json = excluded.field_ts_json,
        rev = excluded.rev,
        updated_at = excluded.updated_at
    `),
    listSettingsAll: db.prepare('SELECT * FROM settings ORDER BY section ASC'),
    listSettingsSince: db.prepare('SELECT * FROM settings WHERE rev > ? ORDER BY rev ASC, section ASC'),
    getMutation: db.prepare('SELECT mutation_id FROM applied_mutations WHERE mutation_id = ?'),
    insertMutation: db.prepare(
      'INSERT OR IGNORE INTO applied_mutations (mutation_id, client_id, applied_at) VALUES (?, ?, ?)',
    ),
    pruneMutations: db.prepare('DELETE FROM applied_mutations WHERE applied_at < ?'),
    getMinuteBuckets: db.prepare('SELECT * FROM minute_buckets WHERE date_key = ?'),
    upsertMinuteBuckets: db.prepare(`
      INSERT INTO minute_buckets (date_key, buckets_json, rev, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(date_key) DO UPDATE SET
        buckets_json = excluded.buckets_json,
        rev = excluded.rev,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at
    `),
    listMinuteBucketsAll: db.prepare('SELECT * FROM minute_buckets ORDER BY date_key ASC'),
    listMinuteBucketsActive: db.prepare('SELECT * FROM minute_buckets WHERE deleted_at IS NULL ORDER BY date_key ASC'),
    listMinuteBucketsSince: db.prepare('SELECT * FROM minute_buckets WHERE rev > ? ORDER BY rev ASC, date_key ASC'),
    listChangedMinuteDatesSince: db.prepare('SELECT date_key FROM minute_buckets WHERE rev > ? ORDER BY rev ASC, date_key ASC'),
    getWalkSession: db.prepare('SELECT * FROM walk_sessions WHERE id = ?'),
    upsertWalkSession: db.prepare(`
      INSERT INTO walk_sessions (id, date_key, started_at, ended_at, meta_json, rev, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        date_key = excluded.date_key,
        started_at = excluded.started_at,
        ended_at = excluded.ended_at,
        meta_json = excluded.meta_json,
        rev = excluded.rev,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at
    `),
    listWalkSessionsAll: db.prepare('SELECT * FROM walk_sessions ORDER BY started_at DESC, id ASC'),
    listWalkSessionsActive: db.prepare('SELECT * FROM walk_sessions WHERE deleted_at IS NULL ORDER BY started_at DESC, id ASC'),
    listWalkSessionsSince: db.prepare('SELECT * FROM walk_sessions WHERE rev > ? ORDER BY rev ASC, id ASC'),
    getWalkTrack: db.prepare('SELECT * FROM walk_tracks WHERE session_id = ?'),
    upsertWalkTrack: db.prepare(`
      INSERT INTO walk_tracks (session_id, encoding, track_blob, point_count, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        encoding = excluded.encoding,
        track_blob = excluded.track_blob,
        point_count = excluded.point_count,
        updated_at = excluded.updated_at
    `),
    deleteWalkTrack: db.prepare('DELETE FROM walk_tracks WHERE session_id = ?'),
  };

  function transaction(fn) {
    const outer = txDepth === 0;
    const sp = `sp_${txDepth}`;
    txDepth += 1;
    try {
      db.exec(outer ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
      const result = fn();
      db.exec(outer ? 'COMMIT' : `RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      try {
        db.exec(outer ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${sp}`);
        if (!outer) db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // Ignore rollback secondary errors
      }
      throw err;
    } finally {
      txDepth -= 1;
    }
  }

  function getCurrentRev() {
    const row = stmts.getMeta.get('current_rev');
    return row ? Number(row.value) : 0;
  }

  function bumpRev() {
    const next = getCurrentRev() + 1;
    stmts.setMeta.run('current_rev', String(next));
    return next;
  }

  function getEntryCount() {
    return Number(stmts.countEntries.get().count);
  }

  function getEntry(dateKey) {
    return deserializeEntryRow(stmts.getEntry.get(dateKey));
  }

  function listEntries({ sinceRev = null, from = null, to = null, includeDeleted = false } = {}) {
    let rows;
    if (sinceRev != null) {
      rows = stmts.listEntriesSince.all(Number(sinceRev));
    } else if (includeDeleted) {
      rows = stmts.listEntriesAll.all();
    } else {
      rows = stmts.listEntriesActive.all();
    }
    let out = rows.map(deserializeEntryRow);
    if (from) out = out.filter((r) => r.dateKey >= from);
    if (to) out = out.filter((r) => r.dateKey <= to);
    return out;
  }

  function listSettings({ sinceRev = null } = {}) {
    const rows = sinceRev != null
      ? stmts.listSettingsSince.all(Number(sinceRev))
      : stmts.listSettingsAll.all();
    return rows.map(deserializeSettingsRow);
  }

  function getFullSettingsObject() {
    const out = {};
    for (const row of listSettings()) {
      out[row.section] = row.value;
    }
    return out;
  }

  function getFullDocument() {
    const entries = {};
    let latest = null;
    for (const row of listEntries({ includeDeleted: false })) {
      if (Object.keys(row.data).length > 0) {
        entries[row.dateKey] = row.data;
      }
      if (!latest || row.updatedAt > latest) latest = row.updatedAt;
    }
    const settings = {};
    for (const row of listSettings()) {
      settings[row.section] = row.value;
      if (!latest || row.updatedAt > latest) latest = row.updatedAt;
    }
    return {
      version: 1,
      rev: getCurrentRev(),
      updatedAt: latest || new Date().toISOString(),
      settings,
      entries,
    };
  }

  /**
   * Field-level Last-Write-Wins merge for a single date entry.
   * Automatically normalizes `hourlySteps` / `hourlyDurationMs` and enforces
   * the `steps === sum(hourlySteps)` and `activeDurationMs === sum(hourlyDurationMs)` invariants.
   */
  function patchEntryFields(dateKey, fields, clientUpdatedAt, { force = false, rev = null } = {}) {
    if (!DATE_KEY_RE.test(dateKey)) throw new Error(`Invalid date key: ${dateKey}`);
    if (!isPlainObject(fields)) throw new Error('Entry patch fields must be a plain object');

    return transaction(() => {
      const ts = normalizeTimestamp(clientUpdatedAt);
      const existing = getEntry(dateKey);
      const data = existing ? { ...existing.data } : {};
      const fieldTs = existing ? { ...existing.fieldTimestamps } : {};
      let changed = false;
      let hourlyStepsAccepted = false;
      let hourlyDurationAccepted = false;

      for (const [k, rawVal] of Object.entries(fields)) {
        if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        const prevTs = fieldTs[k];
        if (!force && prevTs && ts < prevTs) continue;

        if (rawVal === null || rawVal === undefined || rawVal === '') {
          if (k in data) {
            delete data[k];
            changed = true;
          }
          if (fieldTs[k] !== ts) {
            fieldTs[k] = ts;
            changed = true;
          }
        } else {
          let v = rawVal;
          if (k === 'hourlySteps' && Array.isArray(rawVal)) {
            v = sanitizeHourlyArray(rawVal, MAX_BUCKET_STEPS);
            hourlyStepsAccepted = true;
          } else if (k === 'hourlyDurationMs' && Array.isArray(rawVal)) {
            v = sanitizeHourlyArray(rawVal, MAX_BUCKET_DURATION_MS);
            hourlyDurationAccepted = true;
          }

          const same = JSON.stringify(data[k]) === JSON.stringify(v);
          if (!same) {
            data[k] = v;
            changed = true;
          }
          if (fieldTs[k] !== ts) {
            fieldTs[k] = ts;
            if (!existing) changed = true;
          }
        }
      }

      if (hourlyStepsAccepted && Array.isArray(data.hourlySteps)) {
        const sumSteps = sumArray(data.hourlySteps);
        if (data.steps !== sumSteps) {
          data.steps = sumSteps;
          changed = true;
        }
        fieldTs.steps = ts;
      }

      if (hourlyDurationAccepted && Array.isArray(data.hourlyDurationMs)) {
        const sumDuration = sumArray(data.hourlyDurationMs);
        if (data.activeDurationMs !== sumDuration) {
          data.activeDurationMs = sumDuration;
          changed = true;
        }
        fieldTs.activeDurationMs = ts;
      }

      const hasData = Object.keys(data).length > 0;
      const nextDeletedAt = hasData
        ? null
        : (!force && existing?.deletedAt && existing.deletedAt >= ts ? existing.deletedAt : ts);

      if (!existing && !hasData) {
        return { changed: false, entry: null };
      }

      if (!changed && existing && existing.deletedAt === nextDeletedAt) {
        return { changed: false, entry: existing };
      }

      const nextRev = rev ?? bumpRev();
      const updatedAt = existing && existing.updatedAt > ts ? existing.updatedAt : ts;
      stmts.upsertEntry.run(
        dateKey,
        JSON.stringify(data),
        JSON.stringify(fieldTs),
        nextRev,
        updatedAt,
        nextDeletedAt,
      );

      return {
        changed: true,
        entry: {
          dateKey,
          data,
          fieldTimestamps: fieldTs,
          rev: nextRev,
          updatedAt,
          deletedAt: nextDeletedAt,
        },
      };
    });
  }

  /**
   * Soft-deletes a date entry (setting `deleted_at` tombstone so deletion syncs across devices).
   * Respects field-level LWW unless `force: true`.
   */
  function deleteEntry(dateKey, clientUpdatedAt, { force = false, rev = null } = {}) {
    if (!DATE_KEY_RE.test(dateKey)) throw new Error(`Invalid date key: ${dateKey}`);
    return transaction(() => {
      const existing = getEntry(dateKey);
      if (!existing) {
        return { changed: false, entry: null };
      }
      const keysToClear = new Set([
        ...CORE_PEDOMETER_ENTRY_FIELDS,
        ...Object.keys(existing.data),
      ]);
      const clearPatch = {};
      for (const k of keysToClear) clearPatch[k] = null;
      return patchEntryFields(dateKey, clearPatch, clientUpdatedAt, { force, rev });
    });
  }

  /**
   * Section/property-level Last-Write-Wins merge for settings.
   */
  function patchSettings(sectionsPatch, clientUpdatedAt, { force = false, rev = null } = {}) {
    if (!isPlainObject(sectionsPatch)) throw new Error('Settings patch must be a plain object');

    return transaction(() => {
      const ts = normalizeTimestamp(clientUpdatedAt);
      const updatedSections = [];
      let sharedRev = rev;

      for (const [section, incoming] of Object.entries(sectionsPatch)) {
        if (!section || section === '__proto__' || section === 'constructor' || section === 'prototype') continue;
        const existing = deserializeSettingsRow(stmts.getSettingsSection.get(section));

        if (isPlainObject(incoming)) {
          const value = existing && isPlainObject(existing.value) ? { ...existing.value } : {};
          const fieldTs = existing ? { ...existing.fieldTimestamps } : {};
          let changed = false;

          for (const [k, v] of Object.entries(incoming)) {
            if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
            const prevTs = fieldTs[k];
            if (!force && prevTs && ts < prevTs) continue;

            if (v === null || v === undefined) {
              if (k in value) {
                delete value[k];
                changed = true;
              }
              if (fieldTs[k] !== ts) {
                fieldTs[k] = ts;
                changed = true;
              }
            } else {
              const same = JSON.stringify(value[k]) === JSON.stringify(v);
              if (!same) {
                value[k] = v;
                changed = true;
              }
              if (fieldTs[k] !== ts) {
                fieldTs[k] = ts;
                if (!existing) changed = true;
              }
            }
          }

          if (!changed && existing) continue;
          if (sharedRev == null) sharedRev = bumpRev();
          const updatedAt = existing && existing.updatedAt > ts ? existing.updatedAt : ts;
          stmts.upsertSettings.run(section, JSON.stringify(value), JSON.stringify(fieldTs), sharedRev, updatedAt);
          updatedSections.push({ section, value, fieldTimestamps: fieldTs, rev: sharedRev, updatedAt });
        } else {
          const fieldTs = existing ? { ...existing.fieldTimestamps } : {};
          const prevTs = fieldTs._value;
          if (!force && prevTs && ts < prevTs) continue;
          const same = existing && JSON.stringify(existing.value) === JSON.stringify(incoming);
          if (same) continue;
          if (sharedRev == null) sharedRev = bumpRev();
          fieldTs._value = ts;
          const updatedAt = existing && existing.updatedAt > ts ? existing.updatedAt : ts;
          stmts.upsertSettings.run(section, JSON.stringify(incoming), JSON.stringify(fieldTs), sharedRev, updatedAt);
          updatedSections.push({ section, value: incoming, fieldTimestamps: fieldTs, rev: sharedRev, updatedAt });
        }
      }

      return { changed: updatedSections.length > 0, sections: updatedSections, rev: sharedRev ?? getCurrentRev() };
    });
  }

  /**
   * Imports a full export JSON document into SQLite.
   * - `mode: 'merge'`: merges entries/settings with LWW (non-destructive).
   * - `mode: 'replace'`: overwrites entries & settings cleanly (soft-deletes removed entries).
   */
  function importDocument(doc, { mode = 'merge', importSettings = true, updatedAt = new Date().toISOString() } = {}) {
    if (!isPlainObject(doc) || !isPlainObject(doc.entries)) {
      throw new Error('Invalid document: entries object is required');
    }
    const keys = Object.keys(doc.entries);
    if (!keys.every((k) => DATE_KEY_RE.test(k))) {
      throw new Error('Invalid document: all entry keys must be YYYY-MM-DD');
    }

    return transaction(() => {
      const ts = normalizeTimestamp(updatedAt);
      const nextRev = bumpRev();

      if (mode === 'replace') {
        const incomingKeys = new Set(keys);
        for (const existing of listEntries({ includeDeleted: false })) {
          if (!incomingKeys.has(existing.dateKey)) {
            const clearedTs = { ...existing.fieldTimestamps };
            for (const k of Object.keys(existing.data)) clearedTs[k] = ts;
            stmts.upsertEntry.run(existing.dateKey, '{}', JSON.stringify(clearedTs), nextRev, ts, ts);
          }
        }
      }

      for (const [dateKey, entryData] of Object.entries(doc.entries)) {
        if (!isPlainObject(entryData)) continue;
        if (mode === 'replace') {
          const existing = getEntry(dateKey);
          const fieldTs = existing ? { ...existing.fieldTimestamps } : {};
          const cleanData = {};
          for (const [k, rawVal] of Object.entries(entryData)) {
            if (!k || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
            if (rawVal !== null && rawVal !== undefined && rawVal !== '') {
              if (k === 'hourlySteps' && Array.isArray(rawVal)) {
                cleanData[k] = sanitizeHourlyArray(rawVal, MAX_BUCKET_STEPS);
              } else if (k === 'hourlyDurationMs' && Array.isArray(rawVal)) {
                cleanData[k] = sanitizeHourlyArray(rawVal, MAX_BUCKET_DURATION_MS);
              } else {
                cleanData[k] = rawVal;
              }
              fieldTs[k] = ts;
            }
          }
          if (Array.isArray(cleanData.hourlySteps)) {
            cleanData.steps = sumArray(cleanData.hourlySteps);
            fieldTs.steps = ts;
          }
          if (Array.isArray(cleanData.hourlyDurationMs)) {
            cleanData.activeDurationMs = sumArray(cleanData.hourlyDurationMs);
            fieldTs.activeDurationMs = ts;
          }
          if (existing) {
            for (const k of Object.keys(existing.data)) {
              if (!(k in cleanData)) fieldTs[k] = ts;
            }
          }
          const deletedAt = Object.keys(cleanData).length === 0 ? ts : null;
          stmts.upsertEntry.run(dateKey, JSON.stringify(cleanData), JSON.stringify(fieldTs), nextRev, ts, deletedAt);
        } else {
          patchEntryFields(dateKey, entryData, ts, { force: false, rev: nextRev });
        }
      }

      if (importSettings && isPlainObject(doc.settings)) {
        if (mode === 'replace') {
          const incomingSections = new Set(Object.keys(doc.settings));
          for (const existing of listSettings()) {
            if (!incomingSections.has(existing.section)) {
              const clearedTs = { ...existing.fieldTimestamps };
              if (isPlainObject(existing.value)) {
                for (const k of Object.keys(existing.value)) clearedTs[k] = ts;
              }
              stmts.upsertSettings.run(existing.section, '{}', JSON.stringify(clearedTs), nextRev, ts);
            }
          }
          for (const [section, value] of Object.entries(doc.settings)) {
            if (!section || section === '__proto__' || section === 'constructor' || section === 'prototype') continue;
            const existing = deserializeSettingsRow(stmts.getSettingsSection.get(section));
            const fieldTs = existing ? { ...existing.fieldTimestamps } : {};
            if (isPlainObject(value)) {
              for (const k of Object.keys(value)) fieldTs[k] = ts;
              if (existing && isPlainObject(existing.value)) {
                for (const k of Object.keys(existing.value)) {
                  if (!(k in value)) fieldTs[k] = ts;
                }
              }
            } else {
              fieldTs._value = ts;
            }
            stmts.upsertSettings.run(section, JSON.stringify(value), JSON.stringify(fieldTs), nextRev, ts);
          }
        } else {
          patchSettings(doc.settings, ts, { force: false, rev: nextRev });
        }
      }

      return { rev: nextRev, updatedAt: ts, importedEntries: keys.length };
    });
  }

  function hasMutation(mutationId) {
    return Boolean(stmts.getMutation.get(mutationId));
  }

  function recordMutation(mutationId, clientId, appliedAt = new Date().toISOString()) {
    stmts.insertMutation.run(mutationId, clientId || 'unknown', normalizeTimestamp(appliedAt));
  }

  function pruneOldMutations(maxAgeDays = 30) {
    const cutoff = new Date(Date.now() - maxAgeDays * 86400_000).toISOString();
    stmts.pruneMutations.run(cutoff);
  }

  // --- Sparse 1-Minute Precision Buckets ---

  function getMinuteBuckets(dateKey) {
    if (!DATE_KEY_RE.test(dateKey || '')) return null;
    return deserializeMinuteBucketRow(stmts.getMinuteBuckets.get(dateKey));
  }

  function listMinuteBuckets({ sinceRev = null, from = null, to = null, includeDeleted = false } = {}) {
    let rows;
    if (sinceRev != null) {
      rows = stmts.listMinuteBucketsSince.all(Number(sinceRev));
    } else if (includeDeleted) {
      rows = stmts.listMinuteBucketsAll.all();
    } else {
      rows = stmts.listMinuteBucketsActive.all();
    }
    let out = rows.map(deserializeMinuteBucketRow);
    if (from) out = out.filter((r) => r.dateKey >= from);
    if (to) out = out.filter((r) => r.dateKey <= to);
    return out;
  }

  function listChangedMinuteDates(sinceRev = 0) {
    const rows = stmts.listChangedMinuteDatesSince.all(Number(sinceRev));
    return rows.map((r) => r.date_key);
  }

  /**
   * Upserts sparse 1-minute passive step buckets for a single day.
   * - Default (`merge: false`): LWW by `updated_at`.
   * - Union-max (`merge: true`): preserves active minutes recorded on either device.
   */
  function upsertMinuteBuckets(
    dateKey,
    buckets,
    clientUpdatedAt,
    { force = false, rev = null, merge = false } = {},
  ) {
    if (!DATE_KEY_RE.test(dateKey || '')) throw new Error(`Invalid date key: ${dateKey}`);
    if (!Array.isArray(buckets)) throw new Error('Minute buckets must be an array');

    return transaction(() => {
      const ts = normalizeTimestamp(clientUpdatedAt);
      const cleanIncoming = sanitizeMinuteBuckets(buckets);
      const existing = getMinuteBuckets(dateKey);

      let nextBuckets;
      if (merge && existing && !existing.deletedAt) {
        nextBuckets = mergeMinuteBuckets(existing.buckets, cleanIncoming);
      } else {
        if (existing && !force && ts < existing.updatedAt) {
          return { changed: false, record: existing };
        }
        nextBuckets = cleanIncoming;
      }

      const same = existing
        && !existing.deletedAt
        && JSON.stringify(existing.buckets) === JSON.stringify(nextBuckets);
      if (same) {
        return { changed: false, record: existing };
      }

      const nextRev = rev ?? bumpRev();
      const updatedAt = existing && existing.updatedAt > ts ? existing.updatedAt : ts;
      stmts.upsertMinuteBuckets.run(
        dateKey,
        JSON.stringify(nextBuckets),
        nextRev,
        updatedAt,
        null,
      );

      return {
        changed: true,
        record: {
          dateKey,
          buckets: nextBuckets,
          rev: nextRev,
          updatedAt,
          deletedAt: null,
        },
      };
    });
  }

  // --- Explicit GPS Walk Sessions & Tracks ---

  function getWalkSession(id) {
    if (typeof id !== 'string' || !WALK_ID_RE.test(id)) return null;
    return deserializeWalkSessionRow(stmts.getWalkSession.get(id));
  }

  function listWalkSessions({ sinceRev = null, from = null, to = null, includeDeleted = false } = {}) {
    let rows;
    if (sinceRev != null) {
      rows = stmts.listWalkSessionsSince.all(Number(sinceRev));
    } else if (includeDeleted) {
      rows = stmts.listWalkSessionsAll.all();
    } else {
      rows = stmts.listWalkSessionsActive.all();
    }
    let out = rows.map(deserializeWalkSessionRow);
    if (from) out = out.filter((r) => r.dateKey >= from);
    if (to) out = out.filter((r) => r.dateKey <= to);
    return out;
  }

  function upsertWalkSession(
    id,
    { dateKey, startedAt, endedAt = null, meta = {} } = {},
    clientUpdatedAt,
    { trackPoints = null, compactTrack = null, force = false, rev = null } = {},
  ) {
    if (typeof id !== 'string' || !WALK_ID_RE.test(id)) throw new Error(`Invalid walk session id: ${id}`);
    if (!DATE_KEY_RE.test(dateKey || '')) throw new Error(`Invalid date key: ${dateKey}`);
    if (typeof startedAt !== 'string' || Number.isNaN(Date.parse(startedAt))) {
      throw new Error(`Invalid startedAt timestamp: ${startedAt}`);
    }
    if (endedAt !== null && endedAt !== undefined && (typeof endedAt !== 'string' || Number.isNaN(Date.parse(endedAt)))) {
      throw new Error(`Invalid endedAt timestamp: ${endedAt}`);
    }

    return transaction(() => {
      const ts = normalizeTimestamp(clientUpdatedAt);
      const normStartedAt = normalizeTimestamp(startedAt);
      const normEndedAt = endedAt ? normalizeTimestamp(endedAt) : null;
      const existing = getWalkSession(id);

      if (existing && !force && ts < existing.updatedAt) {
        return { changed: false, session: existing };
      }

      let decodedPoints = null;
      let compactTuples = null;
      if (Array.isArray(trackPoints)) {
        compactTuples = encodeCompactTrack(normStartedAt, trackPoints);
        decodedPoints = decodeCompactTrack(normStartedAt, compactTuples);
      } else if (Array.isArray(compactTrack)) {
        decodedPoints = decodeCompactTrack(normStartedAt, compactTrack);
        compactTuples = encodeCompactTrack(normStartedAt, decodedPoints);
      }

      const cleanMeta = sanitizeWalkMeta(meta, decodedPoints);
      const nextRev = rev ?? bumpRev();
      const updatedAt = existing && existing.updatedAt > ts ? existing.updatedAt : ts;

      stmts.upsertWalkSession.run(
        id,
        dateKey,
        normStartedAt,
        normEndedAt,
        JSON.stringify(cleanMeta),
        nextRev,
        updatedAt,
        null,
      );

      if (compactTuples !== null) {
        const jsonBuf = Buffer.from(JSON.stringify(compactTuples), 'utf8');
        const gzBlob = zlib.gzipSync(jsonBuf);
        stmts.upsertWalkTrack.run(
          id,
          'delta-v1-gzip',
          gzBlob,
          compactTuples.length,
          updatedAt,
        );
      }

      return {
        changed: true,
        session: {
          id,
          dateKey,
          startedAt: normStartedAt,
          endedAt: normEndedAt,
          meta: cleanMeta,
          rev: nextRev,
          updatedAt,
          deletedAt: null,
        },
      };
    });
  }

  function patchWalkSessionMeta(id, { title, notes } = {}, clientUpdatedAt, { force = false, rev = null } = {}) {
    if (typeof id !== 'string' || !WALK_ID_RE.test(id)) throw new Error(`Invalid walk session id: ${id}`);

    return transaction(() => {
      const existing = getWalkSession(id);
      if (!existing || existing.deletedAt) {
        return { changed: false, session: null };
      }

      const ts = normalizeTimestamp(clientUpdatedAt);
      if (!force && ts < existing.updatedAt) {
        return { changed: false, session: existing };
      }

      const nextMeta = { ...existing.meta };
      let changed = false;
      if (typeof title === 'string') {
        const cleanTitle = title.slice(0, 200);
        if (nextMeta.title !== cleanTitle) {
          nextMeta.title = cleanTitle;
          changed = true;
        }
      }
      if (typeof notes === 'string') {
        const cleanNotes = notes.slice(0, 4000);
        if (nextMeta.notes !== cleanNotes) {
          nextMeta.notes = cleanNotes;
          changed = true;
        }
      }

      if (!changed) {
        return { changed: false, session: existing };
      }

      const nextRev = rev ?? bumpRev();
      const updatedAt = existing.updatedAt > ts ? existing.updatedAt : ts;
      stmts.upsertWalkSession.run(
        existing.id,
        existing.dateKey,
        existing.startedAt,
        existing.endedAt,
        JSON.stringify(nextMeta),
        nextRev,
        updatedAt,
        null,
      );

      return {
        changed: true,
        session: {
          ...existing,
          meta: nextMeta,
          rev: nextRev,
          updatedAt,
        },
      };
    });
  }

  function deleteWalkSession(id, clientUpdatedAt, { force = false, rev = null } = {}) {
    if (typeof id !== 'string' || !WALK_ID_RE.test(id)) throw new Error(`Invalid walk session id: ${id}`);

    return transaction(() => {
      const existing = getWalkSession(id);
      if (!existing) {
        return { changed: false, session: null };
      }

      const ts = normalizeTimestamp(clientUpdatedAt);
      if (!force && ts < existing.updatedAt) {
        return { changed: false, session: existing };
      }
      if (existing.deletedAt && !force) {
        return { changed: false, session: existing };
      }

      const nextRev = rev ?? bumpRev();
      const updatedAt = existing.updatedAt > ts ? existing.updatedAt : ts;
      stmts.upsertWalkSession.run(
        existing.id,
        existing.dateKey,
        existing.startedAt,
        existing.endedAt,
        JSON.stringify(existing.meta),
        nextRev,
        updatedAt,
        ts,
      );
      stmts.deleteWalkTrack.run(id);

      return {
        changed: true,
        session: {
          ...existing,
          rev: nextRev,
          updatedAt,
          deletedAt: ts,
        },
      };
    });
  }

  function getWalkTrack(id) {
    if (typeof id !== 'string' || !WALK_ID_RE.test(id)) return null;
    const session = getWalkSession(id);
    if (!session || session.deletedAt) return null;
    const row = stmts.getWalkTrack.get(id);
    if (!row) return null;

    const rawBuf = Buffer.isBuffer(row.track_blob) ? row.track_blob : Buffer.from(row.track_blob);
    const jsonStr = row.encoding === 'delta-v1-gzip'
      ? zlib.gunzipSync(rawBuf).toString('utf8')
      : rawBuf.toString('utf8');
    const compactTuples = parseJson(jsonStr, []);
    const points = decodeCompactTrack(session.startedAt, compactTuples);

    return {
      sessionId: id,
      startedAt: session.startedAt,
      encoding: row.encoding,
      pointCount: row.point_count,
      points,
    };
  }

  return {
    db,
    transaction,
    getCurrentRev,
    bumpRev,
    getEntryCount,
    getEntry,
    listEntries,
    listSettings,
    getFullSettingsObject,
    getFullDocument,
    patchEntryFields,
    deleteEntry,
    patchSettings,
    importDocument,
    hasMutation,
    recordMutation,
    pruneOldMutations,
    getMinuteBuckets,
    listMinuteBuckets,
    listChangedMinuteDates,
    upsertMinuteBuckets,
    getWalkSession,
    listWalkSessions,
    upsertWalkSession,
    patchWalkSessionMeta,
    deleteWalkSession,
    getWalkTrack,
  };
}
