import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createApp } from '../src/server/index.js';
import { createMemoryDb, openLocalDb } from '../public/js/db.js';
import {
  applyRemoteEntryChangesToNative,
  applyRemoteWalkChangesToNative,
  createLiveStepSyncThrottler,
  createSyncStore,
  diffEntryPatch,
  reconcileNativeHistory,
} from '../public/js/sync.js';
import { createNativeBridge, normalizePermissionsStatus } from '../public/js/native-bridge.js';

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

  it('reconciles Native SQLite history with IndexedDB without overwriting past manual edits', () => {
    const plan = reconcileNativeHistory({
      todayDateKey: '2026-12-12',
      nativeDays: [
        // Native has higher sensor count for today (walked after manual edit of 2000 -> 2150)
        {
          dateKey: '2026-12-12',
          hourlySteps: makeHourly(11, 2150),
          hourlyDurationMs: makeHourly(11, 1_290_000),
          pedometerSource: 'hardware',
        },
        // Native has stale higher count for a past day that was manually edited lower remotely
        {
          dateKey: '2026-12-11',
          hourlySteps: makeHourly(9, 8000),
          hourlyDurationMs: makeHourly(9, 4_800_000),
          pedometerSource: 'hardware',
        },
        // Native has offline sensor steps for a day missing from IndexedDB
        {
          dateKey: '2026-12-10',
          hourlySteps: makeHourly(14, 5400),
          hourlyDurationMs: makeHourly(14, 3_240_000),
          pedometerSource: 'hardware',
        },
      ],
      docEntries: {
        '2026-12-12': {
          steps: 2000,
          activeDurationMs: 1_200_000,
          hourlySteps: makeHourly(11, 2000),
          hourlyDurationMs: makeHourly(11, 1_200_000),
          pedometerSource: 'manual',
        },
        '2026-12-11': {
          steps: 4500,
          activeDurationMs: 2_700_000,
          hourlySteps: makeHourly(9, 4500),
          hourlyDurationMs: makeHourly(9, 2_700_000),
          pedometerSource: 'manual',
        },
        // Historical day from another device missing from native SQLite
        '2026-12-08': {
          steps: 7100,
          activeDurationMs: 4_260_000,
          hourlySteps: makeHourly(17, 7100),
          hourlyDurationMs: makeHourly(17, 4_260_000),
          pedometerSource: 'hardware',
        },
      },
    });

    // Today's extra sensor steps + missing offline day go up to IndexedDB/Server
    assert.equal(plan.toCommitToStore['2026-12-12']?.steps, 2150);
    assert.equal(plan.toCommitToStore['2026-12-10']?.steps, 5400);
    // Past day manual edit is NOT overwritten upward; instead pushed down to native SQLite
    assert.equal(plan.toCommitToStore['2026-12-11'], undefined);
    assert.equal(plan.toReplaceInNative.length, 1);
    assert.equal(plan.toReplaceInNative[0].dateKey, '2026-12-11');
    assert.equal(plan.toReplaceInNative[0].hourlySteps[9], 4500);
    // Missing remote historical day is scheduled for additive native import
    assert.equal(plan.toImportIntoNative.length, 1);
    assert.equal(plan.toImportIntoNative[0].dateKey, '2026-12-08');
  });

  it('throttles live step sync commits by 20-step threshold, timer interval, and explicit flush/cancel', async () => {
    const commits = [];
    const throttler = createLiveStepSyncThrottler({
      stepThreshold: 20,
      intervalMs: 40,
      onCommit: async (dateKey, entry) => {
        commits.push({ dateKey, steps: entry.steps });
      },
    });

    throttler.seed('2026-12-12', 100);

    // +5 steps -> buffered, not committed yet
    await throttler.record('2026-12-12', { hourlySteps: makeHourly(10, 105), hourlyDurationMs: makeHourly(10, 63_000) });
    assert.equal(commits.length, 0);
    assert.equal(throttler.hasPending(), true);

    // +20 steps total (120) -> crosses threshold, commits immediately
    await throttler.record('2026-12-12', { hourlySteps: makeHourly(10, 120), hourlyDurationMs: makeHourly(10, 72_000) });
    assert.equal(commits.length, 1);
    assert.equal(commits[0].steps, 120);

    // +3 steps -> flushed after intervalMs timer fires
    await throttler.record('2026-12-12', { hourlySteps: makeHourly(10, 123), hourlyDurationMs: makeHourly(10, 73_800) });
    assert.equal(commits.length, 1);
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(commits.length, 2);
    assert.equal(commits[1].steps, 123);

    // +4 steps then cancel (manual edit) -> does not commit stale live steps
    await throttler.record('2026-12-12', { hourlySteps: makeHourly(10, 127), hourlyDurationMs: makeHourly(10, 76_200) });
    throttler.cancel('2026-12-12', 500);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(commits.length, 2);

    // +5 steps then explicit flush (STOP / pause) -> commits immediately
    await throttler.record('2026-12-12', { hourlySteps: makeHourly(10, 505), hourlyDurationMs: makeHourly(10, 303_000) });
    await throttler.flush();
    assert.equal(commits.length, 3);
    assert.equal(commits[2].steps, 505);
    throttler.destroy();
  });

  it('wires Capacitor native bridge strictly when isNativePlatform() is true and pushes remote server edits down to native SQLite', async () => {
    const pluginCalls = [];
    const pluginListeners = new Map();
    const appListeners = new Map();

    const mockCapacitor = {
      isNativePlatform: () => true,
      Plugins: {
        Pedometer: {
          async getCapabilities() {
            return { hasHardwareStepCounter: true, hasStepDetector: true, hasAccelerometer: true, recommendedMode: 'hardware', availableModes: ['hardware', 'software_normal', 'software_saving'], suggestStepDetectorOverride: false, apiLevel: 36 };
          },
          async getStatus() {
            return { isTracking: true, serviceRunning: true, trackingMode: 'hardware', activeSensorName: 'Goldfish Step Counter', todayDateKey: '2026-12-12', todaySteps: 300, todayDurationMs: 180_000, sensorWarning: null };
          },
          async getConfig() {
            return { trackingMode: 'hardware', isTracking: true, sensitivityNormal: 50, sensitivitySaving: 50 };
          },
          async startTracking() { return { started: true, isTracking: true }; },
          async stopTracking() { return { stopped: true, isTracking: false }; },
          async updateConfig(cfg) {
            pluginCalls.push({ method: 'updateConfig', args: cfg });
            return { ok: true };
          },
          async getDayData(args) { return { dateKey: args.dateKey, steps: 0, activeDurationMs: 0, hourlySteps: new Array(24).fill(0), hourlyDurationMs: new Array(24).fill(0) }; },
          async getAllHistory() { return { days: [] }; },
          async replaceDayHourly(args) {
            pluginCalls.push({ method: 'replaceDayHourly', args });
            return { ok: true };
          },
          async importAdditiveHistory(args) {
            pluginCalls.push({ method: 'importAdditiveHistory', args });
            return { ok: true, added: args.days.length };
          },
          async shareScreenshot(args) {
            pluginCalls.push({ method: 'shareScreenshot', args });
            return { ok: true };
          },
          async getPermissionsStatus() {
            return { activityRecognitionGranted: true, notificationsGranted: false, exactAlarmsGranted: true, batteryOptimizationIgnored: false, apiLevel: 36 };
          },
          async requestActivityRecognition() {
            return { activityRecognitionGranted: true, notificationsGranted: false, exactAlarmsGranted: true, batteryOptimizationIgnored: false, apiLevel: 36 };
          },
          async requestNotifications() {
            return { activityRecognitionGranted: true, notificationsGranted: true, exactAlarmsGranted: true, batteryOptimizationIgnored: false, apiLevel: 36 };
          },
          async openExactAlarmSettings() { return { ok: true }; },
          async openBatteryOptimizationSettings() { return { ok: true }; },
          async openAppSettings() { return { ok: true }; },
          addListener(eventName, cb) {
            pluginListeners.set(eventName, cb);
            return Promise.resolve({ remove: () => pluginListeners.delete(eventName) });
          },
        },
        App: {
          addListener(eventName, cb) {
            appListeners.set(eventName, cb);
            return Promise.resolve({ remove: () => appListeners.delete(eventName) });
          },
        },
      },
    };

    const nativeBridge = createNativeBridge({ capacitor: mockCapacitor });
    assert.equal(nativeBridge.isNativeAndroid(), true);
    // Browser simulator helpers must NOT exist on Capacitor native bridge
    assert.equal(nativeBridge.simulatorAddSteps, undefined);

    // Permissions normalization populates both native booleans and web aliases
    const perms = await nativeBridge.getPermissionsStatus();
    assert.equal(perms.activityRecognitionGranted, true);
    assert.equal(perms.activityRecognition, 'granted');
    assert.equal(perms.notificationsGranted, false);
    assert.equal(perms.canScheduleExactAlarms, true);
    assert.equal(perms.ignoringBatteryOptimizations, false);
    assert.equal(normalizePermissionsStatus({ activityRecognition: 'denied' }).activityRecognitionGranted, false);

    // updateNativeConfig strips isTracking so config sync never kills an active background service
    await nativeBridge.updateNativeConfig({ trackingMode: 'software_normal', isTracking: false, sensitivityNormal: 70 });
    assert.equal('isTracking' in pluginCalls[0].args, false);
    assert.equal(pluginCalls[0].args.sensitivityNormal, 70);

    // Live native events & App resume listener work cleanly
    const stepEvents = [];
    const appStates = [];
    const unsubStep = nativeBridge.onStepUpdate((e) => stepEvents.push(e));
    const unsubApp = nativeBridge.onAppStateChange((s) => appStates.push(s));
    pluginListeners.get('stepUpdate')({ dateKey: '2026-12-12', hour: 10, todaySteps: 345, todayDurationMs: 207_000, hourlySteps: makeHourly(10, 345), hourlyDurationMs: makeHourly(10, 207_000) });
    assert.equal(stepEvents.length, 1);
    assert.equal(stepEvents[0].steps, 345);

    appListeners.get('appStateChange')({ isActive: false });
    appListeners.get('resume')();
    assert.deepEqual(appStates, [{ isActive: false }, { isActive: true }]);
    unsubStep();
    unsubApp();

    // End-to-end bidirectional sync: Desktop edits a day -> Android pulls -> remoteEntryChanges updates Native SQLite
    const { app, baseUrl } = await startTestServer();
    const androidStore = createSyncStore({
      memoryOnly: true,
      enableSse: false,
      config: { serverUrl: baseUrl, clientId: 'android-1', isNative: true },
    });
    const desktopStore = createSyncStore({
      memoryOnly: true,
      enableSse: false,
      config: { serverUrl: baseUrl, clientId: 'desktop-1', isNative: false },
    });

    try {
      await androidStore.init();
      await desktopStore.init();

      let appliedToNative = 0;
      androidStore.onRemoteChange(async (_doc, details) => {
        appliedToNative += await applyRemoteEntryChangesToNative(nativeBridge, details?.remoteEntryChanges);
      });

      // Android pushes its own native steps -> self-echo must NOT overwrite native SQLite
      await androidStore.commitEntry('2026-12-12', {
        hourlySteps: makeHourly(10, 1200),
        hourlyDurationMs: makeHourly(10, 720_000),
        pedometerSource: 'hardware',
      }, { immediateSync: false });
      await androidStore.syncNow();
      assert.equal(appliedToNative, 0);

      // Desktop pulls Android steps, then edits a past day
      await desktopStore.syncNow();
      assert.equal(desktopStore.doc.entries['2026-12-12'].steps, 1200);

      await desktopStore.commitEntry('2026-12-11', {
        hourlySteps: makeHourly(16, 4321),
        hourlyDurationMs: makeHourly(16, 2_592_600),
        pedometerSource: 'manual',
      }, { immediateSync: false });
      await desktopStore.syncNow();

      // Android pulls desktop's remote edit -> written down into Native SQLite via replaceDayHourly
      await androidStore.syncNow();
      assert.equal(appliedToNative, 1);
      const replaceCall = pluginCalls.find((c) => c.method === 'replaceDayHourly' && c.args.dateKey === '2026-12-11');
      assert.ok(replaceCall);
      assert.equal(replaceCall.args.hourlySteps[16], 4321);
    } finally {
      androidStore.destroy();
      desktopStore.destroy();
      await app.close();
    }
  });

  it('supports IndexedDB v2 minuteBuckets, walkSessions, LRU-capped walkTracks, and lazy-load delta sync', async () => {
    const db = await openLocalDb({ memoryOnly: true, maxCachedTracks: 2 });
    assert.equal(db.dbVersion, 2);

    await db.putMinuteBuckets('2026-12-13', [[480, 110, 58_000], [481, 105, 57_000]]);
    await db.putWalkTrack({ sessionId: 'w-1', startedAt: '2026-12-13T08:00:00.000Z', points: [{ lat: 37.77, lon: -122.46, tsMs: 1000, cumSteps: 0 }] });
    await new Promise((r) => setTimeout(r, 5));
    await db.putWalkTrack({ sessionId: 'w-2', startedAt: '2026-12-13T09:00:00.000Z', points: [{ lat: 37.78, lon: -122.45, tsMs: 2000, cumSteps: 0 }] });
    await new Promise((r) => setTimeout(r, 5));
    // Touch w-1 so w-2 becomes LRU, then insert w-3 -> w-2 evicted
    assert.ok(await db.getWalkTrack('w-1'));
    await new Promise((r) => setTimeout(r, 5));
    await db.putWalkTrack({ sessionId: 'w-3', startedAt: '2026-12-13T10:00:00.000Z', points: [{ lat: 37.79, lon: -122.44, tsMs: 3000, cumSteps: 0 }] });

    assert.ok(await db.getWalkTrack('w-1'));
    assert.equal(await db.getWalkTrack('w-2'), null);
    assert.ok(await db.getWalkTrack('w-3'));

    // loadSnapshot must NOT eagerly load minuteBuckets or walkTracks into RAM
    const snap = await db.loadSnapshot();
    assert.equal('minuteBuckets' in snap, false);
    assert.equal('walkTracks' in snap, false);
    assert.deepEqual(snap.walkSessions, {});

    // Bidirectional multi-client sync for minuteBuckets + walk.upsert / walk.patchMeta / walk.delete + lazy load
    const { app, baseUrl } = await startTestServer();
    const clientA = createSyncStore({
      memoryOnly: true,
      enableSse: false,
      config: { serverUrl: baseUrl, clientId: 'phone-a', isNative: false },
    });
    const clientB = createSyncStore({
      memoryOnly: true,
      enableSse: false,
      config: { serverUrl: baseUrl, clientId: 'desktop-b', isNative: false },
    });

    try {
      await clientA.init();
      await clientB.init();

      let remoteDetailsB = null;
      clientB.onRemoteChange((_doc, details) => { remoteDetailsB = details; });

      const startMs = Date.parse('2026-12-13T08:10:00.000Z');
      const walkPoints = [
        { tsMs: startMs, lat: 37.7726, lon: -122.4602, altM: 72, accuracyM: 6, cumSteps: 0 },
        { tsMs: startMs + 60_000, lat: 37.7735, lon: -122.4590, altM: 74, accuracyM: 5, cumSteps: 112 },
        { tsMs: startMs + 120_000, lat: 37.7742, lon: -122.4578, altM: 76, accuracyM: 5.5, cumSteps: 224 },
      ];

      await clientA.commitMinuteBuckets('2026-12-13', [[490, 112, 60_000], [491, 112, 60_000]], { immediateSync: false });
      await clientA.commitWalkSession({
        id: 'walk-test-1',
        dateKey: '2026-12-13',
        startedAt: '2026-12-13T08:10:00.000Z',
        endedAt: '2026-12-13T08:12:00.000Z',
        meta: { title: 'Park Loop', steps: 224, activeDurationMs: 120_000, gpsDistanceM: 280, polyline: 'abc' },
      }, walkPoints, { immediateSync: false });

      assert.equal(clientA.doc.walkSessions['walk-test-1'].meta.title, 'Park Loop');
      assert.equal(await clientA.syncNow(), true);

      // Client B syncs -> gets walkSessions summary + changedMinuteDates (without downloading full track/minutes yet)
      assert.equal(await clientB.syncNow(), true);
      assert.equal(clientB.doc.walkSessions['walk-test-1'].meta.title, 'Park Loop');
      assert.ok(remoteDetailsB.changedMinuteDates.includes('2026-12-13'));
      assert.ok(clientB.getStaleMinuteDates().includes('2026-12-13'));

      // Lazy-fetch day precision on Client B -> fetches from server and caches
      const precB = await clientB.loadDayPrecision('2026-12-13');
      assert.equal(precB.source, 'server');
      assert.deepEqual(precB.buckets, [[490, 112, 60_000], [491, 112, 60_000]]);
      assert.equal(clientB.getStaleMinuteDates().includes('2026-12-13'), false);

      // Second read hits local cache without hitting server
      const precCached = await clientB.loadDayPrecision('2026-12-13');
      assert.equal(precCached.source, 'cache');

      // Lazy-fetch full GPS track on Client B
      const trackB = await clientB.loadWalkTrack('walk-test-1');
      assert.equal(trackB.source, 'server');
      assert.equal(trackB.points.length, 3);
      assert.equal(trackB.points[2].cumSteps, 224);

      // Patch walk metadata on Client B -> syncs back to Client A
      await clientB.patchWalkMeta('walk-test-1', { title: 'Morning Park Loop', notes: 'Sunny' }, { immediateSync: false });
      assert.equal(clientB.doc.walkSessions['walk-test-1'].meta.title, 'Morning Park Loop');
      await clientB.syncNow();
      await clientA.syncNow();
      assert.equal(clientA.doc.walkSessions['walk-test-1'].meta.title, 'Morning Park Loop');
      assert.equal(clientA.doc.walkSessions['walk-test-1'].meta.notes, 'Sunny');

      // Delete walk on Client A -> tombstone propagates to Client B
      await clientA.deleteWalkSession('walk-test-1', { immediateSync: false });
      assert.equal(clientA.doc.walkSessions['walk-test-1'], undefined);
      await clientA.syncNow();
      await clientB.syncNow();
      assert.equal(clientB.doc.walkSessions['walk-test-1'], undefined);
    } finally {
      clientA.destroy();
      clientB.destroy();
      await app.close();
    }
  });

  it('exercises Browser GPS Walk Simulator with pause/resume segmentBreak and sparse minute dual-write', async () => {
    const bridge = createNativeBridge();
    bridge.setSimulatorWalking(false);

    const startRes = await bridge.startWalkSession({ title: 'Sim Park Walk' });
    assert.equal(startRes.started, true);
    assert.ok(startRes.sessionId);

    bridge.simulatorAdvanceWalkSeconds(8);
    await bridge.pauseWalkSession();
    const paused = await bridge.getActiveWalkSession();
    assert.equal(paused.active, true);
    assert.equal(paused.session.status, 'paused');

    await bridge.resumeWalkSession({ sessionId: startRes.sessionId });
    bridge.simulatorAdvanceWalkSeconds(8);

    const stopRes = await bridge.stopWalkSession({ title: 'Finished Sim Walk', notes: 'Great loop' });
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.discarded, false);
    assert.equal(stopRes.session.meta.title, 'Finished Sim Walk');
    assert.ok(stopRes.session.meta.steps > 10);
    assert.ok(stopRes.session.meta.gpsDistanceM > 10);
    assert.ok(stopRes.session.meta.polyline.length > 0);
    assert.ok(stopRes.points.some((p) => p.segmentBreak === true));

    // Passive daily step accumulator & sparse minute buckets received the walk steps cleanly
    const dayMin = await bridge.getDayMinuteBuckets(stopRes.session.dateKey);
    const totalMinSteps = dayMin.buckets.reduce((acc, [, s]) => acc + s, 0);
    assert.equal(totalMinSteps, stopRes.session.meta.steps);
  });

  it('mirrors remote walk metadata edits and tombstone deletions down to native Android SQLite', async () => {
    const calls = [];
    const mockBridge = {
      isNativeAndroid: () => true,
      async updateWalkMeta(sessionId, patch) {
        calls.push({ op: 'updateWalkMeta', sessionId, patch });
        return { ok: true };
      },
      async deleteWalkSession(sessionId) {
        calls.push({ op: 'deleteWalkSession', sessionId });
        return { ok: true };
      },
    };

    const applied = await applyRemoteWalkChangesToNative(mockBridge, [
      { id: 'w-1', meta: { title: 'Updated Loop', notes: 'From desktop' }, deletedAt: null },
      { id: 'w-2', meta: { title: 'Gone' }, deletedAt: '2026-12-13T07:05:00.000Z' },
    ]);
    assert.equal(applied, 2);
    assert.deepEqual(calls, [
      { op: 'updateWalkMeta', sessionId: 'w-1', patch: { title: 'Updated Loop', notes: 'From desktop' } },
      { op: 'deleteWalkSession', sessionId: 'w-2' },
    ]);
  });
});
