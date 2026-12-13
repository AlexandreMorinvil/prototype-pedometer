import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

import { openDatabase } from '../src/server/storage/db.js';
import { createRepository } from '../src/server/storage/repository.js';
import { backupOncePerDay } from '../src/server/storage/backup.js';
import { createApp } from '../src/server/index.js';
import { encodeCompactTrack } from '../public/shared/pedometer-geo.js';

async function startTestApp(overrides = {}) {
  const app = createApp({ dbFile: ':memory:', port: 0, host: '127.0.0.1', ...overrides });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return { app, baseUrl };
}

function makeSampleTrack(startIso = '2026-12-13T08:00:00.000Z') {
  const startMs = Date.parse(startIso);
  return [
    { tsMs: startMs, lat: 37.7749, lon: -122.4194, altM: 10.0, accuracyM: 5.0, cumSteps: 0 },
    { tsMs: startMs + 5000, lat: 37.7750, lon: -122.4194, altM: 11.0, accuracyM: 4.5, cumSteps: 10 },
    { tsMs: startMs + 10000, lat: 37.7751, lon: -122.4193, altM: 14.5, accuracyM: 5.2, cumSteps: 22 },
  ];
}

describe('SQLite v2 migration, Precision/Walks REST API, Sync & Gzip Backups', () => {
  it('migrates an existing v1 SQLite database cleanly to v2 without losing entries or settings', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ped-v1-mig-'));
    const dbPath = path.join(tmpDir, 'pedometer.db');
    try {
      // Seed an authentic schema v1 database
      const v1 = new DatabaseSync(dbPath);
      v1.exec(`
        CREATE TABLE sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE entries (date_key TEXT PRIMARY KEY, data_json TEXT NOT NULL, field_ts_json TEXT NOT NULL, rev INTEGER NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT);
        CREATE TABLE settings (section TEXT PRIMARY KEY, value_json TEXT NOT NULL, field_ts_json TEXT NOT NULL, rev INTEGER NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE applied_mutations (mutation_id TEXT PRIMARY KEY, client_id TEXT NOT NULL, applied_at TEXT NOT NULL);
      `);
      v1.prepare('INSERT INTO sync_meta (key, value) VALUES (?, ?)').run('schema_version', '1');
      v1.prepare('INSERT INTO sync_meta (key, value) VALUES (?, ?)').run('current_rev', '5');
      v1.prepare('INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?)').run(
        '2026-12-12',
        JSON.stringify({ steps: 5000, activeDurationMs: 3_000_000 }),
        JSON.stringify({ steps: '2026-12-12T12:00:00.000Z' }),
        5,
        '2026-12-12T12:00:00.000Z',
        null,
      );
      v1.prepare('INSERT INTO settings VALUES (?, ?, ?, ?, ?)').run(
        'pedometerDisplay',
        JSON.stringify({ theme: 'dark' }),
        JSON.stringify({ theme: '2026-12-12T12:00:00.000Z' }),
        4,
        '2026-12-12T12:00:00.000Z',
      );
      v1.close();

      // Reopen via openDatabase -> auto-migrates to v2
      const db = openDatabase(dbPath);
      try {
        const version = db.prepare("SELECT value FROM sync_meta WHERE key = 'schema_version'").get();
        assert.equal(version.value, '2');

        const repo = createRepository(db);
        assert.equal(repo.getCurrentRev(), 5);
        assert.equal(repo.getEntry('2026-12-12').data.steps, 5000);
        assert.equal(repo.getFullSettingsObject().pedometerDisplay.theme, 'dark');

        // Verify v2 tables exist and work
        const mRes = repo.upsertMinuteBuckets('2026-12-12', [[480, 100, 60_000]], '2026-12-12T13:00:00.000Z');
        assert.equal(mRes.changed, true);
        assert.equal(mRes.record.rev, 6);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('serves GET/PUT /api/v1/precision/:dateKey with sanitization, LWW, and union-max merge', async () => {
    const { app, baseUrl } = await startTestApp({ apiToken: 'tok-prec' });
    const headers = { Authorization: 'Bearer tok-prec', 'Content-Type': 'application/json' };
    try {
      // Unauthenticated request rejected
      const unauth = await fetch(`${baseUrl}/api/v1/precision/2026-12-13`);
      assert.equal(unauth.status, 401);

      // Missing day returns empty buckets cleanly
      const emptyRes = await fetch(`${baseUrl}/api/v1/precision/2026-12-13`, { headers });
      assert.equal(emptyRes.status, 200);
      const emptyJson = await emptyRes.json();
      assert.deepEqual(emptyJson.buckets, []);

      // PUT minute buckets (with duplicate + zero entries that get sanitized)
      const put1 = await fetch(`${baseUrl}/api/v1/precision/2026-12-13`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          buckets: [[492, 60, 35_000], [492, 40, 25_000], [493, 0, 0]],
          clientUpdatedAt: '2026-12-13T09:00:00.000Z',
        }),
      });
      assert.equal(put1.status, 200);
      const p1Json = await put1.json();
      assert.equal(p1Json.changed, true);
      assert.deepEqual(p1Json.record.buckets, [[492, 100, 60_000]]);

      // Stale PUT (merge: false) is ignored by LWW
      const putStale = await fetch(`${baseUrl}/api/v1/precision/2026-12-13`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          buckets: [[500, 50, 30_000]],
          clientUpdatedAt: '2026-12-13T08:30:00.000Z',
        }),
      });
      assert.equal((await putStale.json()).changed, false);

      // Union-max merge preserves both devices' active minutes
      const putMerge = await fetch(`${baseUrl}/api/v1/precision/2026-12-13`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          buckets: [[492, 80, 45_000], [500, 120, 60_000]],
          merge: true,
          clientUpdatedAt: '2026-12-13T08:45:00.000Z',
        }),
      });
      const pMergeJson = await putMerge.json();
      assert.equal(pMergeJson.changed, true);
      assert.deepEqual(pMergeJson.record.buckets, [
        [492, 100, 60_000],
        [500, 120, 60_000],
      ]);

      const getRes = await fetch(`${baseUrl}/api/v1/precision/2026-12-13`, { headers });
      const getJson = await getRes.json();
      assert.deepEqual(getJson.buckets, [
        [492, 100, 60_000],
        [500, 120, 60_000],
      ]);
    } finally {
      await app.close();
    }
  });

  it('supports full /api/v1/walks CRUD, lazy /track loading, GPX 1.1 export, and tombstone deletion', async () => {
    const { app, baseUrl } = await startTestApp();
    try {
      const points = makeSampleTrack('2026-12-13T08:00:00.000Z');
      const createRes = await fetch(`${baseUrl}/api/v1/walks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'walk-morning-1',
          dateKey: '2026-12-13',
          startedAt: '2026-12-13T08:00:00.000Z',
          endedAt: '2026-12-13T08:15:00.000Z',
          meta: {
            title: 'Morning Park Loop',
            notes: 'Crisp weather',
            steps: 22,
            activeDurationMs: 10_000,
            pausedDurationMs: 0,
            source: 'gps',
          },
          trackPoints: points,
          clientUpdatedAt: '2026-12-13T08:15:05.000Z',
        }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json();
      assert.equal(created.walk.id, 'walk-morning-1');
      assert.ok(created.walk.meta.gpsDistanceM > 20);
      assert.ok(typeof created.walk.meta.polyline === 'string' && created.walk.meta.polyline.length > 0);
      assert.equal(created.walk.meta.pointCount, 3);
      assert.ok(created.walk.meta.bbox);

      // List returns lightweight summaries only (no raw points array)
      const listRes = await fetch(`${baseUrl}/api/v1/walks?from=2026-12-13&to=2026-12-13`);
      const listJson = await listRes.json();
      assert.equal(listJson.walks.length, 1);
      assert.equal(listJson.walks[0].points, undefined);

      // Lazy-load full track
      const trackRes = await fetch(`${baseUrl}/api/v1/walks/walk-morning-1/track`);
      assert.equal(trackRes.status, 200);
      const trackJson = await trackRes.json();
      assert.equal(trackJson.sessionId, 'walk-morning-1');
      assert.equal(trackJson.encoding, 'delta-v1-gzip');
      assert.equal(trackJson.pointCount, 3);
      assert.equal(trackJson.points.length, 3);
      assert.equal(trackJson.points[2].cumSteps, 22);

      // PATCH title & notes without touching track
      const patchRes = await fetch(`${baseUrl}/api/v1/walks/walk-morning-1`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Sunrise Loop & Coffee',
          notes: 'Updated note',
          clientUpdatedAt: '2026-12-13T08:20:00.000Z',
        }),
      });
      assert.equal(patchRes.status, 200);
      const patched = await patchRes.json();
      assert.equal(patched.walk.meta.title, 'Sunrise Loop & Coffee');
      assert.equal(patched.walk.meta.notes, 'Updated note');

      // GPX 1.1 download
      const gpxRes = await fetch(`${baseUrl}/api/v1/walks/walk-morning-1.gpx`);
      assert.equal(gpxRes.status, 200);
      assert.match(gpxRes.headers.get('content-type') || '', /application\/gpx\+xml/);
      assert.match(gpxRes.headers.get('content-disposition') || '', /attachment; filename="walk-2026-12-13-walk-morning-1\.gpx"/);
      const gpxXml = await gpxRes.text();
      assert.match(gpxXml, /<name>Sunrise Loop &amp; Coffee<\/name>/);
      assert.match(gpxXml, /<pedometer:steps>22<\/pedometer:steps>/);

      // DELETE soft-deletes session and reclaims walk_tracks blob immediately
      const delRes = await fetch(
        `${baseUrl}/api/v1/walks/walk-morning-1?clientUpdatedAt=${encodeURIComponent('2026-12-13T08:30:00.000Z')}`,
        { method: 'DELETE' },
      );
      assert.equal(delRes.status, 200);
      const delJson = await delRes.json();
      assert.ok(delJson.walk.deletedAt);

      assert.equal((await fetch(`${baseUrl}/api/v1/walks/walk-morning-1`)).status, 404);
      assert.equal((await fetch(`${baseUrl}/api/v1/walks/walk-morning-1/track`)).status, 404);
      const rawTrackRow = app.db.prepare('SELECT * FROM walk_tracks WHERE session_id = ?').get('walk-morning-1');
      assert.equal(rawTrackRow, undefined);
    } finally {
      await app.close();
    }
  });

  it('syncs minuteBuckets.put, walk.upsert, walk.patchMeta, and walk.delete via POST /api/v1/sync with changedMinuteDates', async () => {
    const { app, baseUrl } = await startTestApp();
    try {
      const startIso = '2026-12-13T10:00:00.000Z';
      const points = makeSampleTrack(startIso);
      const compactTrack = encodeCompactTrack(startIso, points);

      // Client A pushes minute buckets + walk session with compactTrack
      const rA1 = await fetch(`${baseUrl}/api/v1/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Client-Id': 'phone-a' },
        body: JSON.stringify({
          clientId: 'phone-a',
          lastSyncedRev: 0,
          mutations: [
            {
              id: 'mut-min-1',
              type: 'minuteBuckets.put',
              dateKey: '2026-12-13',
              buckets: [[600, 105, 58_000], [601, 112, 60_000]],
              clientUpdatedAt: '2026-12-13T10:05:00.000Z',
            },
            {
              id: 'mut-walk-1',
              type: 'walk.upsert',
              walkId: 'walk-sync-1',
              dateKey: '2026-12-13',
              startedAt: startIso,
              endedAt: '2026-12-13T10:15:00.000Z',
              meta: { title: 'Sync Walk', steps: 22 },
              compactTrack,
              clientUpdatedAt: '2026-12-13T10:16:00.000Z',
            },
          ],
        }),
      });
      assert.equal(rA1.status, 200);
      const sA1 = await rA1.json();
      assert.deepEqual(sA1.appliedMutationIds, ['mut-min-1', 'mut-walk-1']);
      assert.equal(sA1.rejectedMutations.length, 0);
      assert.deepEqual(sA1.changedMinuteDates, ['2026-12-13']);
      assert.equal(sA1.changes.walkSessions.length, 1);
      assert.equal(sA1.changes.walkSessions[0].id, 'walk-sync-1');
      // Verify sync never embeds raw points or minute buckets inside entries
      assert.equal(sA1.changes.walkSessions[0].points, undefined);
      assert.equal(sA1.changes.entries.length, 0);

      // Client B pulls from rev 0 -> gets walk summary + changedMinuteDates, then lazy-fetches track & minutes
      const rB1 = await fetch(`${baseUrl}/api/v1/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Client-Id': 'desktop-b' },
        body: JSON.stringify({ clientId: 'desktop-b', lastSyncedRev: 0, mutations: [] }),
      });
      const sB1 = await rB1.json();
      assert.deepEqual(sB1.changedMinuteDates, ['2026-12-13']);
      assert.equal(sB1.changes.walkSessions.length, 1);

      const trackOnB = await (await fetch(`${baseUrl}/api/v1/walks/walk-sync-1/track`)).json();
      assert.equal(trackOnB.points.length, 3);

      // Client B renames walk via walk.patchMeta, then deletes it via walk.delete
      const rB2 = await fetch(`${baseUrl}/api/v1/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Client-Id': 'desktop-b' },
        body: JSON.stringify({
          clientId: 'desktop-b',
          lastSyncedRev: sB1.serverRev,
          mutations: [
            {
              id: 'mut-walk-patch',
              type: 'walk.patchMeta',
              walkId: 'walk-sync-1',
              title: 'Renamed on Desktop',
              notes: 'Great route',
              clientUpdatedAt: '2026-12-13T10:20:00.000Z',
            },
          ],
        }),
      });
      const sB2 = await rB2.json();
      assert.equal(sB2.changes.walkSessions[0].meta.title, 'Renamed on Desktop');

      const rB3 = await fetch(`${baseUrl}/api/v1/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Client-Id': 'desktop-b' },
        body: JSON.stringify({
          clientId: 'desktop-b',
          lastSyncedRev: sB2.serverRev,
          mutations: [
            {
              id: 'mut-walk-del',
              type: 'walk.delete',
              walkId: 'walk-sync-1',
              clientUpdatedAt: '2026-12-13T10:25:00.000Z',
            },
          ],
        }),
      });
      const sB3 = await rB3.json();
      assert.ok(sB3.changes.walkSessions[0].deletedAt);

      // Client A pulls delta -> receives walk tombstone and no duplicate changedMinuteDates
      const rA2 = await fetch(`${baseUrl}/api/v1/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Client-Id': 'phone-a' },
        body: JSON.stringify({ clientId: 'phone-a', lastSyncedRev: sA1.serverRev, mutations: [] }),
      });
      const sA2 = await rA2.json();
      assert.deepEqual(sA2.changedMinuteDates, []);
      assert.equal(sA2.changes.walkSessions.length, 1);
      assert.ok(sA2.changes.walkSessions[0].deletedAt);
    } finally {
      await app.close();
    }
  });

  it('creates lean JSON backups alongside full-fidelity VACUUM INTO .db.gz snapshots and rotates them', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ped-v2-backup-'));
    const dbPath = path.join(tmpDir, 'pedometer.db');
    const backupDir = path.join(tmpDir, 'backups');
    const restoredDbPath = path.join(tmpDir, 'restored.db');

    const db = openDatabase(dbPath);
    try {
      const repo = createRepository(db);
      const hourly = new Array(24).fill(0);
      hourly[8] = 1200;
      repo.patchEntryFields('2026-12-13', { hourlySteps: hourly }, '2026-12-13T09:00:00.000Z');
      repo.patchSettings({ pedometerDisplay: { theme: 'dark' } }, '2026-12-13T09:00:00.000Z');
      repo.upsertMinuteBuckets('2026-12-13', [[480, 110, 60_000]], '2026-12-13T09:00:00.000Z');
      repo.upsertWalkSession(
        'walk-bkp-1',
        {
          dateKey: '2026-12-13',
          startedAt: '2026-12-13T08:00:00.000Z',
          endedAt: '2026-12-13T08:10:00.000Z',
          meta: { title: 'Backup Walk', steps: 22 },
        },
        '2026-12-13T08:11:00.000Z',
        { trackPoints: makeSampleTrack('2026-12-13T08:00:00.000Z') },
      );

      // Run backups across 3 days with keepBackups: 2
      backupOncePerDay(repo, { backupDir, keepBackups: 2, now: new Date('2026-12-11T10:00:00Z') });
      backupOncePerDay(repo, { backupDir, keepBackups: 2, now: new Date('2026-12-12T10:00:00Z') });
      backupOncePerDay(repo, { backupDir, keepBackups: 2, now: new Date('2026-12-13T10:00:00Z') });

      const files = fs.readdirSync(backupDir).sort();
      assert.deepEqual(files, [
        'pedometer-2026-12-12.db.gz',
        'pedometer-2026-12-12.json',
        'pedometer-2026-12-13.db.gz',
        'pedometer-2026-12-13.json',
      ]);

      // Lean JSON backup strictly holds entries + settings (no walks/minuteBuckets bloat)
      const jsonDoc = JSON.parse(fs.readFileSync(path.join(backupDir, 'pedometer-2026-12-13.json'), 'utf8'));
      assert.equal(jsonDoc.entries['2026-12-13'].steps, 1200);
      assert.equal(jsonDoc.settings.pedometerDisplay.theme, 'dark');
      assert.equal(jsonDoc.minuteBuckets, undefined);
      assert.equal(jsonDoc.walkSessions, undefined);

      // Decompress .db.gz snapshot and verify all v2 tables are intact
      const gzBytes = fs.readFileSync(path.join(backupDir, 'pedometer-2026-12-13.db.gz'));
      fs.writeFileSync(restoredDbPath, zlib.gunzipSync(gzBytes));

      const restoredDb = new DatabaseSync(restoredDbPath);
      try {
        const restoredRepo = createRepository(restoredDb);
        assert.equal(restoredRepo.getEntry('2026-12-13').data.steps, 1200);
        assert.deepEqual(restoredRepo.getMinuteBuckets('2026-12-13').buckets, [[480, 110, 60_000]]);
        assert.equal(restoredRepo.getWalkSession('walk-bkp-1').meta.title, 'Backup Walk');
        assert.equal(restoredRepo.getWalkTrack('walk-bkp-1').points.length, 3);
      } finally {
        restoredDb.close();
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
