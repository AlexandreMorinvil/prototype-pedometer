/**
 * Main Pedometer Web Application Controller.
 * Vanilla ES Modules — zero bundler / zero frontend dependencies.
 */
import {
  DISTANCE_UNITS,
  FIRST_DAY_OF_WEEK,
  MAP_TILE_PROVIDERS,
  SEX,
  SLEEP_MAX_INTERVALS,
  STEP_LENGTH_UNITS,
  TRACKING_MODES,
  WEIGHT_UNITS,
  normalizeSettings,
} from '../shared/pedometer-settings.js';
import {
  computeSummaryMetrics,
  formatDurationHMS,
  formatInteger,
} from '../shared/pedometer-metrics.js';
import {
  METRIC_INDEX,
  addDays,
  applyHourlyStepEdit,
  buildDailyBarSeries,
  buildDayCumulativeSeries,
  emptyHourlyArray,
  exportEntriesToCsv,
  fromDateKey,
  mergeRestoredCsv,
  monthRangeForDate,
  normalizeDayEntry,
  parseCsvWalkData,
  todayKey,
  weekRangeForDate,
} from '../shared/pedometer-calendar.js';
import {
  extractWalkingBouts,
  reconcileHourlyWithMinutes,
} from '../shared/pedometer-precision.js';
import {
  applyRemoteEntryChangesToNative,
  applyRemoteWalkChangesToNative,
  createLiveStepSyncThrottler,
  createMinuteBucketsSyncThrottler,
  createSyncStore,
  reconcileNativeHistory,
} from './sync.js';
import { nativeBridge, synthesizeMinuteBucketsFromHourly } from './native-bridge.js';
import {
  getMetricMeta,
  renderBarChart,
  renderDayCumulativeChart,
  renderDayPrecisionChart,
} from './charts.js';
import { createWalkMapController } from './walk-map.js';
import {
  buildActiveWalkHudHtml,
  buildDayActivityStripHtml,
  buildRecoveryBannerHtml,
  buildWalksTabHtml,
  formatWalkDistance,
  patchActiveWalkHudDom,
  renderWalkDetailView,
} from './walk-recorder.js';
import { shareSummarySnapshot } from './share.js';

const viewEl = document.getElementById('view');
const walkHudRoot = document.getElementById('walk-hud-root');
const modalRoot = document.getElementById('modal-root');
const toastsEl = document.getElementById('toasts');
const syncPillEl = document.getElementById('sync-pill');
const themeToggleEl = document.getElementById('theme-toggle');
const overflowBtnEl = document.getElementById('overflow-btn');
const overflowMenuEl = document.getElementById('overflow-menu');

const syncStore = createSyncStore();

const state = {
  route: 'day', // day | week | month | walks | walk-detail | settings
  activeWalkId: null,
  lastMainTab: 'day',
  anchorDateKey: todayKey(),
  dayGranularity: '1h', // 1h | 15m | 1m
  dayPrecision: { dateKey: null, buckets: [], loading: false },
  selectedMetric: METRIC_INDEX.STEPS,
  selectedChartIndex: null,
  activeWalk: null, // live recording or paused walk state
  recoveredWalk: null, // interrupted walk needing recovery banner
  hudExpanded: true,
  preferSvgMap: false,
  walkTrackCache: new Map(), // sessionId -> points[] in current session view
  capabilities: {
    hasHardwareStepCounter: true,
    hasStepDetector: true,
    hasAccelerometer: true,
    recommendedMode: TRACKING_MODES.HARDWARE,
    availableModes: [
      TRACKING_MODES.HARDWARE,
      TRACKING_MODES.SOFTWARE_NORMAL,
      TRACKING_MODES.SOFTWARE_SAVING,
    ],
    apiLevel: 35,
  },
  permissions: {
    activityRecognitionGranted: true,
    notificationsGranted: true,
    exactAlarmsGranted: true,
    batteryOptimizationIgnored: true,
    locationFineGranted: true,
    locationCoarseGranted: true,
    gpsProviderEnabled: true,
    apiLevel: 35,
    activityRecognition: 'granted',
    notifications: 'granted',
    locationFine: 'granted',
    locationCoarse: 'granted',
    canScheduleExactAlarms: true,
    ignoringBatteryOptimizations: true,
  },
  nativeStatus: {
    isTracking: false,
    serviceRunning: false,
    trackingMode: TRACKING_MODES.HARDWARE,
    activeSensorName: 'TYPE_STEP_COUNTER (Sim)',
    todayDateKey: todayKey(),
    todaySteps: 0,
    todayDurationMs: 0,
    sensorWarning: null,
  },
  liveTodayOverride: null,
  simDrawerOpen: true,
  sensorWarningDismissed: false,
  editModal: null,
  pendingExactAlarmField: null,
};

const liveStepThrottler = createLiveStepSyncThrottler({
  stepThreshold: 20,
  intervalMs: 30_000,
  async onCommit(dateKey, entry) {
    await syncStore.commitEntry(dateKey, entry);
    if (!liveStepThrottler.hasPending() && state.liveTodayOverride?.dateKey === dateKey) {
      state.liveTodayOverride = null;
    }
  },
});

const minuteBucketsThrottler = createMinuteBucketsSyncThrottler({
  intervalMs: 120_000,
  async onCommit(dateKey, buckets) {
    await syncStore.commitMinuteBuckets(dateKey, buckets, { merge: true });
  },
});

let nativeReconcilePromise = null;
let chartResizeObserver = null;
let hudMapController = null;
let detailMapController = null;
let hudUiTimer = null;
let precisionLoadToken = 0;
let walkTrackLoadToken = 0;

// --- Utilities ---

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function toast(message, kind = 'info', durationMs = 3000) {
  if (!toastsEl) return;
  const node = document.createElement('div');
  node.className = `toast${kind === 'error' ? ' toast-error' : kind === 'warn' ? ' toast-warn' : ''}`;
  node.textContent = message;
  toastsEl.appendChild(node);
  requestAnimationFrame(() => node.classList.add('show'));
  setTimeout(() => {
    node.classList.remove('show');
    setTimeout(() => node.remove(), 260);
  }, durationMs);
}

function getNormalizedSettings() {
  const locale = typeof navigator !== 'undefined' ? navigator.language : 'en-US';
  const normalized = normalizeSettings(syncStore.doc.settings, locale);
  const avail = state.capabilities?.availableModes;
  if (Array.isArray(avail) && avail.length > 0 && !avail.includes(normalized.pedometerTracking.trackingMode)) {
    normalized.pedometerTracking.trackingMode = state.capabilities.recommendedMode || avail[0];
  }
  return normalized;
}

function getAllEntriesMap() {
  const entries = { ...(syncStore.doc.entries || {}) };
  if (state.liveTodayOverride) {
    entries[state.liveTodayOverride.dateKey] = state.liveTodayOverride.entry;
  }
  return entries;
}

function getDayEntry(dateKey) {
  const map = getAllEntriesMap();
  return map[dateKey] ? normalizeDayEntry(map[dateKey]) : normalizeDayEntry({});
}

function getToday() {
  return state.nativeStatus.todayDateKey || todayKey();
}

function applyTheme(theme) {
  const normalized = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = normalized;
  try {
    localStorage.setItem('theme', normalized);
  } catch {
    // Ignore storage quota errors
  }
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', normalized === 'dark' ? '#1b1722' : '#c82333');
  const provider = getNormalizedSettings().pedometerDisplay.mapTileProvider;
  hudMapController?.setTheme(normalized, provider);
  detailMapController?.setTheme(normalized, provider);
}

function getAllWalkSessionsList() {
  return Object.values(syncStore.doc.walkSessions || {}).filter((w) => w && !w.deletedAt);
}

function getWalksForDate(dateKey) {
  return getAllWalkSessionsList()
    .filter((w) => w.dateKey === dateKey)
    .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
}

async function ensureDayPrecisionLoaded(dateKey, { forceRefresh = false } = {}) {
  if (!dateKey) return;
  const token = ++precisionLoadToken;
  state.dayPrecision.loading = true;
  try {
    const res = await syncStore.loadDayPrecision(dateKey, { nativeBridge, forceRefresh });
    if (token !== precisionLoadToken) return;
    state.dayPrecision = {
      dateKey,
      buckets: Array.isArray(res?.buckets) ? res.buckets : [],
      loading: false,
    };
    if (state.route === 'day' && state.anchorDateKey === dateKey && !state.editModal) {
      render();
    }
  } catch {
    if (token === precisionLoadToken) {
      state.dayPrecision = { dateKey, buckets: [], loading: false };
    }
  }
}

async function syncTodayMinuteBucketsNow({ immediate = false } = {}) {
  const today = getToday();
  if (typeof nativeBridge.getDayMinuteBuckets !== 'function') return;
  try {
    const res = await nativeBridge.getDayMinuteBuckets(today);
    const buckets = Array.isArray(res?.buckets) ? res.buckets : [];
    if (state.dayPrecision.dateKey === today) {
      state.dayPrecision = { dateKey: today, buckets, loading: false };
    }
    if (buckets.length > 0) {
      if (immediate) {
        await syncStore.commitMinuteBuckets(today, buckets, { merge: true });
      } else {
        minuteBucketsThrottler.record(today, buckets);
      }
    }
  } catch {
    // Non-fatal
  }
}

function downloadTextFile(filename, content, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatDateLabel(dateKey, includeWeekday = false) {
  const dt = fromDateKey(dateKey);
  const opts = includeWeekday
    ? { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }
    : { month: 'short', day: 'numeric', year: 'numeric' };
  return dt.toLocaleDateString(undefined, opts);
}

function formatWeekHeader(dateKeys, includeWeekday = false) {
  if (!dateKeys.length) return '';
  const start = fromDateKey(dateKeys[0]);
  const end = fromDateKey(dateKeys[dateKeys.length - 1]);
  const sameYear = start.getFullYear() === end.getFullYear();
  const startOpts = {
    ...(includeWeekday ? { weekday: 'short' } : {}),
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  };
  const endOpts = {
    ...(includeWeekday ? { weekday: 'short' } : {}),
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  };
  return `${start.toLocaleDateString(undefined, startOpts)} – ${end.toLocaleDateString(undefined, endOpts)}`;
}

function formatMonthHeader(dateKey) {
  const dt = fromDateKey(dateKey);
  return dt.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

function modeLabel(mode) {
  if (mode === TRACKING_MODES.HARDWARE) return 'Hardware Step Sensor';
  if (mode === TRACKING_MODES.SOFTWARE_SAVING) return 'Software Energy-Saving (5 Hz)';
  return 'Software Standard (50 Hz)';
}

function isSoftwareMode(mode) {
  return mode === TRACKING_MODES.SOFTWARE_NORMAL || mode === TRACKING_MODES.SOFTWARE_SAVING;
}

// --- Sync Pill UI ---

function renderSyncPill(statusSnapshot = syncStore.getStatus()) {
  if (!syncPillEl) return;
  syncPillEl.className = `sync-pill ${statusSnapshot.pillClass}`;
  const labelEl = syncPillEl.querySelector('.sync-label');
  if (labelEl) labelEl.textContent = statusSnapshot.label;
  const parts = [`Status: ${statusSnapshot.label}`];
  if (statusSnapshot.lastSyncedRev) parts.push(`Rev ${statusSnapshot.lastSyncedRev}`);
  if (statusSnapshot.pendingCount) parts.push(`${statusSnapshot.pendingCount} pending`);
  if (statusSnapshot.lastError) parts.push(statusSnapshot.lastError);
  syncPillEl.title = `${parts.join(' • ')} (click to sync)`;
}

// --- Period Navigation Helpers ---

function currentPeriodInfo(settings) {
  const today = getToday();
  const display = settings.pedometerDisplay;
  if (state.route === 'week') {
    const keys = weekRangeForDate(state.anchorDateKey, display.firstDayOfWeek);
    const todayWeek = weekRangeForDate(today, display.firstDayOfWeek);
    const canNext = keys[0] < todayWeek[0];
    const isCurrent = keys[0] === todayWeek[0];
    return {
      tabLabel: 'Week',
      dateKeys: keys,
      title: formatWeekHeader(keys, display.displayDayOfWeek),
      dateSlug: `${keys[0]}_to_${keys[keys.length - 1]}`,
      canNext,
      isCurrent,
    };
  }
  if (state.route === 'month') {
    const keys = monthRangeForDate(state.anchorDateKey);
    const curMonthPrefix = today.slice(0, 7);
    const viewMonthPrefix = state.anchorDateKey.slice(0, 7);
    const canNext = viewMonthPrefix < curMonthPrefix;
    const isCurrent = viewMonthPrefix === curMonthPrefix;
    return {
      tabLabel: 'Month',
      dateKeys: keys,
      title: formatMonthHeader(state.anchorDateKey),
      dateSlug: viewMonthPrefix,
      canNext,
      isCurrent,
    };
  }
  const canNext = state.anchorDateKey < today;
  const isCurrent = state.anchorDateKey === today;
  return {
    tabLabel: 'Day',
    dateKeys: [state.anchorDateKey],
    title: formatDateLabel(state.anchorDateKey, display.displayDayOfWeek),
    dateSlug: state.anchorDateKey,
    canNext,
    isCurrent,
  };
}

function navigatePeriod(delta) {
  const settings = getNormalizedSettings();
  const today = getToday();
  state.selectedChartIndex = null;

  if (state.route === 'week') {
    const next = addDays(state.anchorDateKey, delta * 7);
    const nextWeek = weekRangeForDate(next, settings.pedometerDisplay.firstDayOfWeek);
    const todayWeek = weekRangeForDate(today, settings.pedometerDisplay.firstDayOfWeek);
    state.anchorDateKey = nextWeek[0] > todayWeek[0] ? today : next;
  } else if (state.route === 'month') {
    const dt = fromDateKey(state.anchorDateKey);
    const target = new Date(dt.getFullYear(), dt.getMonth() + delta, 1);
    const targetKey = `${String(target.getFullYear()).padStart(4, '0')}-${String(target.getMonth() + 1).padStart(2, '0')}-01`;
    state.anchorDateKey = targetKey.slice(0, 7) > today.slice(0, 7) ? today : targetKey;
  } else {
    const next = addDays(state.anchorDateKey, delta);
    state.anchorDateKey = next > today ? today : next;
  }
  render();
}

function jumpToToday() {
  state.anchorDateKey = getToday();
  state.selectedChartIndex = null;
  render();
}

// --- Metric Aggregation for Active View ---

function computeViewData(settings, period) {
  const entries = getAllEntriesMap();
  const profile = settings.pedometerProfile;
  const distUnit = settings.pedometerDisplay.distanceUnit;
  const today = getToday();

  let totalSteps = 0;
  let totalDurationMs = 0;
  let dayPoints = [];
  let bars = [];

  if (state.route === 'day') {
    const entry = getDayEntry(state.anchorDateKey);
    totalSteps = entry.steps;
    totalDurationMs = entry.activeDurationMs;
    const isToday = state.anchorDateKey === today;
    const maxHour = isToday ? Math.min(24, new Date().getHours() + 1) : 24;
    dayPoints = buildDayCumulativeSeries(entry, profile, distUnit, state.selectedMetric, maxHour);
  } else {
    bars = buildDailyBarSeries(period.dateKeys, entries, profile, distUnit, state.selectedMetric, today);
    for (const b of bars) {
      totalSteps += b.steps;
      totalDurationMs += b.activeDurationMs;
    }
  }

  const summary = computeSummaryMetrics(totalSteps, totalDurationMs, profile, distUnit);
  const metricMeta = getMetricMeta(state.selectedMetric, distUnit);
  return { summary, metricMeta, dayPoints, bars };
}

// --- Live Step Persistence & Native Reconciliation ---

function flushLiveStepsNow() {
  return Promise.all([
    liveStepThrottler.flush(),
    minuteBucketsThrottler.flush(),
  ]);
}

function scheduleLiveStepCommit(dateKey, entry) {
  liveStepThrottler.record(dateKey, entry).catch(() => {});
}

async function reconcileNativeWithStore() {
  if (!nativeBridge.isNativeAndroid()) return;
  if (nativeReconcilePromise) return nativeReconcilePromise;

  nativeReconcilePromise = (async () => {
    try {
      const today = getToday();
      const historyRes = await nativeBridge.getAllNativeHistory();
      const nativeDays = historyRes?.days || [];
      const plan = reconcileNativeHistory({
        nativeDays,
        docEntries: syncStore.doc.entries || {},
        todayDateKey: today,
      });

      if (plan.toImportIntoNative.length > 0) {
        await nativeBridge.importAdditiveNativeHistory(plan.toImportIntoNative);
      }

      for (const item of plan.toReplaceInNative) {
        await nativeBridge.replaceNativeDayHourly(item.dateKey, item.hourlySteps, item.hourlyDurationMs);
      }

      if (Object.keys(plan.toCommitToStore).length > 0) {
        await syncStore.commitEntries(plan.toCommitToStore);
      }

      const todayEntry = getDayEntry(today);
      liveStepThrottler.seed(today, todayEntry.steps);

      // Reconcile native SQLite walk sessions into IndexedDB / server outbox
      if (typeof nativeBridge.getWalkSessions === 'function') {
        const nativeWalkRes = await nativeBridge.getWalkSessions();
        const nativeWalks = Array.isArray(nativeWalkRes?.sessions) ? nativeWalkRes.sessions : [];
        const knownWalks = syncStore.doc.walkSessions || {};
        for (const w of nativeWalks) {
          if (!w?.id || w.deletedAt || w.status !== 'completed') continue;
          if (!knownWalks[w.id]) {
            const tr = await nativeBridge.getWalkTrack(w.id).catch(() => null);
            const pts = Array.isArray(tr?.compactTrack) && tr.compactTrack.length > 0
              ? tr.compactTrack
              : (Array.isArray(tr?.points) ? tr.points : []);
            await syncStore.commitWalkSession(w, pts, { immediateSync: false });
          }
        }
        await syncStore.syncNow();
      }
    } catch {
      // Non-fatal: keep UI responsive even if a native bridge call transiently fails
    } finally {
      nativeReconcilePromise = null;
    }
  })();

  return nativeReconcilePromise;
}

// --- Start / Stop Tracking Flow ---

async function handleTrackingToggle() {
  const settings = getNormalizedSettings();
  const tracking = settings.pedometerTracking;

  if (state.nativeStatus.isTracking) {
    await nativeBridge.stopTracking();
    await flushLiveStepsNow();
    await syncStore.commitSettings({ pedometerTracking: { isTracking: false } });
    state.nativeStatus = await nativeBridge.getStatus();
    render();
    toast('Step tracking paused');
    return;
  }

  // Verify ACTIVITY_RECOGNITION when in hardware mode (SPEC §2.2)
  if (tracking.trackingMode === TRACKING_MODES.HARDWARE
    && state.capabilities.availableModes.includes(TRACKING_MODES.HARDWARE)) {
    state.permissions = await nativeBridge.getPermissionsStatus();
    if (!state.permissions.activityRecognitionGranted) {
      const req = await nativeBridge.requestActivityRecognition();
      state.permissions = await nativeBridge.getPermissionsStatus();
      const grantedNow = Boolean(req?.activityRecognitionGranted || state.permissions.activityRecognitionGranted);
      if (!grantedNow) {
        openPermissionRequiredModal();
        return;
      }
    }
  }

  await nativeBridge.updateNativeConfig({ ...tracking, isTracking: true });
  const startRes = await nativeBridge.startTracking();
  if (startRes?.started === false && startRes?.needsPermission === 'activityRecognition') {
    const req = await nativeBridge.requestActivityRecognition();
    state.permissions = await nativeBridge.getPermissionsStatus();
    if (!req?.activityRecognitionGranted && !state.permissions.activityRecognitionGranted) {
      openPermissionRequiredModal();
      return;
    }
    const retryRes = await nativeBridge.startTracking();
    if (retryRes?.started === false) {
      toast(retryRes.error || 'Unable to start step tracking', 'error');
      state.nativeStatus = await nativeBridge.getStatus();
      render();
      return;
    }
  } else if (startRes?.started === false) {
    toast(startRes.error || 'Unable to start step tracking', 'error');
    state.nativeStatus = await nativeBridge.getStatus();
    render();
    return;
  }

  await syncStore.commitSettings({ pedometerTracking: { isTracking: true } });
  state.nativeStatus = await nativeBridge.getStatus();
  render();
  toast('Step tracking started');
}

function openPermissionRequiredModal() {
  renderModal(`
    <div class="modal-backdrop" data-modal-close>
      <div class="modal-panel" role="dialog" aria-modal="true" aria-labelledby="perm-modal-title">
        <div class="modal-head">
          <h2 id="perm-modal-title">Physical Activity Permission Required</h2>
          <button type="button" class="btn icon" data-modal-close aria-label="Close">✕</button>
        </div>
        <div class="modal-body">
          <p>Hardware step counter mode requires the <strong>Activity Recognition</strong> permission so Android can read the low-power step sensor without keeping the CPU awake.</p>
          <p class="muted small">You can grant it in Android App Settings, or switch to Software Accelerometer mode (higher battery usage).</p>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" id="perm-fallback-sw">Switch to Software Mode</button>
          <button type="button" class="btn primary" id="perm-open-settings">Open App Settings</button>
        </div>
      </div>
    </div>
  `);

  document.getElementById('perm-open-settings')?.addEventListener('click', async () => {
    await nativeBridge.openAppSettings();
    closeModal();
  });
  document.getElementById('perm-fallback-sw')?.addEventListener('click', async () => {
    await syncStore.commitSettings({
      pedometerTracking: { trackingMode: TRACKING_MODES.SOFTWARE_NORMAL, isTracking: true },
    });
    const nextTracking = getNormalizedSettings().pedometerTracking;
    await nativeBridge.updateNativeConfig(nextTracking);
    await nativeBridge.startTracking();
    state.nativeStatus = await nativeBridge.getStatus();
    closeModal();
    render();
    toast('Switched to Software Standard (50 Hz) mode');
  });
}

// --- Explicit GPS Walk Recording, HUD & Modals ---

function destroyHudMap() {
  if (hudMapController) {
    hudMapController.destroy();
    hudMapController = null;
  }
  if (hudUiTimer) {
    clearInterval(hudUiTimer);
    hudUiTimer = null;
  }
}

function destroyDetailMap() {
  if (detailMapController) {
    detailMapController.destroy();
    detailMapController = null;
  }
}

function renderWalkHudRoot() {
  if (!walkHudRoot) return;
  const settings = getNormalizedSettings();
  const distanceUnit = settings.pedometerDisplay.distanceUnit;
  const tileProvider = settings.pedometerDisplay.mapTileProvider;
  const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';

  if (state.recoveredWalk && !state.activeWalk) {
    destroyHudMap();
    walkHudRoot.innerHTML = buildRecoveryBannerHtml(state.recoveredWalk, distanceUnit);
    document.getElementById('walk-recover-resume')?.addEventListener('click', async () => {
      const res = await nativeBridge.resumeWalkSession({ sessionId: state.recoveredWalk.id });
      if (res?.ok) {
        const active = await nativeBridge.getActiveWalkSession();
        state.recoveredWalk = null;
        state.activeWalk = active?.session || null;
        if (state.activeWalk) {
          const tr = await nativeBridge.getWalkTrack(state.activeWalk.sessionId || state.activeWalk.id).catch(() => null);
          if (tr?.points?.length) state.activeWalk.points = tr.points;
        }
        renderWalkHudRoot();
        render();
        toast('Resumed walk recording');
      } else {
        toast(res?.error || 'Could not resume walk', 'error');
      }
    });
    document.getElementById('walk-recover-finish')?.addEventListener('click', () => {
      openFinishWalkModal(state.recoveredWalk, { isRecovery: true });
    });
    document.getElementById('walk-recover-discard')?.addEventListener('click', async () => {
      await nativeBridge.stopWalkSession({ discard: true, sessionId: state.recoveredWalk.id });
      state.recoveredWalk = null;
      renderWalkHudRoot();
      render();
      toast('Discarded unfinished walk');
    });
    return;
  }

  if (!state.activeWalk) {
    destroyHudMap();
    walkHudRoot.innerHTML = '';
    return;
  }

  destroyHudMap();
  walkHudRoot.innerHTML = buildActiveWalkHudHtml(state.activeWalk, {
    distanceUnit,
    expanded: state.hudExpanded,
    useSvg: state.preferSvgMap,
  });

  if (state.hudExpanded) {
    const mapEl = document.getElementById('walk-hud-map');
    const pts = Array.isArray(state.activeWalk.points)
      ? state.activeWalk.points
      : (state.activeWalk.latestPoint ? [state.activeWalk.latestPoint] : []);
    hudMapController = createWalkMapController(mapEl, {
      points: pts,
      distanceUnit,
      theme,
      tileProvider,
      preferSvg: state.preferSvgMap,
      liveMode: true,
      height: 230,
    });
  }

  document.getElementById('walk-hud-expand')?.addEventListener('click', () => {
    state.hudExpanded = !state.hudExpanded;
    renderWalkHudRoot();
  });

  document.getElementById('walk-hud-map-mode')?.addEventListener('click', () => {
    state.preferSvgMap = !state.preferSvgMap;
    renderWalkHudRoot();
  });

  document.getElementById('walk-hud-pause')?.addEventListener('click', async () => {
    await nativeBridge.pauseWalkSession();
    if (state.activeWalk) state.activeWalk.status = 'paused';
    renderWalkHudRoot();
    toast('Walk paused');
  });

  document.getElementById('walk-hud-resume')?.addEventListener('click', async () => {
    await nativeBridge.resumeWalkSession({ sessionId: state.activeWalk?.sessionId || state.activeWalk?.id });
    if (state.activeWalk) state.activeWalk.status = 'recording';
    renderWalkHudRoot();
    toast('Walk resumed');
  });

  document.getElementById('walk-hud-finish')?.addEventListener('click', () => {
    openFinishWalkModal(state.activeWalk, { isRecovery: false });
  });

  // Smooth local 1s timer tick between GPS fixes
  if (state.activeWalk.status === 'recording') {
    let lastLocalTick = Date.now();
    hudUiTimer = setInterval(() => {
      if (!state.activeWalk || state.activeWalk.status !== 'recording') return;
      const now = Date.now();
      const dt = Math.max(0, now - lastLocalTick);
      lastLocalTick = now;
      state.activeWalk.activeDurationMs = (Number(state.activeWalk.activeDurationMs) || 0) + dt;
      patchActiveWalkHudDom(state.activeWalk, getNormalizedSettings().pedometerDisplay.distanceUnit);
    }, 1000);
  }
}

async function handleStartWalkClick() {
  if (state.activeWalk) {
    toast('A GPS walk is already being recorded');
    return;
  }

  state.permissions = await nativeBridge.getPermissionsStatus();
  if (!state.permissions.locationFineGranted) {
    openLocationPermissionModal();
    return;
  }
  if (state.permissions.gpsProviderEnabled === false) {
    openGpsDisabledModal();
    return;
  }

  await startWalkSessionNow();
}

async function startWalkSessionNow() {
  const res = await nativeBridge.startWalkSession({});
  if (res?.started === false && res?.needsPermission === 'location') {
    openLocationPermissionModal();
    return;
  }
  if (res?.ok === false || res?.started === false) {
    toast(res?.error || 'Could not start GPS walk recording', 'error');
    return;
  }

  const active = await nativeBridge.getActiveWalkSession();
  state.recoveredWalk = null;
  state.activeWalk = active?.session || res.session || {
    id: res.sessionId,
    sessionId: res.sessionId,
    dateKey: res.dateKey || getToday(),
    startedAt: new Date(res.startedAtMs || Date.now()).toISOString(),
    startedAtMs: res.startedAtMs || Date.now(),
    status: 'recording',
    title: 'Walk',
    steps: 0,
    activeDurationMs: 0,
    gpsDistanceM: 0,
    gpsSignalState: 'acquiring',
    points: [],
  };
  state.hudExpanded = true;
  renderWalkHudRoot();
  render();
  toast('GPS walk recording started');
}

function openLocationPermissionModal() {
  renderModal(`
    <div class="modal-backdrop" data-modal-close>
      <div class="modal-panel" role="dialog" aria-modal="true" aria-labelledby="loc-perm-title">
        <div class="modal-head">
          <h2 id="loc-perm-title">Location Permission for Recorded Walks</h2>
          <button type="button" class="btn icon" data-modal-close aria-label="Close">✕</button>
        </div>
        <div class="modal-body">
          <p><strong>GPS is only used while you are actively recording a walk.</strong></p>
          <p class="muted small">Your 24/7 passive pedometer never uses GPS or background location when idle. Granting "While using the app" location access allows recording your outdoor route map even when your screen is locked in your pocket.</p>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" data-modal-close>Not Now</button>
          <button type="button" class="btn primary" id="loc-perm-grant">Allow Location</button>
        </div>
      </div>
    </div>
  `);

  document.getElementById('loc-perm-grant')?.addEventListener('click', async () => {
    const req = await nativeBridge.requestLocationPermission();
    state.permissions = await nativeBridge.getPermissionsStatus();
    closeModal();
    if (req?.locationFineGranted || state.permissions.locationFineGranted) {
      if (state.permissions.gpsProviderEnabled === false) {
        openGpsDisabledModal();
      } else {
        await startWalkSessionNow();
      }
    } else {
      toast('Location permission denied — open Android Settings to enable', 'warn');
    }
  });
}

function openGpsDisabledModal() {
  renderModal(`
    <div class="modal-backdrop" data-modal-close>
      <div class="modal-panel" role="dialog" aria-modal="true" aria-labelledby="gps-off-title">
        <div class="modal-head">
          <h2 id="gps-off-title">Device GPS Is Turned Off</h2>
          <button type="button" class="btn icon" data-modal-close aria-label="Close">✕</button>
        </div>
        <div class="modal-body">
          <p>Enable Android Location / GPS so your walk route can be mapped accurately.</p>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" data-modal-close>Cancel</button>
          <button type="button" class="btn primary" id="gps-open-settings">Open Location Settings</button>
        </div>
      </div>
    </div>
  `);

  document.getElementById('gps-open-settings')?.addEventListener('click', async () => {
    await nativeBridge.openLocationSettings();
    closeModal();
  });
}

function openFinishWalkModal(walkObj, { isRecovery = false } = {}) {
  if (!walkObj) return;
  const meta = walkObj.meta || walkObj;
  const distUnit = getNormalizedSettings().pedometerDisplay.distanceUnit;
  const dist = formatWalkDistance(meta.gpsDistanceM || 0, distUnit);
  const steps = formatInteger(meta.steps || 0);
  const dur = formatDurationHMS(meta.activeDurationMs || 0);
  const defaultTitle = meta.title || 'Recorded Walk';

  renderModal(`
    <div class="modal-backdrop" data-modal-close>
      <div class="modal-panel" role="dialog" aria-modal="true" aria-labelledby="finish-walk-title">
        <div class="modal-head">
          <h2 id="finish-walk-title">Finish Walk</h2>
          <button type="button" class="btn icon" data-modal-close aria-label="Close">✕</button>
        </div>
        <div class="modal-body">
          <div class="walk-hud-stats" style="margin-top:0;">
            <div class="walk-stat-tile">
              <span class="walk-stat-label">GPS Distance</span>
              <span class="walk-stat-val mono">${escapeHtml(dist.value)} <small>${escapeHtml(dist.unitLabel)}</small></span>
            </div>
            <div class="walk-stat-tile">
              <span class="walk-stat-label">Walk Steps</span>
              <span class="walk-stat-val mono">${escapeHtml(steps)}</span>
            </div>
            <div class="walk-stat-tile" style="grid-column:span 2;">
              <span class="walk-stat-label">Active Duration</span>
              <span class="walk-stat-val mono">${escapeHtml(dur)}</span>
            </div>
          </div>
          <label class="field" style="margin-top:12px;">
            <span>Walk Title</span>
            <input type="text" id="finish-walk-name" value="${escapeHtml(defaultTitle)}" maxlength="80" placeholder="Morning Park Walk">
          </label>
          <label class="field" style="margin-top:10px;">
            <span>Notes (optional)</span>
            <textarea id="finish-walk-notes" class="field-textarea" maxlength="500" placeholder="Weather, route highlights, how it felt…">${escapeHtml(meta.notes || '')}</textarea>
          </label>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn danger" id="finish-walk-discard">Discard</button>
          <div class="row">
            <button type="button" class="btn" data-modal-close>Keep Recording</button>
            <button type="button" class="btn primary" id="finish-walk-save">Save Walk</button>
          </div>
        </div>
      </div>
    </div>
  `);

  document.getElementById('finish-walk-discard')?.addEventListener('click', async () => {
    await nativeBridge.stopWalkSession({
      discard: true,
      sessionId: walkObj.sessionId || walkObj.id,
    });
    state.activeWalk = null;
    if (isRecovery) state.recoveredWalk = null;
    closeModal();
    renderWalkHudRoot();
    render();
    toast('Walk discarded');
  });

  document.getElementById('finish-walk-save')?.addEventListener('click', async () => {
    const title = document.getElementById('finish-walk-name')?.value.trim() || defaultTitle;
    const notes = document.getElementById('finish-walk-notes')?.value.trim() || '';
    const res = await nativeBridge.stopWalkSession({
      discard: false,
      title,
      notes,
      sessionId: walkObj.sessionId || walkObj.id,
    });
    state.activeWalk = null;
    if (isRecovery) state.recoveredWalk = null;
    closeModal();
    renderWalkHudRoot();

    if (res?.session && !res.discarded) {
      const trackData = Array.isArray(res.compactTrack) && res.compactTrack.length > 0
        ? res.compactTrack
        : (Array.isArray(res.points) ? res.points : []);
      if (Array.isArray(res.points) && res.points.length > 0) {
        state.walkTrackCache.set(res.session.id, res.points);
      }
      await syncStore.commitWalkSession(res.session, trackData);
      await syncTodayMinuteBucketsNow({ immediate: true });
      toast(`Saved "${res.session.meta?.title || title}"`);
      location.hash = `#/walks/${encodeURIComponent(res.session.id)}`;
    } else {
      render();
    }
  });
}

function openEditWalkMetaModal(session) {
  const meta = session.meta || {};
  renderModal(`
    <div class="modal-backdrop" data-modal-close>
      <div class="modal-panel" role="dialog" aria-modal="true" aria-labelledby="edit-walk-title">
        <div class="modal-head">
          <h2 id="edit-walk-title">Edit Walk Details</h2>
          <button type="button" class="btn icon" data-modal-close aria-label="Close">✕</button>
        </div>
        <div class="modal-body">
          <label class="field">
            <span>Walk Title</span>
            <input type="text" id="edit-walk-name" value="${escapeHtml(meta.title || '')}" maxlength="80">
          </label>
          <label class="field" style="margin-top:10px;">
            <span>Notes</span>
            <textarea id="edit-walk-notes" class="field-textarea" maxlength="500">${escapeHtml(meta.notes || '')}</textarea>
          </label>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" data-modal-close>Cancel</button>
          <button type="button" class="btn primary" id="edit-walk-save">Save Changes</button>
        </div>
      </div>
    </div>
  `);

  document.getElementById('edit-walk-save')?.addEventListener('click', async () => {
    const title = document.getElementById('edit-walk-name')?.value.trim() || 'Recorded Walk';
    const notes = document.getElementById('edit-walk-notes')?.value.trim() || '';
    await syncStore.patchWalkMeta(session.id, { title, notes });
    await nativeBridge.updateWalkMeta?.(session.id, { title, notes }).catch(() => {});
    closeModal();
    render();
    toast('Updated walk details');
  });
}

function openDeleteWalkConfirmModal(session) {
  const title = session.meta?.title || 'Recorded Walk';
  renderModal(`
    <div class="modal-backdrop" data-modal-close>
      <div class="modal-panel" role="dialog" aria-modal="true" aria-labelledby="del-walk-title">
        <div class="modal-head">
          <h2 id="del-walk-title">Delete Walk?</h2>
          <button type="button" class="btn icon" data-modal-close aria-label="Close">✕</button>
        </div>
        <div class="modal-body">
          <p>Delete <strong>${escapeHtml(title)}</strong> and its GPS route? Your daily passive step counts will not be affected.</p>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" data-modal-close>Cancel</button>
          <button type="button" class="btn danger" id="del-walk-confirm">Delete Walk</button>
        </div>
      </div>
    </div>
  `);

  document.getElementById('del-walk-confirm')?.addEventListener('click', async () => {
    await syncStore.deleteWalkSession(session.id);
    await nativeBridge.deleteWalkSession?.(session.id).catch(() => {});
    state.walkTrackCache.delete(session.id);
    closeModal();
    toast('Walk deleted');
    location.hash = '#/walks';
  });
}

// --- Main View Renderer (Day / Week / Month / Walks) ---

function renderTabBarHtml(activeTab) {
  return `
    <div class="ped-tabs" role="tablist" aria-label="Navigation">
      <button type="button" role="tab" class="ped-tab${activeTab === 'day' ? ' active' : ''}" data-tab="day" aria-selected="${activeTab === 'day'}">Day</button>
      <button type="button" role="tab" class="ped-tab${activeTab === 'week' ? ' active' : ''}" data-tab="week" aria-selected="${activeTab === 'week'}">Week</button>
      <button type="button" role="tab" class="ped-tab${activeTab === 'month' ? ' active' : ''}" data-tab="month" aria-selected="${activeTab === 'month'}">Month</button>
      <button type="button" role="tab" class="ped-tab${activeTab === 'walks' ? ' active' : ''}" data-tab="walks" aria-selected="${activeTab === 'walks'}">Walks</button>
    </div>
  `;
}

function bindTabBarEvents() {
  viewEl.querySelectorAll('.ped-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetTab = btn.dataset.tab;
      if (targetTab && targetTab !== state.route) {
        location.hash = `#/${targetTab}`;
      }
    });
  });
}

function renderWalksView() {
  destroyDetailMap();
  if (chartResizeObserver) chartResizeObserver.disconnect();
  const settings = getNormalizedSettings();
  const walkSessions = getAllWalkSessionsList();

  viewEl.innerHTML = `
    ${renderTabBarHtml('walks')}
    ${buildWalksTabHtml({
      walkSessions,
      distanceUnit: settings.pedometerDisplay.distanceUnit,
      hasActiveWalk: Boolean(state.activeWalk),
    })}
  `;

  bindTabBarEvents();
  document.getElementById('walks-tab-record-btn')?.addEventListener('click', () => {
    handleStartWalkClick().catch((err) => toast(err.message || 'GPS walk error', 'error'));
  });
  document.getElementById('walks-empty-start-btn')?.addEventListener('click', () => {
    handleStartWalkClick().catch((err) => toast(err.message || 'GPS walk error', 'error'));
  });
}

function renderWalkDetailRoute() {
  destroyDetailMap();
  if (chartResizeObserver) chartResizeObserver.disconnect();

  const walkId = state.activeWalkId;
  const session = walkId ? syncStore.doc.walkSessions?.[walkId] : null;
  if (!session || session.deletedAt) {
    viewEl.innerHTML = `
      <div class="settings-page-head">
        <a href="#/walks" class="btn btn-sm">← Walks</a>
      </div>
      <section class="card center" style="padding:28px;">
        <h2>Walk not found</h2>
        <p class="muted small">This walk may have been deleted or has not synced yet.</p>
        <a href="#/walks" class="btn primary" style="margin-top:8px;">Back to Walks</a>
      </section>
    `;
    return;
  }

  const settings = getNormalizedSettings();
  const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  const cachedPoints = state.walkTrackCache.get(walkId) || [];

  detailMapController = renderWalkDetailView(viewEl, {
    session,
    points: cachedPoints,
    settings,
    theme,
    useSvg: state.preferSvgMap,
    nativeBridge,
    onToggleSvg(nextSvg) {
      state.preferSvgMap = nextSvg;
    },
    onEditMeta(sess) {
      openEditWalkMetaModal(sess);
    },
    async onUpdateStepLength(val, unit) {
      await syncStore.commitSettings({
        pedometerProfile: {
          ...settings.pedometerProfile,
          stepLength: val,
          stepLengthUnit: unit,
        },
      });
      toast(`Updated step length to ${val} ${unit === STEP_LENGTH_UNITS.INCH ? 'in' : 'cm'}`);
      render();
    },
    onDeleteWalk(sess) {
      openDeleteWalkConfirmModal(sess);
    },
    toast,
  });

  // Lazy-load full GPS track if not yet in memory cache
  if (cachedPoints.length === 0) {
    const token = ++walkTrackLoadToken;
    syncStore.loadWalkTrack(walkId, { nativeBridge }).then((track) => {
      if (token !== walkTrackLoadToken) return;
      if (track?.points?.length > 0) {
        state.walkTrackCache.set(walkId, track.points);
        if (state.route === 'walk-detail' && state.activeWalkId === walkId) {
          renderWalkDetailRoute();
        }
      }
    }).catch(() => {});
  }
}

function renderMainView() {
  destroyDetailMap();
  const settings = getNormalizedSettings();
  const period = currentPeriodInfo(settings);
  const { summary, metricMeta, dayPoints, bars } = computeViewData(settings, period);
  const tracking = settings.pedometerTracking;
  const isNative = nativeBridge.isNativeAndroid();

  // Trigger lazy precision load when viewing Day tab for a new date
  if (state.route === 'day' && state.dayPrecision.dateKey !== state.anchorDateKey && !state.dayPrecision.loading) {
    ensureDayPrecisionLoaded(state.anchorDateKey);
  }

  // Reconcile sparse minute buckets with hourly entry (handles manual 24-hour edits cleanly)
  const dayEntry = state.route === 'day' ? getDayEntry(state.anchorDateKey) : null;
  const rawMinuteBuckets = (state.route === 'day' && state.dayPrecision.dateKey === state.anchorDateKey)
    ? state.dayPrecision.buckets
    : [];
  const reconciled = state.route === 'day'
    ? reconcileHourlyWithMinutes(dayEntry, rawMinuteBuckets)
    : { effectiveBuckets: [], manuallyAdjustedHours: new Set() };
  const walkingBouts = state.route === 'day'
    ? extractWalkingBouts(reconciled.effectiveBuckets, { minSteps: 30, maxGapMinutes: 2 })
    : [];
  const dayWalks = state.route === 'day' ? getWalksForDate(state.anchorDateKey) : [];

  const warningHtml = (state.nativeStatus.sensorWarning && !state.sensorWarningDismissed)
    ? `
      <div class="alert-banner is-critical" role="alert">
        <div class="alert-banner-body">
          <strong>Sensor Health Warning</strong>
          <p>${escapeHtml(state.nativeStatus.sensorWarning)}</p>
        </div>
        <div class="row">
          <a href="#/settings" class="btn btn-sm">Troubleshoot</a>
          <button type="button" class="btn btn-sm" id="dismiss-sensor-warn">Dismiss</button>
        </div>
      </div>
    `
    : '';

  const metricCard = (index, { hero = false, label, value, unit, iconSvg }) => {
    const selected = state.selectedMetric === index;
    return `
      <button type="button" class="metric-card${hero ? ' metric-card-hero' : ''}${selected ? ' is-selected' : ''}" data-metric="${index}" aria-pressed="${selected}">
        <div class="metric-left">
          <span class="metric-ico" aria-hidden="true">${iconSvg}</span>
          <div class="metric-body">
            <span class="metric-label">${label}</span>
            <span class="metric-val-row">
              <span class="metric-value">${escapeHtml(value)}</span>
              ${unit ? `<span class="metric-unit">${escapeHtml(unit)}</span>` : ''}
            </span>
          </div>
        </div>
        ${selected ? '<span class="metric-axis-tag">Chart Y</span>' : ''}
      </button>
    `;
  };

  const granularityPillHtml = state.route === 'day' ? `
    <div class="row" style="gap:6px;">
      ${state.dayGranularity !== '1h' && reconciled.manuallyAdjustedHours.size > 0
        ? `<span class="edited-hour-badge" title="Some hours were manually edited">${reconciled.manuallyAdjustedHours.size}h Edited</span>`
        : ''}
      <div class="granularity-pill" role="group" aria-label="Chart resolution">
        <button type="button" class="gran-btn${state.dayGranularity === '1h' ? ' active' : ''}" data-gran="1h">1h</button>
        <button type="button" class="gran-btn${state.dayGranularity === '15m' ? ' active' : ''}" data-gran="15m">15m</button>
        <button type="button" class="gran-btn${state.dayGranularity === '1m' ? ' active' : ''}" data-gran="1m">1m</button>
      </div>
    </div>
  ` : `<span class="chart-hint">Tap bar to inspect</span>`;

  const dayActivityStripHtml = state.route === 'day'
    ? buildDayActivityStripHtml({
      dayWalks,
      walkingBouts,
      distanceUnit: settings.pedometerDisplay.distanceUnit,
      hasMinuteData: rawMinuteBuckets.length > 0,
      editedHoursCount: reconciled.manuallyAdjustedHours.size,
    })
    : '';

  const simDrawerHtml = !isNative ? `
    <section class="card sim-drawer" aria-label="Browser Dev Simulator">
      <div class="sim-head" id="sim-toggle-head" role="button" tabindex="0" aria-expanded="${state.simDrawerOpen}">
        <span class="sim-head-title">
          <span class="sim-badge">Dev Sim</span>
          <span>Browser Pedometer &amp; GPS Simulator</span>
        </span>
        <span class="muted small">${state.simDrawerOpen ? 'Hide ▾' : 'Show ▸'}</span>
      </div>
      <div class="sim-body" id="sim-body" ${state.simDrawerOpen ? '' : 'hidden'}>
        <div class="row-between">
          <label class="toggle-label small">
            <input type="checkbox" class="toggle-input" id="sim-walk-toggle" ${nativeBridge.isSimulatorWalking?.() ? 'checked' : ''}>
            <span class="toggle-track"></span>
            <span>Simulate Walking (+10–25 steps / 1.5s while active)</span>
          </label>
        </div>
        <div class="sim-actions">
          <button type="button" class="btn btn-sm primary" data-sim-add="100">+100 steps</button>
          <button type="button" class="btn btn-sm" data-sim-add="1000">+1,000 steps</button>
          ${state.activeWalk && state.activeWalk.status === 'recording'
            ? '<button type="button" class="btn btn-sm primary" id="sim-fast-walk">+15s GPS Walk</button>'
            : ''}
          <button type="button" class="btn btn-sm" id="sim-seed-week">Seed Sample Week</button>
          <button type="button" class="btn btn-sm" id="sim-toggle-hw">${state.capabilities.hasHardwareStepCounter ? 'Emulate Software-Only' : 'Emulate Hardware Sensor'}</button>
          <button type="button" class="btn btn-sm" id="sim-toggle-warn">${state.nativeStatus.sensorWarning ? 'Clear Warning' : 'Test Sensor Warning'}</button>
        </div>
      </div>
    </section>
  ` : '';

  viewEl.innerHTML = `
    ${renderTabBarHtml(state.route)}

    <div class="date-nav-bar">
      <button type="button" class="btn icon" id="period-prev" title="Previous ${period.tabLabel}" aria-label="Previous ${period.tabLabel}">
        <svg class="ico" viewBox="0 0 24 24"><path d="m15 18-6-6 6-6"/></svg>
      </button>
      <div class="date-nav-center">
        <div class="date-nav-title">${escapeHtml(period.title)}</div>
        ${!period.isCurrent ? '<button type="button" class="date-nav-today-btn" id="jump-today">Back to Today</button>' : `<span class="date-nav-sub">${state.route === 'day' ? 'Today' : `Current ${period.tabLabel}`}</span>`}
      </div>
      <button type="button" class="btn icon" id="period-next" title="Next ${period.tabLabel}" aria-label="Next ${period.tabLabel}" ${period.canNext ? '' : 'disabled'}>
        <svg class="ico" viewBox="0 0 24 24"><path d="m9 18 6-6-6-6"/></svg>
      </button>
    </div>

    ${warningHtml}

    <section class="card chart-card" id="swipe-surface">
      <div class="chart-card-head">
        <span class="chart-metric-badge">${escapeHtml(metricMeta.label)} (${escapeHtml(metricMeta.unitLabel)})</span>
        ${granularityPillHtml}
      </div>
      <div class="chart-wrap" id="ped-chart-container"></div>
    </section>

    <section class="metrics-section" aria-label="Summary Metrics">
      ${metricCard(METRIC_INDEX.STEPS, {
        hero: true,
        label: 'Steps',
        value: summary.steps.formatted,
        unit: summary.steps.unitLabel,
        iconSvg: '<svg class="ico" viewBox="0 0 24 24"><circle cx="15.5" cy="4.5" r="2" fill="currentColor" stroke="none"/><path d="M6.5 11.5 9 9l4.5.5 2.5 2.5 3.5-1"/><path d="M13.5 9.5 10.5 14.5 15 16l-.5 5"/><path d="M10.5 14.5 7.5 18 4 17"/></svg>',
      })}
      <div class="metrics-grid-2x2">
        ${metricCard(METRIC_INDEX.CALORIES, {
          label: 'Calories',
          value: summary.calories.formatted,
          unit: summary.calories.unitLabel,
          iconSvg: '<svg class="ico" viewBox="0 0 24 24"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></svg>',
        })}
        ${metricCard(METRIC_INDEX.DURATION, {
          label: 'Active Time',
          value: summary.duration.formatted,
          unit: '',
          iconSvg: '<svg class="ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>',
        })}
        ${metricCard(METRIC_INDEX.DISTANCE, {
          label: 'Distance',
          value: summary.distance.formatted,
          unit: summary.distance.unitLabel,
          iconSvg: '<svg class="ico" viewBox="0 0 24 24"><path d="M12 22s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12z"/><circle cx="12" cy="10" r="2.5"/></svg>',
        })}
        ${metricCard(METRIC_INDEX.SPEED, {
          label: 'Avg Speed',
          value: summary.speed.formatted,
          unit: summary.speed.unitLabel,
          iconSvg: '<svg class="ico" viewBox="0 0 24 24"><path d="M12 14l4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/></svg>',
        })}
      </div>
    </section>

    ${dayActivityStripHtml}

    <section class="card tracking-control-card">
      <div class="tracking-status-col">
        <span class="tracking-pill${state.nativeStatus.isTracking ? ' is-active' : ''}">
          <span class="tracking-pill-dot"></span>
          <span>${state.nativeStatus.isTracking ? 'Tracking Active' : 'Tracking Paused'}</span>
        </span>
        <span class="tracking-mode-sub">${escapeHtml(modeLabel(tracking.trackingMode))} • ${escapeHtml(state.nativeStatus.activeSensorName || '')}</span>
      </div>
      <div class="tracking-actions-col">
        ${state.activeWalk ? '' : `
          <button type="button" id="record-walk-btn" class="record-walk-btn" title="Start an opt-in GPS walk session">
            <span class="record-walk-dot" aria-hidden="true"></span>
            <span>Record Walk</span>
          </button>
        `}
        <button type="button" id="track-toggle-btn" class="track-toggle-btn ${state.nativeStatus.isTracking ? 'is-stop' : 'is-start'}">
          ${state.nativeStatus.isTracking ? 'STOP' : 'START'}
        </button>
      </div>
    </section>

    ${simDrawerHtml}
  `;

  // Bind tabs
  bindTabBarEvents();

  // Bind Day granularity pill (1h | 15m | 1m)
  viewEl.querySelectorAll('.gran-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextGran = btn.dataset.gran;
      if (nextGran && nextGran !== state.dayGranularity) {
        state.dayGranularity = nextGran;
        state.selectedChartIndex = null;
        if (nextGran !== '1h' && state.dayPrecision.dateKey !== state.anchorDateKey) {
          ensureDayPrecisionLoaded(state.anchorDateKey);
        }
        render();
      }
    });
  });

  // Bind date nav
  document.getElementById('period-prev')?.addEventListener('click', () => navigatePeriod(-1));
  document.getElementById('period-next')?.addEventListener('click', () => {
    if (period.canNext) navigatePeriod(1);
  });
  document.getElementById('jump-today')?.addEventListener('click', jumpToToday);
  document.getElementById('dismiss-sensor-warn')?.addEventListener('click', () => {
    state.sensorWarningDismissed = true;
    render();
  });

  // Bind 5 metric cards
  viewEl.querySelectorAll('.metric-card').forEach((card) => {
    card.addEventListener('click', () => {
      const idx = Number(card.dataset.metric);
      if (Number.isInteger(idx) && idx !== state.selectedMetric) {
        state.selectedMetric = idx;
        render();
      }
    });
  });

  // Bind START / STOP & Record Walk
  document.getElementById('track-toggle-btn')?.addEventListener('click', () => {
    handleTrackingToggle().catch((err) => toast(err.message || 'Tracking error', 'error'));
  });
  document.getElementById('record-walk-btn')?.addEventListener('click', () => {
    handleStartWalkClick().catch((err) => toast(err.message || 'GPS walk error', 'error'));
  });

  // Render SVG Chart + ResizeObserver
  const chartContainer = document.getElementById('ped-chart-container');
  const drawChart = () => {
    if (!chartContainer || !chartContainer.isConnected) return;
    if (state.route === 'day') {
      if (state.dayGranularity === '1h') {
        renderDayCumulativeChart(chartContainer, {
          points: dayPoints,
          metricMeta,
          selectedIndex: state.selectedChartIndex,
          onSelect(idx) {
            state.selectedChartIndex = idx;
            drawChart();
          },
        });
      } else {
        const isToday = state.anchorDateKey === getToday();
        const now = new Date();
        const maxMin = isToday ? Math.min(1440, now.getHours() * 60 + now.getMinutes() + 1) : 1440;
        renderDayPrecisionChart(chartContainer, {
          buckets: reconciled.effectiveBuckets,
          binSizeMin: state.dayGranularity === '1m' ? 1 : 15,
          profile: settings.pedometerProfile,
          metricMeta,
          metricIndex: state.selectedMetric,
          distanceUnit: settings.pedometerDisplay.distanceUnit,
          maxMinute: maxMin,
          manuallyAdjustedHours: reconciled.manuallyAdjustedHours,
          selectedIndex: state.selectedChartIndex,
          onSelect(idx) {
            state.selectedChartIndex = idx;
            drawChart();
          },
        });
      }
    } else {
      renderBarChart(chartContainer, {
        bars,
        metricMeta,
        selectedIndex: state.selectedChartIndex,
        mode: state.route,
        onSelect(idx) {
          state.selectedChartIndex = idx;
          drawChart();
        },
      });
    }
  };
  drawChart();

  if (chartResizeObserver) chartResizeObserver.disconnect();
  if (typeof ResizeObserver === 'function' && chartContainer) {
    let lastW = chartContainer.clientWidth;
    chartResizeObserver = new ResizeObserver(() => {
      const nextW = chartContainer.clientWidth;
      if (nextW > 0 && Math.abs(nextW - lastW) > 6) {
        lastW = nextW;
        drawChart();
      }
    });
    chartResizeObserver.observe(chartContainer);
  }

  // Touch swipe left/right between periods on chart card
  bindSwipeNavigation(document.getElementById('swipe-surface'), period.canNext);

  // Bind Dev Simulator controls
  if (!isNative) {
    const toggleHead = document.getElementById('sim-toggle-head');
    toggleHead?.addEventListener('click', () => {
      state.simDrawerOpen = !state.simDrawerOpen;
      render();
    });
    toggleHead?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        state.simDrawerOpen = !state.simDrawerOpen;
        render();
      }
    });

    document.getElementById('sim-walk-toggle')?.addEventListener('change', (ev) => {
      nativeBridge.setSimulatorWalking?.(ev.target.checked);
    });

    viewEl.querySelectorAll('[data-sim-add]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const delta = Number(btn.dataset.simAdd) || 100;
        const targetDate = state.route === 'day' ? state.anchorDateKey : getToday();
        const hour = targetDate === getToday() ? new Date().getHours() : 14;
        nativeBridge.simulatorAddSteps?.(delta, delta * 580, targetDate, hour);
      });
    });

    document.getElementById('sim-fast-walk')?.addEventListener('click', () => {
      nativeBridge.simulatorAdvanceWalkSeconds?.(15);
    });

    document.getElementById('sim-seed-week')?.addEventListener('click', async () => {
      const today = getToday();
      const batch = {};
      const samples = [6420, 8150, 5230, 10480, 7890, 9120];
      for (let i = 1; i <= 6; i += 1) {
        const dk = addDays(today, -i);
        const hSteps = emptyHourlyArray();
        const hDur = emptyHourlyArray();
        const targetTotal = samples[(i - 1) % samples.length];
        const weights = [0.18, 0.24, 0.14, 0.26, 0.18];
        const hours = [8, 12, 15, 18, 20];
        let assigned = 0;
        hours.forEach((hr, idx) => {
          const val = idx === hours.length - 1 ? targetTotal - assigned : Math.round(targetTotal * weights[idx]);
          assigned += val;
          hSteps[hr] = val;
          hDur[hr] = val * (560 + idx * 18);
        });
        batch[dk] = normalizeDayEntry({
          hourlySteps: hSteps,
          hourlyDurationMs: hDur,
          pedometerSource: 'simulator',
        });
        await nativeBridge.replaceNativeDayHourly(dk, hSteps, hDur);
        const synthMin = synthesizeMinuteBucketsFromHourly(batch[dk]);
        await nativeBridge.replaceDayMinuteBuckets?.(dk, synthMin);
        await syncStore.commitMinuteBuckets(dk, synthMin, { merge: false, immediateSync: false });
      }
      await syncStore.commitEntries(batch);
      state.dayPrecision.dateKey = null;
      render();
      toast('Seeded 6 sample past days with 1-min precision');
    });

    document.getElementById('sim-toggle-hw')?.addEventListener('click', async () => {
      const nextHw = !state.capabilities.hasHardwareStepCounter;
      state.capabilities = nativeBridge.setSimulatorCapabilities?.({
        hasHardwareStepCounter: nextHw,
        hasStepDetector: nextHw,
      }) || state.capabilities;
      if (!nextHw && tracking.trackingMode === TRACKING_MODES.HARDWARE) {
        await syncStore.commitSettings({
          pedometerTracking: { trackingMode: TRACKING_MODES.SOFTWARE_NORMAL },
        });
      }
      state.nativeStatus = await nativeBridge.getStatus();
      render();
      toast(nextHw ? 'Simulator: Hardware Step Counter enabled' : 'Simulator: Software-Only device (no HW sensor)');
    });

    document.getElementById('sim-toggle-warn')?.addEventListener('click', () => {
      if (state.nativeStatus.sensorWarning) {
        nativeBridge.triggerSimulatorSensorWarning?.(null);
      } else {
        state.sensorWarningDismissed = false;
        nativeBridge.triggerSimulatorSensorWarning?.('The sensor is not working properly. Please restart the device.');
      }
    });
  }
}

function bindSwipeNavigation(el, canNext) {
  if (!el) return;
  let startX = 0;
  let startY = 0;
  let trackingTouch = false;

  el.addEventListener('touchstart', (ev) => {
    if (ev.touches.length !== 1) return;
    startX = ev.touches[0].clientX;
    startY = ev.touches[0].clientY;
    trackingTouch = true;
  }, { passive: true });

  el.addEventListener('touchend', (ev) => {
    if (!trackingTouch || !ev.changedTouches.length) return;
    trackingTouch = false;
    const dx = ev.changedTouches[0].clientX - startX;
    const dy = ev.changedTouches[0].clientY - startY;
    if (Math.abs(dx) < 54 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
    if (dx > 0) {
      navigatePeriod(-1);
    } else if (canNext) {
      navigatePeriod(1);
    }
  }, { passive: true });
}

// --- Edit Steps 24-Hour Modal (SPEC §7.3) ---

function openEditStepsModal(initialDateKey = null) {
  const today = getToday();
  const dateKey = initialDateKey && initialDateKey <= today
    ? initialDateKey
    : (state.anchorDateKey <= today ? state.anchorDateKey : today);
  const existing = getDayEntry(dateKey);

  state.editModal = {
    dateKey,
    originalSteps: [...existing.hourlySteps],
    draftSteps: [...existing.hourlySteps],
  };

  renderEditStepsModal();
}

function computeMonthStatsForDate(dateKey) {
  const monthPrefix = dateKey.slice(0, 7);
  const all = getAllEntriesMap();
  let steps = 0;
  let activeDurationMs = 0;
  for (const [k, raw] of Object.entries(all)) {
    if (k.startsWith(monthPrefix)) {
      const norm = normalizeDayEntry(raw);
      steps += norm.steps;
      activeDurationMs += norm.activeDurationMs;
    }
  }
  return { steps, activeDurationMs };
}

function renderEditStepsModal() {
  const m = state.editModal;
  if (!m) return;
  const today = getToday();
  const isToday = m.dateKey === today;
  const currentHour = new Date().getHours();
  const totalSteps = m.draftSteps.reduce((acc, v) => acc + (Math.max(0, Math.floor(Number(v) || 0))), 0);

  const rowsHtml = m.draftSteps.map((val, hour) => {
    const startLbl = `${String(hour).padStart(2, '0')}:00`;
    const endLbl = `${String(hour + 1).padStart(2, '0')}:00`;
    const isFutureHour = isToday && hour > currentHour;
    return `
      <div class="hourly-row${isFutureHour ? ' is-future' : ''}">
        <label class="hourly-label" for="edit-hr-${hour}">${startLbl} – ${endLbl}</label>
        <input
          type="number"
          id="edit-hr-${hour}"
          class="hourly-input"
          data-hour="${hour}"
          min="0"
          max="100000000"
          step="1"
          inputmode="numeric"
          value="${val}"
          ${isFutureHour ? 'disabled' : ''}
        >
        <span class="hourly-unit">steps</span>
      </div>
    `;
  }).join('');

  renderModal(`
    <div class="modal-backdrop" data-modal-close>
      <div class="modal-panel" role="dialog" aria-modal="true" aria-labelledby="edit-modal-title">
        <div class="modal-head">
          <h2 id="edit-modal-title">Edit Steps</h2>
          <button type="button" class="btn icon" data-modal-close aria-label="Close">✕</button>
        </div>
        <div class="modal-subbar">
          <div class="row">
            <label for="edit-date-picker" class="small muted">Date</label>
            <input type="date" id="edit-date-picker" value="${m.dateKey}" max="${today}" style="width:auto;height:34px;">
          </div>
          <div class="row">
            <button type="button" class="btn btn-sm" id="edit-revert-btn">Revert Changes</button>
            <button type="button" class="btn btn-sm danger" id="edit-clear-btn">Clear All</button>
          </div>
        </div>
        <div class="modal-body">
          <div class="hourly-list">${rowsHtml}</div>
        </div>
        <div class="modal-foot">
          <div class="mono"><strong>Total: <span id="edit-total-val">${formatInteger(totalSteps)}</span> steps</strong></div>
          <div class="row">
            <button type="button" class="btn" data-modal-close>Cancel</button>
            <button type="button" class="btn primary" id="edit-save-btn">Save</button>
          </div>
        </div>
      </div>
    </div>
  `);

  const updateTotalDisplay = () => {
    const sum = state.editModal.draftSteps.reduce((acc, v) => acc + Math.max(0, Math.floor(Number(v) || 0)), 0);
    const totalEl = document.getElementById('edit-total-val');
    if (totalEl) totalEl.textContent = formatInteger(sum);
  };

  modalRoot.querySelectorAll('.hourly-input').forEach((inp) => {
    inp.addEventListener('input', () => {
      const hr = Number(inp.dataset.hour);
      const parsed = Math.max(0, Math.floor(Number(inp.value) || 0));
      state.editModal.draftSteps[hr] = parsed;
      updateTotalDisplay();
    });
  });

  document.getElementById('edit-date-picker')?.addEventListener('change', (ev) => {
    const nextDate = ev.target.value;
    if (!nextDate || nextDate > today) return;
    const entry = getDayEntry(nextDate);
    state.editModal = {
      dateKey: nextDate,
      originalSteps: [...entry.hourlySteps],
      draftSteps: [...entry.hourlySteps],
    };
    renderEditStepsModal();
  });

  document.getElementById('edit-revert-btn')?.addEventListener('click', () => {
    state.editModal.draftSteps = [...state.editModal.originalSteps];
    renderEditStepsModal();
    toast('Reverted hourly edits');
  });

  document.getElementById('edit-clear-btn')?.addEventListener('click', () => {
    const isCurrentToday = state.editModal.dateKey === getToday();
    const curHr = new Date().getHours();
    state.editModal.draftSteps = state.editModal.draftSteps.map((v, hr) => (isCurrentToday && hr > curHr ? v : 0));
    renderEditStepsModal();
  });

  document.getElementById('edit-save-btn')?.addEventListener('click', async () => {
    const { dateKey, draftSteps } = state.editModal;
    const existingEntry = getAllEntriesMap()[dateKey] || null;
    const monthStats = computeMonthStatsForDate(dateKey);

    const outcome = applyHourlyStepEdit({
      dateKey,
      todayKey: getToday(),
      newHourlySteps: draftSteps,
      existingEntry,
      monthStats,
    });

    if (dateKey === getToday()) {
      liveStepThrottler.cancel(dateKey, outcome.deleted ? 0 : outcome.entry.steps);
      state.liveTodayOverride = outcome.deleted ? null : { dateKey, entry: outcome.entry };
    }

    if (outcome.deleted) {
      await syncStore.deleteEntry(dateKey);
      await nativeBridge.replaceNativeDayHourly(dateKey, emptyHourlyArray(), emptyHourlyArray());
      toast(`Cleared & removed ${dateKey}`);
    } else {
      await syncStore.commitEntry(dateKey, outcome.entry);
      await nativeBridge.replaceNativeDayHourly(
        dateKey,
        outcome.entry.hourlySteps,
        outcome.entry.hourlyDurationMs,
      );
      toast(`Saved ${formatInteger(outcome.entry.steps)} steps for ${dateKey}`);
    }

    state.nativeStatus = await nativeBridge.getStatus();
    state.editModal = null;
    closeModal();
    render();
  });
}

// --- Settings View (SPEC §7.4) ---

function renderSettingsView() {
  const settings = getNormalizedSettings();
  const profile = settings.pedometerProfile;
  const display = settings.pedometerDisplay;
  const tracking = settings.pedometerTracking;
  const conn = syncStore.getConnectionConfig();
  const syncStatus = syncStore.getStatus();
  const caps = state.capabilities;
  const perms = state.permissions;
  const swMode = isSoftwareMode(tracking.trackingMode);

  const activeSens = tracking.trackingMode === TRACKING_MODES.SOFTWARE_SAVING
    ? tracking.sensitivitySaving
    : tracking.sensitivityNormal;
  const sensSliderIndex = Math.max(0, Math.min(8, Math.round(activeSens / 10) - 1));
  const otherSwModeName = tracking.trackingMode === TRACKING_MODES.SOFTWARE_SAVING
    ? 'Standard (50 Hz)'
    : 'Energy-saving (5 Hz)';

  const modeDescriptions = {
    [TRACKING_MODES.HARDWARE]: {
      title: 'Hardware Step Sensor',
      desc: 'Uses built-in low-power step counter (zero CPU WakeLock, lowest battery).',
    },
    [TRACKING_MODES.SOFTWARE_NORMAL]: {
      title: 'Standard (50 Hz)',
      desc: 'Adaptive 50 Hz accelerometer DSP with rhythm-scoring walk confirmation.',
    },
    [TRACKING_MODES.SOFTWARE_SAVING]: {
      title: 'Energy-saving (5 Hz)',
      desc: '5 Hz variance-gated cadence detector for phones without a hardware step counter.',
    },
  };

  const modesHtml = caps.availableModes.map((mode) => {
    const info = modeDescriptions[mode] || { title: mode, desc: '' };
    const checked = tracking.trackingMode === mode;
    return `
      <label class="mode-radio-item${checked ? ' is-selected' : ''}">
        <input type="radio" name="trackingMode" value="${mode}" ${checked ? 'checked' : ''}>
        <div>
          <strong>${escapeHtml(info.title)}</strong>
          <small>${escapeHtml(info.desc)}</small>
        </div>
      </label>
    `;
  }).join('');

  const permBadge = (ok, okText = 'Granted', warnText = 'Not granted') =>
    `<span class="perm-badge ${ok ? 'perm-ok' : 'perm-warn'}">${ok ? okText : warnText}</span>`;

  viewEl.innerHTML = `
    <div class="settings-page-head">
      <div>
        <h1>Settings</h1>
        <p class="muted small" style="margin:0;">Changes save immediately and sync across your devices.</p>
      </div>
      <a href="#/${state.lastMainTab}" class="btn">← Back</a>
    </div>

    <!-- Energy-saving -->
    <section class="card">
      <h2>Energy-saving</h2>
      <div class="settings-group">
        <div class="setting-row setting-row-col">
          <div class="setting-info">
            <strong>Tracking Mode</strong>
            <p>Filtered to sensors available on this device.</p>
          </div>
          <div class="mode-radio-list" id="mode-radio-list">${modesHtml}</div>
        </div>

        ${caps.hasStepDetector ? `
        <div class="setting-row">
          <div class="setting-info">
            <strong>Prefer Step Detector (OEM Workaround)</strong>
            <p>Registers <code>TYPE_STEP_DETECTOR</code> ahead of <code>TYPE_STEP_COUNTER</code> if screen-off counting stalls on Realme, Huawei, Xiaomi, or Motorola.${caps.suggestStepDetectorOverride ? ' <strong>Recommended for this device.</strong>' : ''}</p>
          </div>
          <div class="setting-ctrl">
            <label class="toggle-label">
              <input type="checkbox" class="toggle-input" id="set-prefer-detector" ${tracking.preferStepDetector ? 'checked' : ''}>
              <span class="toggle-track"></span>
            </label>
          </div>
        </div>
        ` : ''}

        ${swMode ? `
        <div class="setting-row setting-row-col">
          <div class="row-between">
            <div class="setting-info">
              <strong>Sensor Sleep</strong>
              <p>Periodically pauses the accelerometer and releases CPU WakeLock while stationary.</p>
            </div>
            <label class="toggle-label">
              <input type="checkbox" class="toggle-input" id="set-sleep-enabled" ${tracking.sleepEnabled ? 'checked' : ''}>
              <span class="toggle-track"></span>
            </label>
          </div>
          ${tracking.sleepEnabled ? `
          <div class="row-between" style="padding-top:8px;border-top:1px solid var(--border);">
            <div class="setting-info">
              <strong>Sleep Step Correction</strong>
              <p>Extrapolate steps taken immediately before waking from sensor sleep.</p>
            </div>
            <label class="toggle-label">
              <input type="checkbox" class="toggle-input" id="set-sleep-correction" ${tracking.sleepCorrectionEnabled ? 'checked' : ''}>
              <span class="toggle-track"></span>
            </label>
          </div>
          <div class="row-between">
            <div class="setting-info">
              <strong>Maximum Sleep Interval</strong>
              <p>Progressive backoff ceiling (5s → 10s → max).</p>
            </div>
            <div class="setting-ctrl">
              <select id="set-sleep-max">
                ${SLEEP_MAX_INTERVALS.map((s) => `<option value="${s}" ${tracking.sleepMaxIntervalSec === s ? 'selected' : ''}>${s} seconds</option>`).join('')}
              </select>
            </div>
          </div>
          ` : ''}
        </div>
        ` : ''}

        <div class="setting-row setting-row-col">
          <div class="setting-info">
            <strong>Automatic START / STOP</strong>
            <p>Schedule daily start and stop times using exact alarms.</p>
          </div>
          <div class="row-between">
            <label class="toggle-label">
              <input type="checkbox" class="toggle-input" id="set-auto-start" ${tracking.autoStartEnabled ? 'checked' : ''}>
              <span class="toggle-track"></span>
              <span>Auto-Start</span>
            </label>
            <input type="time" id="set-auto-start-time" value="${escapeHtml(tracking.autoStartTime)}" style="width:auto;">
          </div>
          <div class="row-between">
            <label class="toggle-label">
              <input type="checkbox" class="toggle-input" id="set-auto-stop" ${tracking.autoStopEnabled ? 'checked' : ''}>
              <span class="toggle-track"></span>
              <span>Auto-Stop</span>
            </label>
            <input type="time" id="set-auto-stop-time" value="${escapeHtml(tracking.autoStopTime)}" style="width:auto;">
          </div>
        </div>
      </div>
    </section>

    <!-- Step count adjustment (Software modes only) -->
    ${swMode ? `
    <section class="card">
      <h2>Step count adjustment</h2>
      <div class="settings-group">
        <div class="setting-row setting-row-col">
          <div class="row-between">
            <div class="setting-info">
              <strong>Sensitivity (${tracking.trackingMode === TRACKING_MODES.SOFTWARE_SAVING ? 'Energy-saving 5 Hz' : 'Standard 50 Hz'})</strong>
              <p>Lower reduces false positives in vehicles; higher captures softer footsteps.</p>
            </div>
            <span class="chart-metric-badge mono" id="sens-val-badge">${activeSens}</span>
          </div>
          <input type="range" id="set-sensitivity" min="0" max="8" step="1" value="${sensSliderIndex}">
          <div class="sens-ticks">
            <span>10 (Low)</span><span>30</span><span>50 (Default)</span><span>70</span><span>90 (High)</span>
          </div>
          <label class="row small" style="cursor:pointer;margin-top:4px;">
            <input type="checkbox" id="set-sync-sens" ${tracking.syncSensitivity ? 'checked' : ''} style="width:auto;height:auto;accent-color:var(--accent);">
            <span>Also change sensitivity in ${escapeHtml(otherSwModeName)}</span>
          </label>
        </div>
      </div>
    </section>
    ` : ''}

    <!-- Screen -->
    <section class="card">
      <h2>Screen</h2>
      <div class="settings-group">
        <div class="setting-row">
          <div class="setting-info">
            <strong>Theme</strong>
            <p>Matches Lifestyle Assistant Light &amp; Dark palette.</p>
          </div>
          <div class="seg" role="radiogroup" aria-label="Theme">
            <label class="seg-opt">
              <input type="radio" name="displayTheme" value="light" ${display.theme === 'light' ? 'checked' : ''}>
              <span>Light</span>
            </label>
            <label class="seg-opt">
              <input type="radio" name="displayTheme" value="dark" ${display.theme === 'dark' ? 'checked' : ''}>
              <span>Dark</span>
            </label>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-info">
            <strong>Display day of the week</strong>
            <p>Include weekday prefix in Day and Week date headers.</p>
          </div>
          <div class="setting-ctrl">
            <select id="set-display-dow">
              <option value="false" ${!display.displayDayOfWeek ? 'selected' : ''}>Don't Display</option>
              <option value="true" ${display.displayDayOfWeek ? 'selected' : ''}>Display</option>
            </select>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-info">
            <strong>First day of the week</strong>
            <p>Controls Week tab 7-day boundaries.</p>
          </div>
          <div class="setting-ctrl">
            <select id="set-first-dow">
              <option value="${FIRST_DAY_OF_WEEK.SUNDAY}" ${display.firstDayOfWeek === FIRST_DAY_OF_WEEK.SUNDAY ? 'selected' : ''}>Sunday</option>
              <option value="${FIRST_DAY_OF_WEEK.MONDAY}" ${display.firstDayOfWeek === FIRST_DAY_OF_WEEK.MONDAY ? 'selected' : ''}>Monday</option>
              <option value="${FIRST_DAY_OF_WEEK.SATURDAY}" ${display.firstDayOfWeek === FIRST_DAY_OF_WEEK.SATURDAY ? 'selected' : ''}>Saturday</option>
            </select>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-info">
            <strong>Distance display</strong>
            <p>Controls Distance and Average Speed units.</p>
          </div>
          <div class="setting-ctrl">
            <select id="set-distance-unit">
              <option value="${DISTANCE_UNITS.METER}" ${display.distanceUnit === DISTANCE_UNITS.METER ? 'selected' : ''}>Meter (m)</option>
              <option value="${DISTANCE_UNITS.KILOMETER}" ${display.distanceUnit === DISTANCE_UNITS.KILOMETER ? 'selected' : ''}>Kilometer (km)</option>
              <option value="${DISTANCE_UNITS.MILE}" ${display.distanceUnit === DISTANCE_UNITS.MILE ? 'selected' : ''}>Mile (mi)</option>
            </select>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-info">
            <strong>Walk Map Tiles</strong>
            <p>Theme-aware map style for recorded GPS walks (auto-falls back to Clean SVG when offline).</p>
          </div>
          <div class="setting-ctrl">
            <select id="set-map-tile-provider">
              <option value="${MAP_TILE_PROVIDERS.CARTO}" ${display.mapTileProvider === MAP_TILE_PROVIDERS.CARTO ? 'selected' : ''}>CARTO Positron / Dark Matter</option>
              <option value="${MAP_TILE_PROVIDERS.OSM}" ${display.mapTileProvider === MAP_TILE_PROVIDERS.OSM ? 'selected' : ''}>OpenStreetMap Standard</option>
            </select>
          </div>
        </div>
      </div>
    </section>

    <!-- Personal Information -->
    <section class="card">
      <h2>Personal Information</h2>
      <p class="muted small" style="margin-top:-4px;margin-bottom:12px;">Used dynamically to compute Distance, Calories, and Speed across all historical charts.</p>
      <div class="bio-grid">
        <label class="field">
          <span>Age (0–150)</span>
          <input type="number" id="bio-age" min="0" max="150" value="${profile.age}">
        </label>
        <label class="field">
          <span>Sex</span>
          <select id="bio-sex">
            <option value="${SEX.MALE}" ${profile.sex === SEX.MALE ? 'selected' : ''}>Male</option>
            <option value="${SEX.FEMALE}" ${profile.sex === SEX.FEMALE ? 'selected' : ''}>Female</option>
          </select>
        </label>
        <label class="field">
          <span>Weight (1–999)</span>
          <div class="unit-input-row">
            <input type="number" id="bio-weight" min="1" max="999" value="${profile.weight}">
            <select id="bio-weight-unit">
              <option value="${WEIGHT_UNITS.KG}" ${profile.weightUnit === WEIGHT_UNITS.KG ? 'selected' : ''}>kg</option>
              <option value="${WEIGHT_UNITS.LBS}" ${profile.weightUnit === WEIGHT_UNITS.LBS ? 'selected' : ''}>lbs</option>
            </select>
          </div>
        </label>
        <label class="field">
          <span>Step Length (10–300)</span>
          <div class="unit-input-row">
            <input type="number" id="bio-step-len" min="10" max="300" value="${profile.stepLength}">
            <select id="bio-step-len-unit">
              <option value="${STEP_LENGTH_UNITS.CM}" ${profile.stepLengthUnit === STEP_LENGTH_UNITS.CM ? 'selected' : ''}>cm</option>
              <option value="${STEP_LENGTH_UNITS.INCH}" ${profile.stepLengthUnit === STEP_LENGTH_UNITS.INCH ? 'selected' : ''}>in</option>
            </select>
          </div>
        </label>
      </div>
    </section>

    <!-- Data & Multi-Device Sync -->
    <section class="card">
      <h2>Data &amp; Multi-Device Sync</h2>
      <div class="settings-group">
        <div class="setting-row setting-row-col">
          <div class="row-between">
            <div class="setting-info">
              <strong>Sync Server Connection</strong>
              <p id="sync-status-detail">
                Status: <strong>${escapeHtml(syncStatus.label)}</strong>
                • Rev ${syncStatus.lastSyncedRev}
                • ${syncStatus.pendingCount} pending
                ${syncStatus.lastSyncedAt ? `• Last synced ${new Date(syncStatus.lastSyncedAt).toLocaleTimeString()}` : ''}
              </p>
            </div>
          </div>
          <label class="field">
            <span>Server URL (leave blank for same-origin in browser)</span>
            <input type="url" id="conn-url" placeholder="http://10.0.2.2:4322 or https://your-host" value="${escapeHtml(conn.serverUrl)}">
          </label>
          <label class="field">
            <span>Bearer API Token (optional)</span>
            <input type="password" id="conn-token" placeholder="Optional API_TOKEN" value="${escapeHtml(conn.apiToken)}">
          </label>
          <div class="row">
            <button type="button" class="btn" id="conn-test-btn">Test connection</button>
            <button type="button" class="btn primary" id="conn-save-btn">Save &amp; Sync</button>
          </div>
        </div>

        <div class="setting-row setting-row-col">
          <div class="setting-info">
            <strong>CSV Backup &amp; Additive Restore (SPEC §5.3)</strong>
            <p>Exports 49-column <code>walk_data.csv</code> plus <code>settings.json</code>. Restoring adds missing dates without overwriting existing local days.</p>
          </div>
          <div class="row">
            <button type="button" class="btn" id="csv-export-btn">CSV Backup</button>
            <button type="button" class="btn" id="csv-restore-btn">CSV Restore…</button>
            <input type="file" id="csv-file-input" accept=".csv,text/csv" hidden>
          </div>
        </div>

        <div class="setting-row setting-row-col">
          <div class="setting-info">
            <strong>JSON Full Export / Import</strong>
            <p>Full multi-device backup compatible with <code>/api/v1/export</code> and <code>/api/v1/import</code>.</p>
          </div>
          <div class="row">
            <button type="button" class="btn" id="json-export-btn">Export JSON</button>
            <button type="button" class="btn" id="json-import-btn">Import JSON…</button>
            <input type="file" id="json-file-input" accept=".json,application/json" hidden>
          </div>
        </div>
      </div>
    </section>

    <!-- Troubleshooting & Android Permissions -->
    <section class="card">
      <h2>Troubleshooting &amp; Android Permissions</h2>
      <div class="settings-group">
        <div class="setting-row">
          <div class="setting-info">
            <strong>Activity Recognition</strong>
            <p>Required for Hardware Step Counter mode (Android 10+).</p>
          </div>
          <div class="setting-ctrl">
            ${permBadge(perms.activityRecognitionGranted)}
            <button type="button" class="btn btn-sm" id="perm-req-activity">Request</button>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-info">
            <strong>Notifications</strong>
            <p>Displays ongoing silent step count in the notification shade (Android 13+).</p>
          </div>
          <div class="setting-ctrl">
            ${permBadge(perms.notificationsGranted)}
            <button type="button" class="btn btn-sm" id="perm-req-notif">Request</button>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-info">
            <strong>Location (Recorded Walks Only)</strong>
            <p>Used only when you tap Record Walk; never polled in the background when idle.</p>
          </div>
          <div class="setting-ctrl">
            ${permBadge(perms.locationFineGranted, perms.gpsProviderEnabled === false ? 'GPS Off' : 'Granted', 'Not granted')}
            <button type="button" class="btn btn-sm" id="perm-req-location">Request</button>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-info">
            <strong>Exact Alarms</strong>
            <p>Used for Auto-Start / Auto-Stop schedules and sensor sleep wakeups.</p>
          </div>
          <div class="setting-ctrl">
            ${permBadge(perms.exactAlarmsGranted, 'Allowed', 'Restricted')}
            <button type="button" class="btn btn-sm" id="perm-open-alarms">Settings</button>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-info">
            <strong>Battery Optimization Exemption</strong>
            <p>Prevents aggressive OEM task killers from terminating background step counting.</p>
          </div>
          <div class="setting-ctrl">
            ${permBadge(perms.batteryOptimizationIgnored, 'Exempt', 'Optimized')}
            <button type="button" class="btn btn-sm" id="perm-open-battery">Exempt</button>
          </div>
        </div>

        <div class="setting-row setting-row-col">
          <div class="setting-info">
            <strong>Step counting stops automatically</strong>
            <p>If background counting pauses when the screen is locked, disable battery optimization above and check your manufacturer's background app settings:</p>
          </div>
          <div class="oem-grid">
            <div class="oem-card"><strong>Huawei / Honor</strong>Settings → Battery → App launch → Pedometer → Manage manually (enable Auto-launch, Secondary launch, Run in background).</div>
            <div class="oem-card"><strong>Xiaomi / Redmi / Poco</strong>Settings → Apps → Pedometer → Battery saver → No restrictions, and enable Autostart.</div>
            <div class="oem-card"><strong>Oppo</strong>Settings → Battery → More settings → Optimize battery use → Pedometer → Don't optimize.</div>
            <div class="oem-card"><strong>Realme</strong>App Info → Battery usage → Allow foreground &amp; background activity; enable Prefer Step Detector if needed.</div>
            <div class="oem-card"><strong>Vivo</strong>Settings → Battery → Background power consumption management → Pedometer → High background power usage.</div>
            <div class="oem-card"><strong>ZTE</strong>Settings → Battery → Power management for apps → Pedometer → disable Auto-freeze &amp; Background clean-up.</div>
          </div>
        </div>

        <div class="faq-list">
          <details class="faq-item">
            <summary>Why is battery usage higher than expected?</summary>
            <div class="faq-body">
              <p>If your phone has a built-in step counter, select <strong>Hardware Step Sensor</strong> mode — it uses the low-power sensor hub with zero CPU WakeLock.</p>
              <p>On devices without a hardware step counter, switch to <strong>Energy-saving (5 Hz)</strong> mode and enable <strong>Sensor Sleep</strong> to release the WakeLock while stationary.</p>
            </div>
          </details>
          <details class="faq-item">
            <summary>Does it count steps when the screen is off?</summary>
            <div class="faq-body">
              <p>Yes. Hardware mode batches steps inside the SoC sensor hub while the screen is off. Software modes run in a health foreground service and automatically re-register the accelerometer if the OEM pauses sensor delivery on screen-off.</p>
            </div>
          </details>
          <details class="faq-item">
            <summary>Step count is too high or too low</summary>
            <div class="faq-body">
              <p>In Software modes, open <strong>Step count adjustment → Sensitivity</strong> and lower it (10–40) if vehicle vibration causes extra steps, or raise it (60–90) if carried in a loose bag.</p>
              <p>Check your <strong>Step Length</strong> under Personal Information if distance or calories look off.</p>
            </div>
          </details>
          <details class="faq-item">
            <summary>Step counting stopped suddenly</summary>
            <div class="faq-body">
              <p>Verify <strong>Battery Optimization Exemption</strong> is enabled above. On Realme, Huawei, Xiaomi, or Motorola devices, enabling <strong>Prefer Step Detector</strong> often resolves stalled hardware counters. If a sensor malfunction warning appears, reboot your phone to reset the sensor HAL.</p>
            </div>
          </details>
        </div>
      </div>
    </section>
  `;

  bindSettingsEvents(settings);
}

function bindSettingsEvents(settings) {
  const commitTrackingPatch = async (patch) => {
    await syncStore.commitSettings({ pedometerTracking: patch });
    const updated = getNormalizedSettings().pedometerTracking;
    await nativeBridge.updateNativeConfig(updated);
    state.nativeStatus = await nativeBridge.getStatus();
    render();
  };

  // Mode radio list
  viewEl.querySelectorAll('input[name="trackingMode"]').forEach((radio) => {
    radio.addEventListener('change', async () => {
      if (!radio.checked) return;
      await commitTrackingPatch({ trackingMode: radio.value });
      toast(`Mode set to ${modeLabel(radio.value)}`);
    });
  });

  document.getElementById('set-prefer-detector')?.addEventListener('change', (ev) => {
    commitTrackingPatch({ preferStepDetector: ev.target.checked });
  });

  document.getElementById('set-sleep-enabled')?.addEventListener('change', (ev) => {
    commitTrackingPatch({ sleepEnabled: ev.target.checked });
  });

  document.getElementById('set-sleep-correction')?.addEventListener('change', (ev) => {
    commitTrackingPatch({ sleepCorrectionEnabled: ev.target.checked });
  });

  document.getElementById('set-sleep-max')?.addEventListener('change', (ev) => {
    commitTrackingPatch({ sleepMaxIntervalSec: Number(ev.target.value) });
  });

  // Auto-Start / Auto-Stop with exact-alarm check (SPEC §7.4)
  const handleAutoToggle = async (field, checked) => {
    if (checked) {
      state.permissions = await nativeBridge.getPermissionsStatus();
      if (!state.permissions.exactAlarmsGranted) {
        state.pendingExactAlarmField = field;
        toast('Exact alarm permission required — opening settings', 'warn');
        await nativeBridge.openExactAlarmSettings();
        state.permissions = await nativeBridge.getPermissionsStatus();
        if (!state.permissions.exactAlarmsGranted) {
          render();
          return;
        }
        state.pendingExactAlarmField = null;
      }
    } else if (state.pendingExactAlarmField === field) {
      state.pendingExactAlarmField = null;
    }
    await commitTrackingPatch({ [field]: checked });
  };

  document.getElementById('set-auto-start')?.addEventListener('change', (ev) => {
    handleAutoToggle('autoStartEnabled', ev.target.checked);
  });
  document.getElementById('set-auto-start-time')?.addEventListener('change', (ev) => {
    if (ev.target.value) commitTrackingPatch({ autoStartTime: ev.target.value });
  });
  document.getElementById('set-auto-stop')?.addEventListener('change', (ev) => {
    handleAutoToggle('autoStopEnabled', ev.target.checked);
  });
  document.getElementById('set-auto-stop-time')?.addEventListener('change', (ev) => {
    if (ev.target.value) commitTrackingPatch({ autoStopTime: ev.target.value });
  });

  // Sensitivity slider & sync checkbox
  const sensSlider = document.getElementById('set-sensitivity');
  const sensBadge = document.getElementById('sens-val-badge');
  sensSlider?.addEventListener('input', () => {
    const stored = (Number(sensSlider.value) + 1) * 10;
    if (sensBadge) sensBadge.textContent = String(stored);
  });
  sensSlider?.addEventListener('change', () => {
    const stored = (Number(sensSlider.value) + 1) * 10;
    const tr = getNormalizedSettings().pedometerTracking;
    const isSaving = tr.trackingMode === TRACKING_MODES.SOFTWARE_SAVING;
    const patch = isSaving ? { sensitivitySaving: stored } : { sensitivityNormal: stored };
    if (tr.syncSensitivity) {
      patch.sensitivityNormal = stored;
      patch.sensitivitySaving = stored;
    }
    commitTrackingPatch(patch);
  });

  document.getElementById('set-sync-sens')?.addEventListener('change', (ev) => {
    const syncOn = ev.target.checked;
    const tr = getNormalizedSettings().pedometerTracking;
    const activeVal = tr.trackingMode === TRACKING_MODES.SOFTWARE_SAVING
      ? tr.sensitivitySaving
      : tr.sensitivityNormal;
    const patch = { syncSensitivity: syncOn };
    if (syncOn) {
      patch.sensitivityNormal = activeVal;
      patch.sensitivitySaving = activeVal;
    }
    commitTrackingPatch(patch);
  });

  // Screen settings
  viewEl.querySelectorAll('input[name="displayTheme"]').forEach((radio) => {
    radio.addEventListener('change', async () => {
      if (!radio.checked) return;
      applyTheme(radio.value);
      await syncStore.commitSettings({ pedometerDisplay: { theme: radio.value } });
    });
  });

  document.getElementById('set-display-dow')?.addEventListener('change', async (ev) => {
    await syncStore.commitSettings({
      pedometerDisplay: { displayDayOfWeek: ev.target.value === 'true' },
    });
  });

  document.getElementById('set-first-dow')?.addEventListener('change', async (ev) => {
    await syncStore.commitSettings({
      pedometerDisplay: { firstDayOfWeek: Number(ev.target.value) },
    });
  });

  document.getElementById('set-distance-unit')?.addEventListener('change', async (ev) => {
    await syncStore.commitSettings({
      pedometerDisplay: { distanceUnit: Number(ev.target.value) },
    });
  });

  document.getElementById('set-map-tile-provider')?.addEventListener('change', async (ev) => {
    const provider = ev.target.value;
    await syncStore.commitSettings({
      pedometerDisplay: { mapTileProvider: provider },
    });
    const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    hudMapController?.setTheme(theme, provider);
    detailMapController?.setTheme(theme, provider);
  });

  // Personal Information (immediate update)
  const commitBio = async (patch) => {
    const merged = normalizeSettings({
      ...syncStore.doc.settings,
      pedometerProfile: { ...settings.pedometerProfile, ...patch },
    }).pedometerProfile;
    await syncStore.commitSettings({ pedometerProfile: merged });
  };

  document.getElementById('bio-age')?.addEventListener('change', (ev) => {
    commitBio({ age: Number(ev.target.value) });
  });
  document.getElementById('bio-sex')?.addEventListener('change', (ev) => {
    commitBio({ sex: Number(ev.target.value) });
  });
  document.getElementById('bio-weight')?.addEventListener('change', (ev) => {
    commitBio({ weight: Number(ev.target.value) });
  });
  document.getElementById('bio-weight-unit')?.addEventListener('change', (ev) => {
    commitBio({ weightUnit: Number(ev.target.value) });
  });
  document.getElementById('bio-step-len')?.addEventListener('change', (ev) => {
    commitBio({ stepLength: Number(ev.target.value) });
  });
  document.getElementById('bio-step-len-unit')?.addEventListener('change', (ev) => {
    commitBio({ stepLengthUnit: Number(ev.target.value) });
  });

  // Sync Server Connection
  document.getElementById('conn-test-btn')?.addEventListener('click', async () => {
    const serverUrl = document.getElementById('conn-url')?.value.trim() || '';
    const apiToken = document.getElementById('conn-token')?.value.trim() || '';
    try {
      const res = await syncStore.testConnection({ serverUrl, apiToken });
      if (res.authRequired && !res.authenticated) {
        toast('Server reachable, but Bearer token is invalid or missing', 'warn');
      } else {
        toast(`Connected! Server rev ${res.serverRev ?? 0}`);
      }
    } catch (err) {
      toast(`Connection failed: ${err.message}`, 'error');
    }
  });

  document.getElementById('conn-save-btn')?.addEventListener('click', async () => {
    const serverUrl = document.getElementById('conn-url')?.value.trim() || '';
    const apiToken = document.getElementById('conn-token')?.value.trim() || '';
    const result = await syncStore.updateConnection({ serverUrl, apiToken });
    render();
    if (result.ok) toast('Connection saved and synced');
    else toast(result.status?.lastError || 'Saved (currently offline)', 'warn');
  });

  // CSV Backup & Restore
  document.getElementById('csv-export-btn')?.addEventListener('click', () => {
    const entries = getAllEntriesMap();
    const csv = exportEntriesToCsv(entries, { todayKey: getToday() });
    downloadTextFile('walk_data.csv', csv, 'text/csv;charset=utf-8');
    const settingsPayload = JSON.stringify(getNormalizedSettings(), null, 2);
    setTimeout(() => {
      downloadTextFile('pedometer-settings.json', settingsPayload, 'application/json;charset=utf-8');
    }, 250);
    toast('Downloaded walk_data.csv & pedometer-settings.json');
  });

  const csvFileInput = document.getElementById('csv-file-input');
  document.getElementById('csv-restore-btn')?.addEventListener('click', () => {
    if (csvFileInput) {
      csvFileInput.value = '';
      csvFileInput.click();
    }
  });
  csvFileInput?.addEventListener('change', async () => {
    const file = csvFileInput.files?.[0];
    if (!file) return;
    const csvText = await file.text();
    const parsedRows = parseCsvWalkData(csvText);
    if (!parsedRows.length) {
      toast('No valid walk_data.csv rows found in that file', 'error');
      return;
    }
    openCsvRestoreConfirmModal(csvText, parsedRows);
  });

  // JSON Export & Import
  document.getElementById('json-export-btn')?.addEventListener('click', () => {
    const payload = {
      version: 1,
      exportedAt: new Date().toISOString(),
      settings: getNormalizedSettings(),
      entries: getAllEntriesMap(),
    };
    downloadTextFile(`pedometer-backup-${getToday()}.json`, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
    toast('Exported full JSON backup');
  });

  const jsonFileInput = document.getElementById('json-file-input');
  document.getElementById('json-import-btn')?.addEventListener('click', () => {
    if (jsonFileInput) {
      jsonFileInput.value = '';
      jsonFileInput.click();
    }
  });
  jsonFileInput?.addEventListener('change', async () => {
    const file = jsonFileInput.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!parsed || typeof parsed !== 'object' || !parsed.entries) {
        throw new Error('Missing entries object in JSON backup');
      }
      const res = await syncStore.importBackup(parsed, { mode: 'merge', importSettings: true });
      const mergedDays = Object.entries(parsed.entries).map(([dateKey, d]) => ({ dateKey, ...normalizeDayEntry(d) }));
      await nativeBridge.importAdditiveNativeHistory(mergedDays);
      render();
      toast(`Imported JSON backup (${res.mode})`);
    } catch (err) {
      toast(`JSON import failed: ${err.message}`, 'error');
    }
  });

  // Permissions actions
  document.getElementById('perm-req-activity')?.addEventListener('click', async () => {
    await nativeBridge.requestActivityRecognition();
    state.permissions = await nativeBridge.getPermissionsStatus();
    render();
  });
  document.getElementById('perm-req-notif')?.addEventListener('click', async () => {
    await nativeBridge.requestNotifications();
    state.permissions = await nativeBridge.getPermissionsStatus();
    render();
  });
  document.getElementById('perm-req-location')?.addEventListener('click', async () => {
    await nativeBridge.requestLocationPermission?.();
    state.permissions = await nativeBridge.getPermissionsStatus();
    render();
  });
  document.getElementById('perm-open-alarms')?.addEventListener('click', async () => {
    await nativeBridge.openExactAlarmSettings();
    state.permissions = await nativeBridge.getPermissionsStatus();
    render();
  });
  document.getElementById('perm-open-battery')?.addEventListener('click', async () => {
    await nativeBridge.openBatteryOptimizationSettings();
    state.permissions = await nativeBridge.getPermissionsStatus();
    render();
  });
}

function openCsvRestoreConfirmModal(csvText, parsedRows) {
  const existing = getAllEntriesMap();
  const preview = mergeRestoredCsv(existing, parsedRows);

  renderModal(`
    <div class="modal-backdrop" data-modal-close>
      <div class="modal-panel" role="dialog" aria-modal="true" aria-labelledby="csv-restore-title">
        <div class="modal-head">
          <h2 id="csv-restore-title">Restore CSV Backup</h2>
          <button type="button" class="btn icon" data-modal-close aria-label="Close">✕</button>
        </div>
        <div class="modal-body">
          <p><strong>Your current walk data will be kept and backup walk data will be added.</strong> Settings will be overwritten if you also select a settings JSON file below.</p>
          <div class="setting-row" style="margin:12px 0;">
            <div class="setting-info">
              <strong>Merge preview (${parsedRows.length} rows parsed)</strong>
              <p><strong>${preview.addedDates.length}</strong> new date(s) will be added • <strong>${preview.skippedDates.length}</strong> existing date(s) preserved untouched.</p>
            </div>
          </div>
          <label class="field">
            <span>Optional companion settings JSON (<code>pedometer-settings.json</code>)</span>
            <input type="file" id="csv-settings-file" accept=".json,application/json" style="height:auto;padding:8px;">
          </label>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" data-modal-close>Cancel</button>
          <button type="button" class="btn primary" id="csv-confirm-btn">Restore Now</button>
        </div>
      </div>
    </div>
  `);

  document.getElementById('csv-confirm-btn')?.addEventListener('click', async () => {
    const wasTracking = state.nativeStatus.isTracking;
    if (wasTracking) {
      await nativeBridge.stopTracking();
    }

    try {
      const existingNow = getAllEntriesMap();
      const merged = mergeRestoredCsv(existingNow, parsedRows);
      const toCommit = {};
      const nativeAdd = [];
      for (const dk of merged.addedDates) {
        toCommit[dk] = merged.mergedEntries[dk];
        nativeAdd.push({ dateKey: dk, ...merged.mergedEntries[dk] });
      }

      if (merged.addedDates.length > 0) {
        await nativeBridge.importAdditiveNativeHistory(nativeAdd);
        await syncStore.commitEntries(toCommit);
      }

      // Optional companion settings overwrite
      const settingsFile = document.getElementById('csv-settings-file')?.files?.[0];
      if (settingsFile) {
        const rawSettings = JSON.parse(await settingsFile.text());
        const normalized = normalizeSettings(rawSettings);
        await syncStore.commitSettings(normalized);
        applyTheme(normalized.pedometerDisplay.theme);
        await nativeBridge.updateNativeConfig(normalized.pedometerTracking);
      }

      await syncStore.syncNow();
      closeModal();
      toast(`Restored ${merged.addedDates.length} new day(s); kept ${merged.skippedDates.length} existing day(s)`);
    } catch (err) {
      toast(`CSV restore failed: ${err.message}`, 'error');
    } finally {
      if (wasTracking) {
        await nativeBridge.startTracking();
      }
      state.nativeStatus = await nativeBridge.getStatus();
      render();
    }
  });
}

// --- Modal Plumbing ---

function renderModal(html) {
  if (!modalRoot) return;
  modalRoot.innerHTML = html;
  modalRoot.querySelectorAll('[data-modal-close]').forEach((el) => {
    el.addEventListener('click', (ev) => {
      if (ev.target === el || el.tagName === 'BUTTON') {
        state.editModal = null;
        closeModal();
      }
    });
  });
}

function closeModal() {
  if (modalRoot) modalRoot.innerHTML = '';
}

// --- Share Action ---

async function handleShare() {
  if (state.route === 'walk-detail') {
    document.getElementById('walk-detail-share-btn')?.click();
    return;
  }
  if (state.route === 'settings' || state.route === 'walks') {
    const target = state.lastMainTab === 'week' || state.lastMainTab === 'month' ? state.lastMainTab : 'day';
    location.hash = `#/${target}`;
    await new Promise((r) => setTimeout(r, 40));
  }
  const settings = getNormalizedSettings();
  const period = currentPeriodInfo(settings);
  const { summary, metricMeta } = computeViewData(settings, period);
  const chartSvg = document.querySelector('#ped-chart-container svg');

  try {
    const res = await shareSummarySnapshot({
      dateSlug: period.dateSlug,
      dateTitle: period.title,
      tabLabel: period.tabLabel,
      metricLabel: metricMeta.label,
      summary,
      chartSvg,
      nativeBridge,
    });
    if (res.method === 'download') {
      toast(res.copied ? `Saved ${res.filename} & copied "${res.caption}"` : `Saved ${res.filename}`);
    } else if (res.method === 'web-share' || res.method === 'native') {
      toast(`Shared: "${res.caption}"`);
    }
  } catch (err) {
    toast(`Share failed: ${err.message}`, 'error');
  }
}

// --- Routing & Render Dispatch ---

function parseRoute() {
  const raw = (location.hash || '#/day').replace(/^#\/?/, '').split('?')[0];
  const lower = raw.toLowerCase();
  if (lower === 'week' || lower === 'month' || lower === 'walks' || lower === 'settings' || lower === 'day') {
    return { route: lower, walkId: null };
  }
  const walkMatch = raw.match(/^walks\/([^/]+)$/i);
  if (walkMatch) {
    return { route: 'walk-detail', walkId: decodeURIComponent(walkMatch[1]) };
  }
  return { route: 'day', walkId: null };
}

function render() {
  if (state.route === 'settings') {
    destroyDetailMap();
    renderSettingsView();
  } else if (state.route === 'walks') {
    renderWalksView();
  } else if (state.route === 'walk-detail') {
    renderWalkDetailRoute();
  } else {
    renderMainView();
  }
}

function onHashChange() {
  const parsed = parseRoute();
  if (parsed.route === 'day' || parsed.route === 'week' || parsed.route === 'month' || parsed.route === 'walks') {
    state.lastMainTab = parsed.route;
  }
  if (parsed.route !== state.route || parsed.walkId !== state.activeWalkId) {
    state.selectedChartIndex = null;
  }
  state.route = parsed.route;
  state.activeWalkId = parsed.walkId;
  closeOverflowMenu();
  render();
}

// --- Topbar Controls ---

function closeOverflowMenu() {
  if (overflowMenuEl) overflowMenuEl.hidden = true;
  overflowBtnEl?.setAttribute('aria-expanded', 'false');
}

function bindTopbar() {
  syncPillEl?.addEventListener('click', async () => {
    const st = syncStore.getStatus();
    if (st.status === 'unconfigured' || st.status === 'auth-required') {
      location.hash = '#/settings';
      return;
    }
    await flushLiveStepsNow();
    const ok = await syncStore.syncNow();
    if (nativeBridge.isNativeAndroid()) {
      await reconcileNativeWithStore();
      state.nativeStatus = await nativeBridge.getStatus();
      render();
    }
    toast(ok ? 'Synced with server' : 'Offline — changes queued locally', ok ? 'info' : 'warn');
  });

  themeToggleEl?.addEventListener('click', async () => {
    const current = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    const next = current === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    await syncStore.commitSettings({ pedometerDisplay: { theme: next } });
    if (state.route === 'settings') render();
  });

  overflowBtnEl?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (!overflowMenuEl) return;
    const willOpen = overflowMenuEl.hidden;
    overflowMenuEl.hidden = !willOpen;
    overflowBtnEl.setAttribute('aria-expanded', String(willOpen));
  });

  overflowMenuEl?.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.action;
      closeOverflowMenu();
      if (action === 'edit-steps') openEditStepsModal();
      else if (action === 'share') handleShare();
      else if (action === 'settings') location.hash = '#/settings';
    });
  });

  document.addEventListener('click', (ev) => {
    if (overflowMenuEl && !overflowMenuEl.hidden && !overflowMenuEl.contains(ev.target) && ev.target !== overflowBtnEl) {
      closeOverflowMenu();
    }
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      closeOverflowMenu();
      if (state.editModal || (modalRoot && modalRoot.innerHTML)) {
        state.editModal = null;
        closeModal();
      }
    }
  });
}

// --- Bootstrap ---

async function bootstrap() {
  bindTopbar();
  window.addEventListener('hashchange', onHashChange);

  syncStore.onStatus((st) => {
    renderSyncPill(st);
    const detailEl = document.getElementById('sync-status-detail');
    if (detailEl) {
      detailEl.innerHTML = `Status: <strong>${escapeHtml(st.label)}</strong> • Rev ${st.lastSyncedRev} • ${st.pendingCount} pending${st.lastSyncedAt ? ` • Last synced ${new Date(st.lastSyncedAt).toLocaleTimeString()}` : ''}`;
    }
  });

  syncStore.onRemoteChange(async (doc, details) => {
    // Reconcile remote updates from SSE / another device
    const today = getToday();
    const remoteEntries = details?.remoteEntryChanges || [];
    const remoteSettings = details?.remoteSettingChanges || [];
    const remoteWalks = details?.remoteWalkChanges || [];

    if (nativeBridge.isNativeAndroid()) {
      if (remoteEntries.length > 0) {
        const touchedToday = remoteEntries.some((e) => e.dateKey === today);
        if (touchedToday) {
          const nextToday = doc.entries[today] ? normalizeDayEntry(doc.entries[today]) : normalizeDayEntry({});
          liveStepThrottler.cancel(today, nextToday.steps);
          state.liveTodayOverride = null;
        }
        await applyRemoteEntryChangesToNative(nativeBridge, remoteEntries);
      }
      if (remoteWalks.length > 0) {
        await applyRemoteWalkChangesToNative(nativeBridge, remoteWalks);
      }
      if (remoteSettings.some((s) => s.section === 'pedometerTracking')) {
        const nextTracking = getNormalizedSettings().pedometerTracking;
        await nativeBridge.updateNativeConfig(nextTracking);
      }
      if (remoteEntries.length > 0 || remoteSettings.length > 0) {
        state.nativeStatus = await nativeBridge.getStatus();
      }
    } else {
      if (state.liveTodayOverride && doc.entries[today]) {
        state.liveTodayOverride = null;
      }
      nativeBridge.hydrateSimulatorEntries?.(doc.entries);
    }

    const remoteTheme = doc.settings?.pedometerDisplay?.theme;
    if (remoteTheme === 'dark' || remoteTheme === 'light') {
      applyTheme(remoteTheme);
    }
    const remoteMinDates = details?.remoteMinuteDates || [];
    if (state.route === 'day' && remoteMinDates.includes(state.anchorDateKey)) {
      ensureDayPrecisionLoaded(state.anchorDateKey, { forceRefresh: true });
    }
    render();
  });

  // Initialize local store & initial sync
  await syncStore.init();
  renderSyncPill(syncStore.getStatus());

  // Initialize native bridge / browser simulator
  state.capabilities = await nativeBridge.getCapabilities();
  state.permissions = await nativeBridge.getPermissionsStatus();
  state.nativeStatus = await nativeBridge.getStatus();

  if (nativeBridge.isNativeAndroid()) {
    await reconcileNativeWithStore();
  } else {
    nativeBridge.hydrateSimulatorEntries?.(syncStore.doc.entries);
  }

  const normalized = getNormalizedSettings();
  if (!state.capabilities.availableModes.includes(normalized.pedometerTracking.trackingMode)) {
    normalized.pedometerTracking.trackingMode = state.capabilities.recommendedMode;
  }

  // Respect saved display theme if server/local settings already have one
  const storedDisplayTheme = syncStore.doc.settings?.pedometerDisplay?.theme;
  if (storedDisplayTheme === 'dark' || storedDisplayTheme === 'light') {
    applyTheme(storedDisplayTheme);
  }

  await nativeBridge.updateNativeConfig(normalized.pedometerTracking);
  state.nativeStatus = await nativeBridge.getStatus();

  // Seed live step sync throttler baseline with current today's synced total
  const initialToday = getToday();
  liveStepThrottler.seed(initialToday, getDayEntry(initialToday).steps);

  // Restore any active or crash-recovered GPS walk session
  if (typeof nativeBridge.getActiveWalkSession === 'function') {
    const activeWalkRes = await nativeBridge.getActiveWalkSession().catch(() => null);
    if (activeWalkRes?.active && activeWalkRes.session) {
      if (activeWalkRes.needsRecovery) {
        state.recoveredWalk = activeWalkRes.session;
      } else {
        state.activeWalk = activeWalkRes.session;
        const tr = await nativeBridge.getWalkTrack?.(activeWalkRes.session.sessionId || activeWalkRes.session.id).catch(() => null);
        if (tr?.points?.length) state.activeWalk.points = tr.points;
      }
      renderWalkHudRoot();
    }
  }

  // Subscribe to native / simulator events
  nativeBridge.onStepUpdate(async (payload) => {
    const dk = payload.dateKey || getToday();
    const entry = normalizeDayEntry({
      hourlySteps: payload.hourlySteps,
      hourlyDurationMs: payload.hourlyDurationMs,
      pedometerSource: payload.pedometerSource || payload.trackingMode || 'hardware',
    });
    if (dk === getToday()) {
      state.liveTodayOverride = { dateKey: dk, entry };
      state.nativeStatus.todaySteps = entry.steps;
      state.nativeStatus.todayDurationMs = entry.activeDurationMs;
      scheduleLiveStepCommit(dk, entry);
      syncTodayMinuteBucketsNow({ immediate: false }).catch(() => {});
    } else {
      await syncStore.commitEntry(dk, entry);
    }
    if (state.route !== 'settings' && state.route !== 'walk-detail' && !state.editModal) {
      render();
    }
  });

  nativeBridge.onWalkUpdate?.((livePayload) => {
    if (!livePayload) return;
    const prevPoints = Array.isArray(state.activeWalk?.points) ? state.activeWalk.points : [];
    const incomingPoints = Array.isArray(livePayload.points) ? livePayload.points : null;
    let nextPoints = prevPoints;
    if (incomingPoints) {
      nextPoints = incomingPoints;
    } else if (livePayload.latestPoint) {
      const last = prevPoints[prevPoints.length - 1];
      if (!last || last.tsMs !== livePayload.latestPoint.tsMs) {
        nextPoints = [...prevPoints, livePayload.latestPoint];
      }
    }

    const statusChanged = !state.activeWalk || state.activeWalk.status !== livePayload.status;
    state.activeWalk = {
      ...state.activeWalk,
      ...livePayload,
      points: nextPoints,
    };

    if (statusChanged) {
      renderWalkHudRoot();
    } else {
      patchActiveWalkHudDom(state.activeWalk, getNormalizedSettings().pedometerDisplay.distanceUnit);
      hudMapController?.setPoints(nextPoints, { fitBounds: false });
    }
  });

  nativeBridge.onWalkFinished?.(async (payload) => {
    // Handles walks finished externally (e.g., from Android notification STOP action)
    if (!state.activeWalk && !state.recoveredWalk) return;
    state.activeWalk = null;
    state.recoveredWalk = null;
    renderWalkHudRoot();
    if (!payload?.discarded && payload?.session) {
      await syncStore.commitWalkSession(payload.session, payload.compactTrack || []);
      await syncTodayMinuteBucketsNow({ immediate: true });
      render();
    }
  });

  nativeBridge.onDateChanged((payload) => {
    flushLiveStepsNow().catch(() => {});
    const nextToday = payload?.todayDateKey || payload?.newDateKey || payload?.dateKey || todayKey();
    const prevToday = state.nativeStatus.todayDateKey;
    state.nativeStatus.todayDateKey = nextToday;
    state.nativeStatus.todaySteps = 0;
    state.nativeStatus.todayDurationMs = 0;
    state.liveTodayOverride = null;
    liveStepThrottler.seed(nextToday, 0);
    if (state.anchorDateKey === prevToday) {
      state.anchorDateKey = nextToday;
    }
    render();
    toast(`New day started (${nextToday})`);
  });

  nativeBridge.onTrackingStateChanged((status) => {
    state.nativeStatus = { ...state.nativeStatus, ...status };
    if (status?.isTracking === false) {
      flushLiveStepsNow().catch(() => {});
    }
    render();
  });

  nativeBridge.onSensorHealthWarning((payload) => {
    const msg = payload?.message || null;
    state.nativeStatus.sensorWarning = msg;
    if (msg) {
      state.sensorWarningDismissed = false;
    }
    render();
  });

  // App resume / pause lifecycle (Capacitor @capacitor/app + visibilitychange)
  nativeBridge.onAppStateChange?.(async ({ isActive }) => {
    if (!isActive) {
      await flushLiveStepsNow();
      return;
    }

    const prevToday = state.nativeStatus.todayDateKey;
    state.permissions = await nativeBridge.getPermissionsStatus();
    state.nativeStatus = await nativeBridge.getStatus();

    // Complete deferred Auto-Start / Auto-Stop toggle after returning from Exact Alarm Settings
    if (state.pendingExactAlarmField && state.permissions.exactAlarmsGranted) {
      const pendingField = state.pendingExactAlarmField;
      state.pendingExactAlarmField = null;
      await syncStore.commitSettings({ pedometerTracking: { [pendingField]: true } });
      await nativeBridge.updateNativeConfig(getNormalizedSettings().pedometerTracking);
      toast('Exact alarm permission granted — schedule enabled');
    }

    const nextToday = state.nativeStatus.todayDateKey || todayKey();
    if (prevToday && nextToday !== prevToday) {
      state.liveTodayOverride = null;
      if (state.anchorDateKey === prevToday) {
        state.anchorDateKey = nextToday;
      }
    }

    if (nativeBridge.isNativeAndroid()) {
      await syncStore.syncNow();
      await reconcileNativeWithStore();
      const freshToday = await nativeBridge.getNativeDayData(nextToday);
      if (freshToday) {
        const norm = normalizeDayEntry(freshToday);
        state.nativeStatus.todaySteps = norm.steps;
        state.nativeStatus.todayDurationMs = norm.activeDurationMs;
      }
    }

    if (typeof nativeBridge.getActiveWalkSession === 'function') {
      const activeWalkRes = await nativeBridge.getActiveWalkSession().catch(() => null);
      if (activeWalkRes?.active && activeWalkRes.session) {
        if (activeWalkRes.needsRecovery) {
          state.activeWalk = null;
          state.recoveredWalk = activeWalkRes.session;
        } else {
          state.recoveredWalk = null;
          state.activeWalk = activeWalkRes.session;
          const tr = await nativeBridge.getWalkTrack?.(activeWalkRes.session.sessionId || activeWalkRes.session.id).catch(() => null);
          if (tr?.points?.length) state.activeWalk.points = tr.points;
        }
      } else {
        state.activeWalk = null;
        state.recoveredWalk = null;
      }
      renderWalkHudRoot();
    }

    render();
  });

  window.addEventListener('beforeunload', () => {
    flushLiveStepsNow();
  });
  window.addEventListener('pagehide', () => {
    flushLiveStepsNow();
  });

  // Render initial route
  const initialParsed = parseRoute();
  state.route = initialParsed.route;
  state.activeWalkId = initialParsed.walkId;
  if (state.route === 'day' || state.route === 'week' || state.route === 'month' || state.route === 'walks') {
    state.lastMainTab = state.route;
  }
  render();
}

bootstrap().catch((err) => {
  viewEl.innerHTML = `<div class="card"><h2>Failed to start Pedometer</h2><p class="muted">${escapeHtml(err?.message || String(err))}</p></div>`;
});
