/**
 * Unified Native Capacitor Pedometer Bridge + Browser Dev Simulator.
 *
 * When running inside Capacitor Android (`isCapacitorNative() === true`),
 * calls are forwarded strictly to `window.Capacitor.Plugins.Pedometer` and
 * `@capacitor/app` (`window.Capacitor.Plugins.App`).
 * The Browser Dev Simulator is active ONLY when `!isCapacitorNative()`.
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

function resolveCapacitor(overrideCap = null) {
  if (overrideCap) return overrideCap;
  if (typeof window === 'undefined') return null;
  return window.Capacitor || null;
}

function isNativeRuntime(overrideCap = null) {
  if (overrideCap) {
    try {
      return Boolean(overrideCap.isNativePlatform?.());
    } catch {
      return false;
    }
  }
  return isCapacitorNative();
}

function getPedometerPlugin(overrideCap = null) {
  const cap = resolveCapacitor(overrideCap);
  return cap?.Plugins?.Pedometer || null;
}

function getAppPlugin(overrideCap = null) {
  const cap = resolveCapacitor(overrideCap);
  return cap?.Plugins?.App || null;
}

export function isNativeAndroid(overrideCap = null) {
  return isNativeRuntime(overrideCap);
}

/**
 * Normalizes permission payloads from both native Java (`activityRecognitionGranted`,
 * `exactAlarmsGranted`, `batteryOptimizationIgnored`) and simulator/web aliases
 * (`activityRecognition`, `canScheduleExactAlarms`, `ignoringBatteryOptimizations`).
 */
export function normalizePermissionsStatus(raw = {}) {
  const activityGranted = typeof raw.activityRecognitionGranted === 'boolean'
    ? raw.activityRecognitionGranted
    : raw.activityRecognition === 'granted';
  const notificationsGranted = typeof raw.notificationsGranted === 'boolean'
    ? raw.notificationsGranted
    : raw.notifications === 'granted';
  const exactAlarmsGranted = typeof raw.exactAlarmsGranted === 'boolean'
    ? raw.exactAlarmsGranted
    : Boolean(raw.canScheduleExactAlarms);
  const batteryOptimizationIgnored = typeof raw.batteryOptimizationIgnored === 'boolean'
    ? raw.batteryOptimizationIgnored
    : Boolean(raw.ignoringBatteryOptimizations);

  const activityRecognition = raw.activityRecognition
    || (activityGranted ? 'granted' : 'prompt');
  const notifications = raw.notifications
    || (notificationsGranted ? 'granted' : 'prompt');

  return {
    activityRecognitionGranted: activityGranted,
    notificationsGranted,
    exactAlarmsGranted,
    batteryOptimizationIgnored,
    apiLevel: Number.isFinite(Number(raw.apiLevel)) ? Number(raw.apiLevel) : 35,
    // Web UI convenience aliases
    activityRecognition,
    notifications,
    canScheduleExactAlarms: exactAlarmsGranted,
    ignoringBatteryOptimizations: batteryOptimizationIgnored,
    ...(raw.status ? { status: raw.status } : {}),
  };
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
    suggestStepDetectorOverride: false,
    apiLevel: 35,
  };

  let permissions = {
    activityRecognition: 'granted', // granted | prompt | denied
    notifications: 'granted',
    canScheduleExactAlarms: true,
    ignoringBatteryOptimizations: true,
    apiLevel: 35,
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

  function emitStepUpdate(dateKey = simTodayKey, deltaSteps = 0, deltaDurationMs = 0, hour = new Date().getHours()) {
    const day = ensureDay(dateKey);
    const payload = {
      dateKey,
      hour,
      steps: day.steps,
      todaySteps: day.steps,
      activeDurationMs: day.activeDurationMs,
      todayDurationMs: day.activeDurationMs,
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
      serviceRunning: isTracking,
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
    emitStepUpdate(dateKey, safeSteps, dur, safeHour);
    return normalized;
  }

  function triggerDateRollover(nextDateKey) {
    const prevDateKey = simTodayKey;
    simTodayKey = nextDateKey;
    ensureDay(simTodayKey);
    for (const cb of dateListeners) {
      cb({ previousDateKey: prevDateKey, todayDateKey: simTodayKey, newDateKey: simTodayKey, dateKey: simTodayKey });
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

    async getConfig() {
      return { ...trackingConfig, isTracking };
    },

    async startTracking() {
      if (trackingConfig.trackingMode === TRACKING_MODES.HARDWARE
        && capabilities.hasHardwareStepCounter
        && permissions.activityRecognition !== 'granted') {
        return { ...buildStatus(), started: false, needsPermission: 'activityRecognition' };
      }
      isTracking = true;
      trackingConfig.isTracking = true;
      startWalkTicker();
      emitTrackingState();
      return { ...buildStatus(), started: true };
    },

    async stopTracking() {
      isTracking = false;
      trackingConfig.isTracking = false;
      stopWalkTicker();
      emitTrackingState();
      return { ...buildStatus(), stopped: true };
    },

    async updateNativeConfig(nextSettings = {}) {
      trackingConfig = normalizeTracking({ ...trackingConfig, ...nextSettings }, trackingConfig);
      if (typeof nextSettings.isTracking === 'boolean') {
        isTracking = nextSettings.isTracking;
        if (isTracking) startWalkTicker();
        else stopWalkTicker();
      }
      emitTrackingState();
      return { ok: true, config: { ...trackingConfig, isTracking }, status: buildStatus() };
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
      return normalizePermissionsStatus(permissions);
    },

    async requestActivityRecognition() {
      permissions.activityRecognition = 'granted';
      return normalizePermissionsStatus({ ...permissions, status: permissions.activityRecognition });
    },

    async requestNotifications() {
      permissions.notifications = 'granted';
      return normalizePermissionsStatus({ ...permissions, status: permissions.notifications });
    },

    async openExactAlarmSettings() {
      permissions.canScheduleExactAlarms = true;
      return { ok: true, exactAlarmsGranted: true, canScheduleExactAlarms: true };
    },

    async openBatteryOptimizationSettings() {
      permissions.ignoringBatteryOptimizations = true;
      return { ok: true, batteryOptimizationIgnored: true, ignoringBatteryOptimizations: true };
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

    onAppStateChange(cb) {
      if (typeof document === 'undefined') return () => {};
      const handler = () => cb({ isActive: document.visibilityState === 'visible' });
      document.addEventListener('visibilitychange', handler);
      return () => document.removeEventListener('visibilitychange', handler);
    },

    // --- Browser Dev Simulator Helpers (ONLY available when !isCapacitorNative()) ---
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
      return normalizePermissionsStatus(permissions);
    },

    triggerSimulatorSensorWarning(message) {
      sensorWarning = message || null;
      for (const cb of warningListeners) cb({ message: sensorWarning });
      emitTrackingState();
    },

    triggerSimulatorDateRollover: triggerDateRollover,
  };
}

function createCapacitorBridge(overrideCap = null) {
  function requirePlugin() {
    const plugin = getPedometerPlugin(overrideCap);
    if (!plugin) {
      throw new Error('Capacitor Pedometer plugin is not registered');
    }
    return plugin;
  }

  function addPluginListener(eventName, cb) {
    let handlePromise = null;
    try {
      const plugin = getPedometerPlugin(overrideCap);
      if (!plugin?.addListener) return () => {};
      handlePromise = plugin.addListener(eventName, cb);
    } catch {
      return () => {};
    }
    return () => {
      Promise.resolve(handlePromise).then((h) => h?.remove?.()).catch(() => {});
    };
  }

  function normalizeStepPayload(payload = {}) {
    const steps = Number.isFinite(Number(payload.todaySteps))
      ? Number(payload.todaySteps)
      : Number(payload.steps) || 0;
    const activeDurationMs = Number.isFinite(Number(payload.todayDurationMs))
      ? Number(payload.todayDurationMs)
      : Number(payload.activeDurationMs) || 0;
    return {
      ...payload,
      dateKey: payload.dateKey || todayKey(),
      steps,
      todaySteps: steps,
      activeDurationMs,
      todayDurationMs: activeDurationMs,
    };
  }

  function normalizeDatePayload(payload = {}) {
    const nextDateKey = payload.todayDateKey || payload.newDateKey || payload.dateKey || todayKey();
    return {
      ...payload,
      dateKey: nextDateKey,
      newDateKey: nextDateKey,
      todayDateKey: nextDateKey,
    };
  }

  return {
    isNativeAndroid: () => true,
    getCapabilities: () => requirePlugin().getCapabilities(),
    getStatus: () => requirePlugin().getStatus(),
    getConfig: () => requirePlugin().getConfig(),
    startTracking: () => requirePlugin().startTracking(),
    stopTracking: () => requirePlugin().stopTracking(),
    updateNativeConfig: (trackingSettings) => {
      // Strip isTracking so config sync never inadvertently starts/stops the native FGS
      const { isTracking: _ignored, ...cfg } = trackingSettings || {};
      return requirePlugin().updateConfig(cfg);
    },
    getNativeDayData: (dateKey) => requirePlugin().getDayData({ dateKey }),
    getAllNativeHistory: () => requirePlugin().getAllHistory(),
    replaceNativeDayHourly: (dateKey, hourlySteps, hourlyDurationMs) =>
      requirePlugin().replaceDayHourly({ dateKey, hourlySteps, hourlyDurationMs }),
    importAdditiveNativeHistory: (days) => requirePlugin().importAdditiveHistory({ days }),
    shareNativeScreenshot: (imageBase64, text) => requirePlugin().shareScreenshot({ imageBase64, text }),

    async getPermissionsStatus() {
      const raw = await requirePlugin().getPermissionsStatus();
      return normalizePermissionsStatus(raw);
    },

    async requestActivityRecognition() {
      const raw = await requirePlugin().requestActivityRecognition();
      return normalizePermissionsStatus(raw);
    },

    async requestNotifications() {
      const raw = await requirePlugin().requestNotifications();
      return normalizePermissionsStatus(raw);
    },

    openExactAlarmSettings: () => requirePlugin().openExactAlarmSettings(),
    openBatteryOptimizationSettings: () => requirePlugin().openBatteryOptimizationSettings(),
    openAppSettings: () => requirePlugin().openAppSettings(),

    onStepUpdate: (cb) => addPluginListener('stepUpdate', (p) => cb(normalizeStepPayload(p))),
    onDateChanged: (cb) => addPluginListener('dateChanged', (p) => cb(normalizeDatePayload(p))),
    onTrackingStateChanged: (cb) => addPluginListener('trackingStateChanged', (p) => cb({
      ...p,
      trackingMode: p?.trackingMode || p?.mode,
    })),
    onSensorHealthWarning: (cb) => addPluginListener('sensorHealthWarning', (p) => cb({
      message: p?.message || null,
    })),

    /**
     * Subscribes to Capacitor `@capacitor/app` `appStateChange` + `resume` lifecycle events
     * (with `visibilitychange` fallback) so the UI refreshes permissions, native status,
     * and today's hourly buckets when returning from background or Android System Settings.
     */
    onAppStateChange(cb) {
      const unsubs = [];
      let lastActiveEventTs = 0;

      const emit = (isActive) => {
        if (isActive) {
          const now = Date.now();
          if (now - lastActiveEventTs < 250) return;
          lastActiveEventTs = now;
        }
        cb({ isActive: Boolean(isActive) });
      };

      const appPlugin = getAppPlugin(overrideCap);
      if (appPlugin?.addListener) {
        try {
          const stateHandle = appPlugin.addListener('appStateChange', (state) => {
            emit(Boolean(state?.isActive));
          });
          unsubs.push(() => Promise.resolve(stateHandle).then((h) => h?.remove?.()).catch(() => {}));
        } catch {
          // Ignore if event unsupported
        }
        try {
          const resumeHandle = appPlugin.addListener('resume', () => {
            emit(true);
          });
          unsubs.push(() => Promise.resolve(resumeHandle).then((h) => h?.remove?.()).catch(() => {}));
        } catch {
          // Ignore if event unsupported
        }
      } else if (typeof document !== 'undefined') {
        const visHandler = () => emit(document.visibilityState === 'visible');
        document.addEventListener('visibilitychange', visHandler);
        unsubs.push(() => document.removeEventListener('visibilitychange', visHandler));
      }

      return () => {
        for (const fn of unsubs) fn();
      };
    },
  };
}

export function createNativeBridge(options = {}) {
  const overrideCap = options.capacitor || null;
  return isNativeRuntime(overrideCap)
    ? createCapacitorBridge(overrideCap)
    : createBrowserSimulator();
}

export const nativeBridge = createNativeBridge();
