import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDatabase } from '../src/server/storage/db.js';
import { createRepository } from '../src/server/storage/repository.js';
import { backupOncePerDay } from '../src/server/storage/backup.js';

function makeHourly(hour, value) {
  const arr = new Array(24).fill(0);
  arr[hour] = value;
  return arr;
}

describe('SQLite storage repository', () => {
  it('enforces hourly sum invariant and sanitizes corrupt buckets on entry patch', () => {
    const db = openDatabase(':memory:');
    try {
      const repo = createRepository(db);
      const hourlySteps = makeHourly(8, 1250);
      hourlySteps[9] = -40; // sanitized to 0
      hourlySteps[17] = 2750;
      const hourlyDurationMs = makeHourly(8, 750_000);
      hourlyDurationMs[17] = 1_650_000;

      // Intentionally supply mismatched `steps` to verify server enforces sum(hourlySteps)
      const res = repo.patchEntryFields(
        '2026-12-12',
        {
          steps: 999_999,
          activeDurationMs: 123,
          hourlySteps,
          hourlyDurationMs,
          pedometerSource: 'hardware',
        },
        '2026-12-12T10:00:00.000Z',
      );

      assert.equal(res.changed, true);
      assert.equal(res.entry.rev, 1);
      assert.equal(res.entry.data.steps, 4000);
      assert.equal(res.entry.data.activeDurationMs, 2_400_000);
      assert.equal(res.entry.data.hourlySteps[9], 0);
      assert.equal(res.entry.data.pedometerSource, 'hardware');
      assert.equal(res.entry.deletedAt, null);
    } finally {
      db.close();
    }
  });

  it('resolves field-level LWW conflicts properly', () => {
    const db = openDatabase(':memory:');
    try {
      const repo = createRepository(db);
      repo.patchEntryFields(
        '2026-12-12',
        { hourlySteps: makeHourly(8, 2000), pedometerSource: 'hardware' },
        '2026-12-12T12:00:00.000Z',
      );

      // Stale patch for hourlySteps (11:00) must be ignored
      const stale = repo.patchEntryFields(
        '2026-12-12',
        { hourlySteps: makeHourly(8, 500) },
        '2026-12-12T11:00:00.000Z',
      );
      assert.equal(stale.changed, false);
      assert.equal(repo.getEntry('2026-12-12').data.steps, 2000);

      // Newer patch for hourlyDurationMs only (12:05) merges cleanly without clobbering hourlySteps
      const partial = repo.patchEntryFields(
        '2026-12-12',
        { hourlyDurationMs: makeHourly(8, 1_200_000) },
        '2026-12-12T12:05:00.000Z',
      );
      assert.equal(partial.changed, true);
      assert.equal(partial.entry.data.steps, 2000);
      assert.equal(partial.entry.data.activeDurationMs, 1_200_000);
    } finally {
      db.close();
    }
  });

  it('supports tombstone deletion and prevents stale resurrection', () => {
    const db = openDatabase(':memory:');
    try {
      const repo = createRepository(db);
      repo.patchEntryFields(
        '2026-12-10',
        { hourlySteps: makeHourly(9, 1000), hourlyDurationMs: makeHourly(9, 600_000) },
        '2026-12-10T10:00:00.000Z',
      );

      const del = repo.deleteEntry('2026-12-10', '2026-12-10T11:00:00.000Z');
      assert.equal(del.changed, true);
      assert.equal(del.entry.deletedAt, '2026-12-10T11:00:00.000Z');
      assert.deepEqual(del.entry.data, {});

      // Active list excludes deleted entry; includeDeleted & sinceRev expose tombstone
      assert.equal(repo.listEntries({ includeDeleted: false }).length, 0);
      assert.equal(repo.listEntries({ includeDeleted: true }).length, 1);
      assert.equal(repo.listEntries({ sinceRev: 0 }).length, 1);

      // Older patch cannot resurrect deleted entry
      const stalePatch = repo.patchEntryFields(
        '2026-12-10',
        { hourlySteps: makeHourly(9, 500) },
        '2026-12-10T10:30:00.000Z',
      );
      assert.equal(stalePatch.changed, false);
      assert.ok(repo.getEntry('2026-12-10').deletedAt);

      // Newer patch cleanly resurrects entry
      const newerPatch = repo.patchEntryFields(
        '2026-12-10',
        { hourlySteps: makeHourly(10, 750) },
        '2026-12-10T12:00:00.000Z',
      );
      assert.equal(newerPatch.changed, true);
      assert.equal(newerPatch.entry.deletedAt, null);
      assert.equal(newerPatch.entry.data.steps, 750);
    } finally {
      db.close();
    }
  });

  it('patches settings with section/field LWW and supports merge & replace document import', () => {
    const db = openDatabase(':memory:');
    try {
      const repo = createRepository(db);
      repo.patchSettings(
        {
          pedometerProfile: { age: 30, weight: 70 },
          pedometerDisplay: { theme: 'dark', distanceUnit: 3 },
        },
        '2026-12-12T10:00:00.000Z',
      );

      // Stale age ignored; newer weight accepted
      repo.patchSettings({ pedometerProfile: { age: 25 } }, '2026-12-12T09:00:00.000Z');
      repo.patchSettings({ pedometerProfile: { weight: 72 } }, '2026-12-12T11:00:00.000Z');

      const settings = repo.getFullSettingsObject();
      assert.equal(settings.pedometerProfile.age, 30);
      assert.equal(settings.pedometerProfile.weight, 72);
      assert.equal(settings.pedometerDisplay.theme, 'dark');

      // Seed an entry and export full doc
      repo.patchEntryFields('2026-12-11', { hourlySteps: makeHourly(8, 3000) }, '2026-12-11T10:00:00.000Z');
      const exported = repo.getFullDocument();
      assert.equal(exported.entries['2026-12-11'].steps, 3000);
      assert.equal(exported.settings.pedometerProfile.weight, 72);

      // Merge import adds 2026-12-12 while keeping 2026-12-11
      repo.importDocument(
        {
          entries: { '2026-12-12': { hourlySteps: makeHourly(15, 1800) } },
          settings: { pedometerDisplay: { theme: 'light' } },
        },
        { mode: 'merge', updatedAt: '2026-12-12T15:00:00.000Z' },
      );
      assert.equal(repo.getEntry('2026-12-11').data.steps, 3000);
      assert.equal(repo.getEntry('2026-12-12').data.steps, 1800);
      assert.equal(repo.getFullSettingsObject().pedometerDisplay.theme, 'light');

      // Replace import soft-deletes removed entry (2026-12-11) and replaces settings
      repo.importDocument(
        {
          entries: { '2026-12-12': { hourlySteps: makeHourly(16, 4200), steps: 1 } },
          settings: { pedometerProfile: { age: 40 } },
        },
        { mode: 'replace', updatedAt: '2026-12-12T16:00:00.000Z' },
      );
      assert.ok(repo.getEntry('2026-12-11').deletedAt);
      assert.equal(repo.getEntry('2026-12-12').data.steps, 4200);
      assert.deepEqual(repo.getFullSettingsObject().pedometerProfile, { age: 40 });
    } finally {
      db.close();
    }
  });

  it('tracks idempotent mutations and creates/rotates daily JSON backups', () => {
    const db = openDatabase(':memory:');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ped-backup-test-'));
    try {
      const repo = createRepository(db);
      assert.equal(repo.hasMutation('m-1'), false);
      repo.recordMutation('m-1', 'client-a', '2020-01-01T00:00:00.000Z');
      assert.equal(repo.hasMutation('m-1'), true);
      repo.pruneOldMutations(30);
      assert.equal(repo.hasMutation('m-1'), false);

      // Daily backup creation + retention pruning
      const f1 = backupOncePerDay(repo, { backupDir: tmpDir, keepBackups: 2, now: new Date('2026-12-10T10:00:00Z') });
      const f1Dup = backupOncePerDay(repo, { backupDir: tmpDir, keepBackups: 2, now: new Date('2026-12-10T18:00:00Z') });
      const f2 = backupOncePerDay(repo, { backupDir: tmpDir, keepBackups: 2, now: new Date('2026-12-11T10:00:00Z') });
      const f3 = backupOncePerDay(repo, { backupDir: tmpDir, keepBackups: 2, now: new Date('2026-12-12T10:00:00Z') });

      assert.ok(f1);
      assert.equal(f1Dup, null);
      assert.ok(f2);
      assert.ok(f3);

      const remaining = fs.readdirSync(tmpDir).sort();
      assert.deepEqual(remaining, ['pedometer-2026-12-11.json', 'pedometer-2026-12-12.json']);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
