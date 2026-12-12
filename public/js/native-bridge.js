/**
 * Unified Native Capacitor Pedometer Bridge + Browser Dev Simulator.
 *
 * When running inside Capacitor Android (`window.Capacitor.isNativePlatform()`),
 * calls are forwarded to `window.Capacitor.Plugins.Pedometer` matching the
 * Phase 5 native contract. When running in a desktop/mobile browser, a full
 * in-memory Dev Simulator provides live simulated walking, capability presets,
 * permission mocks, sensor health warnings, and midnight rollover testing.
 */
import {
  emptyHourlyArray,
  normalizeDayEntry,
  todayKey,
} from '../shared/pedometer-calendar.js';
import {
  TRACKING_MODES,
  defaultSettings,
  normalizeTracking,
} from '../shared/pedometer-settings.js';
import { isCapacitorNative } from './config.js';

function getPlugin() {
  if (typeof window === 'undefined') return null;
  return window.Capacitor?.Plugins?.Pedometer || null;
}

export function isNativeAndroid() {
  return isCapacitorNative() && Boolean(getPlugin());
}

function sensorNameForMode(mode, preferStepDetector) {
  if (mode === TRACKING_MODES.HARDWARE) {
    return preferStepDetector ? 'TYPE_STEP_DETECTOR (Sim)' : 'TYPE_STEP_COUNTER (Sim)';
  }
  if (mode === TRACKING_MODES.SOFTWARE_SAVING) {
    return 'TYPE_ACCELEROMETER 5 Hz (Sim)';
  }
  return 'TYPE_ACCELEROMETER 50 Hz (Sim)';
}

function createBrowserSimulator() {
  const stepListeners = new Set();
  const dateListeners = new Set();
  const stateListeners = new Set();
  const warningListeners = new Set();

  let capabilities = {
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
  };

  let permissions = {
    activityRecognition: 'granted', // granted | prompt | denied
    notifications: 'granted',
    canScheduleExactAlarms: true,
    ignoringBatteryOptimizations: true,
  };

  let trackingConfig = { ...defaultSettings().pedometerTracking };
  let isTracking = false;
  let simulatedWalking = true;
  let simTodayKey = todayKey();
  let sensorWarning = null;
  let walkTimer = null;

  // Map<dateKey, { hourlySteps[24], hourlyDurationMs[24], steps, activeDurationMs, pedometerSource }>
  const days = new Map();

  function ensureDay(dateKey) {
    if (!days.has(dateKey)) {
      days.set(dateKey, normalizeDayEntry({
        hourlySteps: emptyHourlyArray(),
        hourlyDurationMs: emptyHourlyArray(),
        pedometerSource: trackingConfig.trackingMode,
      }));
    }
    return days.get(dateKey);
  }

  function emitStepUpdate(dateKey = simTodayKey, deltaSteps = 0, deltaDurationMs = 0) {
    const day = ensureDay(dateKey);
    const payload = {
      dateKey,
      steps: day.steps,
      activeDurationMs: day.activeDurationMs,
      hourlySteps: [...day.hourlySteps],
      hourlyDurationMs: [...day.hourlyDurationMs],
      deltaSteps,
      deltaDurationMs,
      trackingMode: trackingConfig.trackingMode,
      pedometerSource: trackingConfig.trackingMode,
    };
    for (const cb of stepListeners) cb(payload);
  }

  function emitTrackingState() {
    const status = buildStatus();
    for (const cb of stateListeners) cb(status);
  }

  function buildStatus() {
    const today = ensureDay(simTodayKey);
    return {
      isTracking,
      trackingMode: trackingConfig.trackingMode,
      activeSensorName: sensorNameForMode(trackingConfig.trackingMode, trackingConfig.preferStepDetector),
      todayDateKey: simTodayKey,
      todaySteps: today.steps,
      todayDurationMs: today.activeDurationMs,
      sensorWarning,
    };
  }

  function stopWalkTicker() {
    if (walkTimer) {
      clearInterval(walkTimer);
      walkTimer = null;
    }
  }

  function startWalkTicker() {
    stopWalkTicker();
    if (!isTracking || !simulatedWalking) return;
    walkTimer = setInterval(() => {
      if (!isTracking || !simulatedWalking) return;
      const nowKey = todayKey();
      if (nowKey !== simTodayKey) {
        triggerDateRollover(nowKey);
      }
      const deltaSteps = 10 + Math.floor(Math.random() * 16); // +10..25 steps
      const msPerStep = 540 + Math.floor(Math.random() * 130); // ~540..670 ms/step
      const deltaDurationMs = Math.min(1500 * deltaSteps, deltaSteps * msPerStep);
      addSteps(deltaSteps, deltaDurationMs, simTodayKey, new Date().getHours());
    }, 1500);
  }

  function addSteps(deltaSteps, deltaDurationMs = null, dateKey = simTodayKey, hour = new Date().getHours()) {
    const safeSteps = Math.max(0, Math.floor(Number(deltaSteps) || 0));
    if (safeSteps <= 0) return buildStatus();
    const safeHour = Math.max(0, Math.min(23, Math.floor(Number(hour) || 0)));
    const dur = deltaDurationMs != null
      ? Math.max(0, Math.floor(Number(deltaDurationMs) || 0))
      : safeSteps * 600;

    const current = ensureDay(dateKey);
    const nextSteps = [...current.hourlySteps];
    const nextDur = [...current.hourlyDurationMs];
    nextSteps[safeHour] += safeSteps;
    nextDur[safeHour] += dur;

    const normalized = normalizeDayEntry({
      hourlySteps: nextSteps,
      hourlyDurationMs: nextDur,
      pedometerSource: trackingConfig.trackingMode,
    });
    days.set(dateKey, normalized);
    emitStepUpdate(dateKey, safeSteps, dur);
    return normalized;
  }

  function triggerDateRollover(nextDateKey) {
    const prevDateKey = simTodayKey;
    simTodayKey = nextDateKey;
    ensureDay(simTodayKey);
    for (const cb of dateListeners) {
      cb({ previousDateKey: prevDateKey, todayDateKey: simTodayKey });
    }
    emitTrackingState();
  }

  return {
    isNativeAndroid: () => false,

    async getCapabilities() {
      return {
        ...capabilities,
        availableModes: [...capabilities.availableModes],
      };
    },

    async getStatus() {
      return buildStatus();
    },

    async startTracking() {
      isTracking = true;
      trackingConfig.isTracking = true;
      startWalkTicker();
      emitTrackingState();
      return buildStatus();
    },

    async stopTracking() {
      isTracking = false;
      trackingConfig.isTracking = false;
      stopWalkTicker();
      emitTrackingState();
      return buildStatus();
    },

    async updateNativeConfig(nextSettings = {}) {
      trackingConfig = normalizeTracking({ ...trackingConfig, ...nextSettings }, trackingConfig);
      if (typeof nextSettings.isTracking === 'boolean') {
        isTracking = nextSettings.isTracking;
        if (isTracking) startWalkTicker();
        else stopWalkTicker();
      }
      emitTrackingState();
      return { ok: true, status: buildStatus() };
    },

    async getNativeDayData(dateKey) {
      const d = ensureDay(dateKey);
      return {
        dateKey,
        steps: d.steps,
        activeDurationMs: d.activeDurationMs,
        hourlySteps: [...d.hourlySteps],
        hourlyDurationMs: [...d.hourlyDurationMs],
        pedometerSource: d.pedometerSource || trackingConfig.trackingMode,
      };
    },

    async getAllNativeHistory() {
      const result = [];
      for (const [dateKey, d] of days.entries()) {
        if (d.steps > 0 || dateKey === simTodayKey) {
          result.push({
            dateKey,
            steps: d.steps,
            activeDurationMs: d.activeDurationMs,
            hourlySteps: [...d.hourlySteps],
            hourlyDurationMs: [...d.hourlyDurationMs],
            pedometerSource: d.pedometerSource || trackingConfig.trackingMode,
          });
        }
      }
      result.sort((a, b) => (a.dateKey < b.dateKey ? -1 : a.dateKey > b.dateKey ? 1 : 0));
      return { days: result };
    },

    async replaceNativeDayHourly(dateKey, hourlySteps, hourlyDurationMs) {
      const norm = normalizeDayEntry({
        hourlySteps,
        hourlyDurationMs,
        pedometerSource: 'manual',
      });
      if (norm.steps === 0 && dateKey !== simTodayKey) {
        days.delete(dateKey);
      } else {
        days.set(dateKey, norm);
      }
      if (dateKey === simTodayKey) {
        emitStepUpdate(dateKey, 0, 0);
      }
      return { ok: true, dateKey, ...norm };
    },

    async importAdditiveNativeHistory(dayList = []) {
      let added = 0;
      for (const item of dayList) {
        if (!item?.dateKey) continue;
        if (days.has(item.dateKey) && days.get(item.dateKey).steps > 0) continue;
        days.set(item.dateKey, normalizeDayEntry(item));
        added += 1;
      }
      return { ok: true, added };
    },

    async shareNativeScreenshot() {
      return { ok: false, fallback: 'browser' };
    },

    async getPermissionsStatus() {
      return { ...permissions };
    },

    async requestActivityRecognition() {
      permissions.activityRecognition = 'granted';
      return { status: permissions.activityRecognition };
    },

    async requestNotifications() {
      permissions.notifications = 'granted';
      return { status: permissions.notifications };
    },

    async openExactAlarmSettings() {
      permissions.canScheduleExactAlarms = true;
      return { ok: true, canScheduleExactAlarms: true };
    },

    async openBatteryOptimizationSettings() {
      permissions.ignoringBatteryOptimizations = true;
      return { ok: true, ignoringBatteryOptimizations: true };
    },

    async openAppSettings() {
      return { ok: true };
    },

    onStepUpdate(cb) {
      stepListeners.add(cb);
      return () => stepListeners.delete(cb);
    },

    onDateChanged(cb) {
      dateListeners.add(cb);
      return () => dateListeners.delete(cb);
    },

    onTrackingStateChanged(cb) {
      stateListeners.add(cb);
      return () => stateListeners.delete(cb);
    },

    onSensorHealthWarning(cb) {
      warningListeners.add(cb);
      return () => warningListeners.delete(cb);
    },

    // --- Browser Dev Simulator Helpers ---
    hydrateSimulatorEntries(entriesMap = {}) {
      for (const [dateKey, entry] of Object.entries(entriesMap || {})) {
        if (entry && typeof entry === 'object') {
          days.set(dateKey, normalizeDayEntry(entry));
        }
      }
    },

    simulatorAddSteps: addSteps,

    setSimulatorWalking(enabled) {
      simulatedWalking = Boolean(enabled);
      if (isTracking && simulatedWalking) startWalkTicker();
      else stopWalkTicker();
      return simulatedWalking;
    },

    isSimulatorWalking() {
      return simulatedWalking;
    },

    setSimulatorCapabilities(partial = {}) {
      capabilities = { ...capabilities, ...partial };
      if (!capabilities.hasHardwareStepCounter) {
        capabilities.availableModes = [
          TRACKING_MODES.SOFTWARE_NORMAL,
          TRACKING_MODES.SOFTWARE_SAVING,
        ];
        capabilities.recommendedMode = TRACKING_MODES.SOFTWARE_NORMAL;
        if (trackingConfig.trackingMode === TRACKING_MODES.HARDWARE) {
          trackingConfig.trackingMode = TRACKING_MODES.SOFTWARE_NORMAL;
        }
      } else {
        capabilities.availableModes = [
          TRACKING_MODES.HARDWARE,
          TRACKING_MODES.SOFTWARE_NORMAL,
          TRACKING_MODES.SOFTWARE_SAVING,
        ];
        capabilities.recommendedMode = TRACKING_MODES.HARDWARE;
      }
      emitTrackingState();
      return capabilities;
    },

    setSimulatorPermission(name, value) {
      if (name in permissions) {
        permissions[name] = value;
      }
      return { ...permissions };
    },

    triggerSimulatorSensorWarning(message) {
      sensorWarning = message || null;
      for (const cb of warningListeners) cb({ message: sensorWarning });
      emitTrackingState();
    },

    triggerSimulatorDateRollover: triggerDateRollover,
  };
}

function createCapacitorBridge() {
  const plugin = getPlugin();

  function addListener(eventName, cb) {
    let handlePromise = null;
    try {
      handlePromise = plugin.addListener(eventName, cb);
    } catch {
      return () => {};
    }
    return () => {
      Promise.resolve(handlePromise).then((h) => h?.remove?.()).catch(() => {});
    };
  }

  return {
    isNativeAndroid: () => true,
    getCapabilities: () => plugin.getCapabilities(),
    getStatus: () => plugin.getStatus(),
    startTracking: () => plugin.startTracking(),
    stopTracking: () => plugin.stopTracking(),
    updateNativeConfig: (trackingSettings) => plugin.updateConfig(trackingSettings),
    getNativeDayData: (dateKey) => plugin.getDayData({ dateKey }),
    getAllNativeHistory: () => plugin.getAllHistory(),
    replaceNativeDayHourly: (dateKey, hourlySteps, hourlyDurationMs) =>
      plugin.replaceDayHourly({ dateKey, hourlySteps, hourlyDurationMs }),
    importAdditiveNativeHistory: (days) => plugin.importAdditiveHistory({ days }),
    shareNativeScreenshot: (imageBase64, text) => plugin.shareScreenshot({ imageBase64, text }),
    getPermissionsStatus: () => plugin.getPermissionsStatus(),
    requestActivityRecognition: () => plugin.requestActivityRecognition(),
    requestNotifications: () => plugin.requestNotifications(),
    openExactAlarmSettings: () => plugin.openExactAlarmSettings(),
    openBatteryOptimizationSettings: () => plugin.openBatteryOptimizationSettings(),
    openAppSettings: () => plugin.openAppSettings(),
    onStepUpdate: (cb) => addListener('stepUpdate', cb),
    onDateChanged: (cb) => addListener('dateChanged', cb),
    onTrackingStateChanged: (cb) => addListener('trackingStateChanged', cb),
    onSensorHealthWarning: (cb) => addListener('sensorHealthWarning', cb),
  };
}

export function createNativeBridge() {
  return isNativeAndroid() ? createCapacitorBridge() : createBrowserSimulator();
}

export const nativeBridge = createNativeBridge();
