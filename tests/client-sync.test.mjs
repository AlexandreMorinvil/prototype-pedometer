import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createApp } from '../src/server/index.js';
import { createMemoryDb, openLocalDb } from '../public/js/db.js';
import { createSyncStore, diffEntryPatch } from '../public/js/sync.js';
import { createNativeBridge } from '../public/js/native-bridge.js';

async function startTestServer(overrides = {}) {
  const app = createApp({ dbFile: ':memory:', port: 0, host: '127.0.0.1', ...overrides });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return { app, baseUrl };
}

function makeHourly(hour, val) {
  const arr = new Array(24).fill(0);
  arr[hour] = val;
  return arr;
}

describe('Client IndexedDB Memory Fallback & Sync Engine', () => {
  it('persists entries, settings, outbox mutations, and sync cursor in db.js memory fallback', async () => {
    const db = await openLocalDb({ memoryOnly: true });
    assert.equal(db.isMemoryFallback, true);

    await db.putLocalEntry('2026-12-10', {
      steps: 4200,
      activeDurationMs: 2_520_000,
      hourlySteps: makeHourly(9, 4200),
      hourlyDurationMs: makeHourly(9, 2_520_000),
    });
    await db.putLocalSetting('pedometerDisplay', { theme: 'dark', distanceUnit: 3 });
    await db.saveOutboxMutation({ id: 'm-1', type: 'entry.patch', dateKey: '2026-12-10', createdAt: 100 });

    const snap1 = await db.loadSnapshot();
    assert.equal(snap1.entries['2026-12-10'].steps, 4200);
    assert.equal(snap1.settings.pedometerDisplay.theme, 'dark');
    assert.equal(snap1.outbox.length, 1);
    assert.equal(snap1.lastSyncedRev, 0);

    await db.applySyncResult({
      appliedMutationIds: ['m-1'],
      changes: {
        entries: [
          {
            dateKey: '2026-12-11',
            data: { steps: 1500, activeDurationMs: 900_000, hourlySteps: makeHourly(8, 1500), hourlyDurationMs: makeHourly(8, 900_000) },
            deletedAt: null,
          },
        ],
        settings: [{ section: 'pedometerProfile', value: { age: 35, weight: 72 } }],
      },
      serverRev: 4,
      syncedAt: '2026-12-12T00:00:00.000Z',
    });

    const snap2 = await db.loadSnapshot();
    assert.equal(snap2.outbox.length, 0);
    assert.equal(snap2.entries['2026-12-11'].steps, 1500);
    assert.equal(snap2.settings.pedometerProfile.age, 35);
    assert.equal(snap2.lastSyncedRev, 4);

    await db.deleteLocalEntry('2026-12-10');
    const snap3 = await db.loadSnapshot();
    assert.equal(snap3.entries['2026-12-10'], undefined);

    await db.clearCacheAndCursor();
    const snap4 = await db.loadSnapshot();
    assert.deepEqual(snap4.entries, {});
    assert.deepEqual(snap4.settings, {});
    assert.equal(snap4.lastSyncedRev, 0);
  });

  it('queues optimistic updates offline and syncs cleanly once reachable', async () => {
    const sharedDb = createMemoryDb();
    // Unconfigured native client -> local-only mode without throwing
    const offlineStore = createSyncStore({
      db: sharedDb,
      enableSse: false,
      config: { serverUrl: '', isNative: true, clientId: 'offline-dev' },
    });

    await offlineStore.init();
    assert.equal(offlineStore.getStatus().status, 'unconfigured');
    assert.equal(offlineStore.getStatus().pillClass, 'sync-warn');

    await offlineStore.commitEntry('2026-12-12', {
      hourlySteps: makeHourly(10, 3100),
      hourlyDurationMs: makeHourly(10, 1_860_000),
      pedometerSource: 'hardware',
    }, { immediateSync: false });
    await offlineStore.commitSettings({ pedometerDisplay: { theme: 'dark' } }, { immediateSync: false });

    // Optimistic doc immediately reflects local edits
    assert.equal(offlineStore.doc.entries['2026-12-12'].steps, 3100);
    assert.equal(offlineStore.doc.settings.pedometerDisplay.theme, 'dark');
    assert.equal(offlineStore.getStatus().pendingCount, 2);
    offlineStore.destroy();

    // Now start an in-memory server and connect another store backed by the same DB
    const { app, baseUrl } = await startTestServer();
    const onlineStore = createSyncStore({
      db: sharedDb,
      enableSse: false,
      config: { serverUrl: baseUrl, isNative: false, clientId: 'offline-dev' },
    });
    try {
      await onlineStore.init();
      assert.equal(onlineStore.getStatus().status, 'synced');
      assert.equal(onlineStore.getStatus().pillClass, 'sync-ok');
      assert.equal(onlineStore.getStatus().pendingCount, 0);
      assert.ok(onlineStore.getStatus().lastSyncedRev > 0);

      // Server now holds both the entry and settings
      const serverEntry = app.repo.getEntry('2026-12-12');
      assert.equal(serverEntry.data.steps, 3100);
      assert.equal(app.repo.getFullSettingsObject().pedometerDisplay.theme, 'dark');
    } finally {
      onlineStore.destroy();
      await app.close();
    }
  });

  it('performs bidirectional push/pull and delete tombstone sync between two clients', async () => {
    const { app, baseUrl } = await startTestServer({ apiToken: 'tok-abc' });
    const clientA = createSyncStore({
      memoryOnly: true,
      enableSse: false,
      config: { serverUrl: baseUrl, apiToken: 'tok-abc', clientId: 'client-a', isNative: false },
    });
    const clientB = createSyncStore({
      memoryOnly: true,
      enableSse: false,
      config: { serverUrl: baseUrl, apiToken: 'tok-abc', clientId: 'client-b', isNative: false },
    });

    try {
      await clientA.init();
      await clientB.init();

      let remoteUpdatesOnB = 0;
      clientB.onRemoteChange(() => { remoteUpdatesOnB += 1; });

      // Client A writes an entry and settings, then syncs
      await clientA.commitEntry('2026-12-11', {
        hourlySteps: makeHourly(15, 6400),
        hourlyDurationMs: makeHourly(15, 3_840_000),
        pedometerSource: 'software_normal',
      }, { immediateSync: false });
      await clientA.commitSettings({ pedometerProfile: { age: 41, weight: 80 } }, { immediateSync: false });

      const pushedA = await clientA.syncNow();
      assert.equal(pushedA, true);

      // Client B pulls and receives remote changes
      const pulledB = await clientB.syncNow();
      assert.equal(pulledB, true);
      assert.equal(remoteUpdatesOnB, 1);
      assert.equal(clientB.doc.entries['2026-12-11'].steps, 6400);
      assert.equal(clientB.doc.settings.pedometerProfile.age, 41);

      // Client A deletes 2026-12-11 and pushes
      await clientA.deleteEntry('2026-12-11', { immediateSync: false });
      assert.equal(clientA.doc.entries['2026-12-11'], undefined);
      await clientA.syncNow();

      // Client B pulls tombstone and removes entry locally
      await clientB.syncNow();
      assert.equal(clientB.doc.entries['2026-12-11'], undefined);
      assert.equal(remoteUpdatesOnB, 2);
    } finally {
      clientA.destroy();
      clientB.destroy();
      await app.close();
    }
  });

  it('computes field-level diffs cleanly via diffEntryPatch', () => {
    const patch = diffEntryPatch(
      { steps: 100, pedometerSource: 'hardware', extra: 'old' },
      { steps: 250, pedometerSource: 'hardware' },
    );
    assert.deepEqual(patch, { steps: 250, extra: null });
    assert.equal(diffEntryPatch({ steps: 100 }, { steps: 100 }), null);
  });

  it('exercises Browser Dev Simulator bridge contract in non-Capacitor environments', async () => {
    const bridge = createNativeBridge();
    assert.equal(bridge.isNativeAndroid(), false);

    const caps = await bridge.getCapabilities();
    assert.equal(caps.hasHardwareStepCounter, true);
    assert.deepEqual(caps.availableModes, ['hardware', 'software_normal', 'software_saving']);

    const updates = [];
    const warnings = [];
    const rollovers = [];
    const unsubStep = bridge.onStepUpdate((p) => updates.push(p));
    const unsubWarn = bridge.onSensorHealthWarning((w) => warnings.push(w));
    const unsubDate = bridge.onDateChanged((d) => rollovers.push(d));

    bridge.setSimulatorWalking(false);
    await bridge.startTracking();
    assert.equal((await bridge.getStatus()).isTracking, true);

    bridge.simulatorAddSteps(250, 150_000, '2026-12-12', 9);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].steps, 250);
    assert.equal(updates[0].hourlySteps[9], 250);

    const dayData = await bridge.getNativeDayData('2026-12-12');
    assert.equal(dayData.steps, 250);

    await bridge.replaceNativeDayHourly('2026-12-12', makeHourly(10, 600), makeHourly(10, 360_000));
    assert.equal((await bridge.getNativeDayData('2026-12-12')).steps, 600);

    const swCaps = bridge.setSimulatorCapabilities({ hasHardwareStepCounter: false });
    assert.deepEqual(swCaps.availableModes, ['software_normal', 'software_saving']);

    bridge.triggerSimulatorSensorWarning('Sensor stalled');
    assert.equal(warnings[0].message, 'Sensor stalled');

    bridge.triggerSimulatorDateRollover('2026-12-13');
    assert.equal(rollovers[0].todayDateKey, '2026-12-13');

    await bridge.stopTracking();
    assert.equal((await bridge.getStatus()).isTracking, false);
    unsubStep();
    unsubWarn();
    unsubDate();
  });
});
