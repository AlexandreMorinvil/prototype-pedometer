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
import {
  MAX_MINUTE_DURATION_MS,
  MAX_MINUTE_STEPS,
  sanitizeMinuteBuckets,
} from '../shared/pedometer-precision.js';
import {
  computeBoundingBox,
  computeElevationGainMeters,
  computeTrackDistanceMeters,
  computeWalkSplits,
  encodeCompactTrack,
  encodePolyline,
  haversineMeters,
  simplifyDouglasPeucker,
} from '../shared/pedometer-geo.js';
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
 * `exactAlarmsGranted`, `batteryOptimizationIgnored`, `locationFineGranted`,
 * `gpsProviderEnabled`) and simulator/web aliases (`activityRecognition`,
 * `locationFine`, `canScheduleExactAlarms`, `ignoringBatteryOptimizations`).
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
  const locationFineGranted = typeof raw.locationFineGranted === 'boolean'
    ? raw.locationFineGranted
    : raw.locationFine === 'granted';
  const locationCoarseGranted = typeof raw.locationCoarseGranted === 'boolean'
    ? raw.locationCoarseGranted
    : (raw.locationCoarse === 'granted' || locationFineGranted);
  const gpsProviderEnabled = typeof raw.gpsProviderEnabled === 'boolean'
    ? raw.gpsProviderEnabled
    : true;

  const activityRecognition = raw.activityRecognition
    || (activityGranted ? 'granted' : 'prompt');
  const notifications = raw.notifications
    || (notificationsGranted ? 'granted' : 'prompt');
  const locationFine = raw.locationFine
    || (locationFineGranted ? 'granted' : 'prompt');
  const locationCoarse = raw.locationCoarse
    || (locationCoarseGranted ? 'granted' : 'prompt');

  return {
    activityRecognitionGranted: activityGranted,
    notificationsGranted,
    exactAlarmsGranted,
    batteryOptimizationIgnored,
    locationFineGranted,
    locationCoarseGranted,
    gpsProviderEnabled,
    apiLevel: Number.isFinite(Number(raw.apiLevel)) ? Number(raw.apiLevel) : 35,
    // Web UI convenience aliases
    activityRecognition,
    notifications,
    locationFine,
    locationCoarse,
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

function defaultWalkTitleForDate(tsMs = Date.now()) {
  const hr = new Date(tsMs).getHours();
  if (hr < 12) return 'Morning Walk';
  if (hr < 17) return 'Afternoon Walk';
  if (hr < 21) return 'Evening Walk';
  return 'Night Walk';
}

function genWalkId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `walk-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// Synthetic ~1.5 km scenic park loop waypoints (Golden Gate Park / Conservatory loop style)
const SIM_PARK_LOOP = [
  { lat: 37.77260, lon: -122.46020, alt: 72.0 },
  { lat: 37.77275, lon: -122.45810, alt: 74.5 },
  { lat: 37.77250, lon: -122.45610, alt: 78.0 },
  { lat: 37.77170, lon: -122.45470, alt: 81.0 },
  { lat: 37.77045, lon: -122.45455, alt: 79.5 },
  { lat: 37.76960, lon: -122.45570, alt: 76.0 },
  { lat: 37.76945, lon: -122.45780, alt: 73.0 },
  { lat: 37.76985, lon: -122.45990, alt: 71.0 },
  { lat: 37.77100, lon: -122.46110, alt: 70.5 },
  { lat: 37.77210, lon: -122.46100, alt: 71.5 },
];

function buildLoopCumulativeDistances(waypoints) {
  const segs = [];
  let total = 0;
  for (let i = 0; i < waypoints.length; i += 1) {
    const a = waypoints[i];
    const b = waypoints[(i + 1) % waypoints.length];
    const dist = haversineMeters(a.lat, a.lon, b.lat, b.lon);
    segs.push({ a, b, startDist: total, len: dist });
    total += dist;
  }
  return { segs, total };
}

const SIM_LOOP_GEO = buildLoopCumulativeDistances(SIM_PARK_LOOP);

function sampleParkLoopAtDistance(distanceMeters) {
  const wrapped = ((distanceMeters % SIM_LOOP_GEO.total) + SIM_LOOP_GEO.total) % SIM_LOOP_GEO.total;
  for (const seg of SIM_LOOP_GEO.segs) {
    if (wrapped <= seg.startDist + seg.len || seg === SIM_LOOP_GEO.segs[SIM_LOOP_GEO.segs.length - 1]) {
      const frac = seg.len > 0 ? Math.max(0, Math.min(1, (wrapped - seg.startDist) / seg.len)) : 0;
      return {
        lat: seg.a.lat + (seg.b.lat - seg.a.lat) * frac,
        lon: seg.a.lon + (seg.b.lon - seg.a.lon) * frac,
        altM: seg.a.alt + (seg.b.alt - seg.a.alt) * frac,
      };
    }
  }
  const first = SIM_PARK_LOOP[0];
  return { lat: first.lat, lon: first.lon, altM: first.alt };
}

function gaussianRandom() {
  const u1 = Math.max(1e-7, Math.random());
  const u2 = Math.random();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Generates realistic synthetic sparse 1-minute buckets for an hourly day entry
 * so Day View 15m/1m charts & Walking Bouts work richly in Browser Simulator.
 */
export function synthesizeMinuteBucketsFromHourly(entry) {
  const norm = normalizeDayEntry(entry || {});
  const out = [];
  for (let h = 0; h < 24; h += 1) {
    const hourSteps = norm.hourlySteps[h];
    const hourDur = norm.hourlyDurationMs[h];
    if (hourSteps <= 0) continue;

    // Shape each active hour into 1–2 realistic walking bouts (~95–115 spm)
    const boutMinutes = Math.max(1, Math.min(45, Math.ceil(hourSteps / 108)));
    const startOffset = (h * 7) % Math.max(1, 60 - boutMinutes);
    let remainingSteps = hourSteps;
    let remainingDur = hourDur;

    for (let i = 0; i < boutMinutes && remainingSteps > 0; i += 1) {
      const slotsLeft = boutMinutes - i;
      const base = Math.floor(remainingSteps / slotsLeft);
      const jitter = slotsLeft > 1 ? Math.round(Math.sin((i + h) * 1.3) * Math.min(12, base * 0.15)) : 0;
      const s = Math.max(1, Math.min(MAX_MINUTE_STEPS, slotsLeft === 1 ? remainingSteps : Math.max(1, base + jitter)));
      const d = slotsLeft === 1
        ? Math.min(MAX_MINUTE_DURATION_MS, Math.max(0, remainingDur))
        : Math.min(MAX_MINUTE_DURATION_MS, Math.max(0, Math.round((s / Math.max(1, remainingSteps)) * remainingDur)));
      remainingSteps -= s;
      remainingDur = Math.max(0, remainingDur - d);
      out.push([h * 60 + startOffset + i, s, d]);
    }
  }
  return sanitizeMinuteBuckets(out);
}

function createBrowserSimulator() {
  const stepListeners = new Set();
  const dateListeners = new Set();
  const stateListeners = new Set();
  const warningListeners = new Set();
  const walkUpdateListeners = new Set();
  const walkFinishedListeners = new Set();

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
    locationFine: 'granted',
    locationCoarse: 'granted',
    gpsProviderEnabled: true,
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
  // Map<dateKey, Map<minuteOfDay, [steps, durMs]>>
  const minuteBucketsByDate = new Map();

  // Simulated GPS Walk Sessions store
  const walkSessions = new Map(); // id -> session summary
  const walkTracks = new Map(); // id -> { sessionId, startedAt, points }
  let activeWalk = null; // live recording or paused walk state
  let activeWalkTimer = null;
  let recoveredWalk = null; // optional simulated interrupted session for crash recovery testing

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

  function ensureMinuteMap(dateKey) {
    if (!minuteBucketsByDate.has(dateKey)) {
      minuteBucketsByDate.set(dateKey, new Map());
    }
    return minuteBucketsByDate.get(dateKey);
  }

  function addMinuteDelta(dateKey, minuteOfDay, deltaSteps, deltaDurationMs) {
    if (deltaSteps <= 0) return;
    const min = Math.max(0, Math.min(1439, Math.floor(minuteOfDay)));
    const map = ensureMinuteMap(dateKey);
    const prev = map.get(min) || [0, 0];
    map.set(min, [
      Math.min(MAX_MINUTE_STEPS, prev[0] + deltaSteps),
      Math.min(MAX_MINUTE_DURATION_MS, prev[1] + Math.max(0, Math.floor(deltaDurationMs))),
    ]);
  }

  function getMinuteBucketsArray(dateKey) {
    const map = minuteBucketsByDate.get(dateKey);
    if (!map || map.size === 0) return [];
    const arr = [];
    for (const [m, [s, d]] of map.entries()) {
      if (s > 0) arr.push([m, s, d]);
    }
    return sanitizeMinuteBuckets(arr);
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

  function emitWalkUpdate(livePayload) {
    for (const cb of walkUpdateListeners) cb(livePayload);
  }

  function emitWalkFinished(payload) {
    for (const cb of walkFinishedListeners) cb(payload);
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
      // Avoid double-counting while an explicit simulated GPS walk is actively stepping
      if (activeWalk && activeWalk.status === 'recording') return;
      const nowKey = todayKey();
      if (nowKey !== simTodayKey) {
        triggerDateRollover(nowKey);
      }
      const deltaSteps = 10 + Math.floor(Math.random() * 16); // +10..25 steps
      const msPerStep = 540 + Math.floor(Math.random() * 130); // ~540..670 ms/step
      const deltaDurationMs = Math.min(1500 * deltaSteps, deltaSteps * msPerStep);
      const now = new Date();
      addSteps(deltaSteps, deltaDurationMs, simTodayKey, now.getHours(), now.getMinutes());
    }, 1500);
  }

  function addSteps(
    deltaSteps,
    deltaDurationMs = null,
    dateKey = simTodayKey,
    hour = new Date().getHours(),
    minuteInHour = new Date().getMinutes(),
  ) {
    const safeSteps = Math.max(0, Math.floor(Number(deltaSteps) || 0));
    if (safeSteps <= 0) return buildStatus();
    const safeHour = Math.max(0, Math.min(23, Math.floor(Number(hour) || 0)));
    const safeMinInHr = Math.max(0, Math.min(59, Math.floor(Number(minuteInHour) || 0)));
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
    addMinuteDelta(dateKey, safeHour * 60 + safeMinInHr, safeSteps, dur);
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

  // --- Simulated Explicit GPS Walk Engine (1 Hz realistic park loop) ---

  function buildActiveWalkLiveState(w) {
    if (!w) return null;
    const now = Date.now();
    const liveActiveMs = w.status === 'recording'
      ? w.activeDurationMs + Math.max(0, now - w.lastTickMs)
      : w.activeDurationMs;
    const livePausedMs = w.status === 'paused' && w.pausedSinceMs
      ? w.pausedDurationMs + Math.max(0, now - w.pausedSinceMs)
      : w.pausedDurationMs;
    const avgSpeedMps = liveActiveMs > 0 ? Math.round((w.gpsDistanceM / (liveActiveMs / 1000)) * 100) / 100 : 0;
    const latestPoint = w.points.length ? w.points[w.points.length - 1] : null;
    const recentCadenceSpm = w.lastStepRateSpm || (liveActiveMs > 0 ? Math.round((w.steps / (liveActiveMs / 60_000)) * 10) / 10 : 0);

    return {
      id: w.id,
      sessionId: w.id,
      dateKey: w.dateKey,
      startedAt: new Date(w.startedAtMs).toISOString(),
      startedAtMs: w.startedAtMs,
      status: w.status,
      title: w.title,
      notes: w.notes,
      steps: w.steps,
      activeDurationMs: Math.round(liveActiveMs),
      pausedDurationMs: Math.round(livePausedMs),
      gpsDistanceM: Math.round(w.gpsDistanceM * 10) / 10,
      stepDistanceM: Math.round(w.steps * 0.72 * 10) / 10,
      avgSpeedMps,
      elevationGainM: computeElevationGainMeters(w.points),
      latestPoint: latestPoint ? { ...latestPoint } : null,
      points: w.points.map((p) => ({ ...p })),
      pointCount: w.points.length,
      gpsSignalState: w.gpsSignalState,
      lastAccuracyM: w.lastAccuracyM,
      currentCadenceSpm: recentCadenceSpm,
    };
  }

  function stopActiveWalkTimer() {
    if (activeWalkTimer) {
      clearInterval(activeWalkTimer);
      activeWalkTimer = null;
    }
  }

  function stepSimulatedWalkTick() {
    if (!activeWalk || activeWalk.status !== 'recording') return;
    const w = activeWalk;
    const now = Date.now();
    const dtMs = Math.max(250, now - w.lastTickMs);
    w.lastTickMs = now;
    w.activeDurationMs += dtMs;
    w.tickCount += 1;

    // Brief 2-tick simulated GPS acquisition warmup
    if (w.tickCount === 1) {
      w.gpsSignalState = 'acquiring';
      w.lastAccuracyM = 18.5;
    } else {
      // Simulate brief crosswalk stop every ~45 seconds for 4 seconds
      const cyclePos = w.tickCount % 48;
      const atCrosswalk = cyclePos >= 44;

      if (atCrosswalk) {
        w.gpsSignalState = 'good';
        w.lastAccuracyM = 6.2;
        w.lastStepRateSpm = 0;
        // Stationary at crosswalk: step-movement gating suppresses GPS drift points
        emitWalkUpdate(buildActiveWalkLiveState(w));
        return;
      }

      // Realistic walking pace: ~1.42–1.65 m/s (~110 spm cadence, ~74 cm stride)
      const phase = Math.sin(w.tickCount * 0.14);
      const speedMps = 1.48 + phase * 0.18;
      const distStep = speedMps * (dtMs / 1000);
      const stepsFloat = (108 + phase * 10) * (dtMs / 60_000) + w.stepRemainder;
      const dSteps = Math.max(1, Math.floor(stepsFloat));
      w.stepRemainder = Math.max(0, stepsFloat - dSteps);

      w.loopDistanceM += distStep;
      w.steps += dSteps;
      w.lastStepRateSpm = Math.round((dSteps / (dtMs / 60_000)) * 10) / 10;

      // Sync steps into passive daily accumulator (single source of truth, never double-counted)
      const nowDate = new Date(now);
      addSteps(dSteps, dtMs, w.dateKey, nowDate.getHours(), nowDate.getMinutes());

      const base = sampleParkLoopAtDistance(w.loopDistanceM);
      // Tiny realistic ~1.5 m Gaussian GPS jitter
      const jitterLat = (gaussianRandom() * 1.3) / 111_320;
      const jitterLon = (gaussianRandom() * 1.3) / (111_320 * Math.cos((base.lat * Math.PI) / 180));
      const accM = Math.max(4.0, Math.min(11.0, Math.round((5.8 + Math.abs(gaussianRandom()) * 2.2) * 10) / 10));

      const pt = {
        tsMs: now,
        lat: Number((base.lat + jitterLat).toFixed(6)),
        lon: Number((base.lon + jitterLon).toFixed(6)),
        altM: Number((base.altM + gaussianRandom() * 0.35).toFixed(1)),
        accuracyM: accM,
        speedMps: Math.round(speedMps * 100) / 100,
        cumSteps: w.steps,
      };
      if (w.pendingSegmentBreak) {
        pt.segmentBreak = true;
        w.pendingSegmentBreak = false;
      }

      const prevPt = w.points.length ? w.points[w.points.length - 1] : null;
      if (prevPt && !pt.segmentBreak) {
        w.gpsDistanceM += haversineMeters(prevPt.lat, prevPt.lon, pt.lat, pt.lon);
      }
      w.points.push(pt);
      w.gpsSignalState = accM <= 12 ? 'good' : 'weak';
      w.lastAccuracyM = accM;
    }

    emitWalkUpdate(buildActiveWalkLiveState(w));
  }

  function startActiveWalkTimer() {
    stopActiveWalkTimer();
    activeWalkTimer = setInterval(stepSimulatedWalkTick, 1000);
  }

  function finalizeSimulatedWalk(w, { discard = false, title = null, notes = null } = {}) {
    stopActiveWalkTimer();
    const endedAtMs = Date.now();
    if (w.status === 'recording') {
      w.activeDurationMs += Math.max(0, endedAtMs - w.lastTickMs);
    } else if (w.status === 'paused' && w.pausedSinceMs) {
      w.pausedDurationMs += Math.max(0, endedAtMs - w.pausedSinceMs);
    }

    if (discard) {
      activeWalk = null;
      recoveredWalk = null;
      const payload = { ok: true, discarded: true, session: null, compactTrack: [] };
      emitWalkFinished({ discarded: true, session: null, compactTrack: [] });
      return payload;
    }

    const points = w.points.map((p) => ({ ...p }));
    const gpsDistanceM = Math.round(computeTrackDistanceMeters(points) * 10) / 10;
    const stepDistanceM = Math.round(w.steps * 0.72 * 10) / 10;
    const activeDurationMs = Math.max(1000, Math.round(w.activeDurationMs));
    const avgSpeedMps = Math.round((gpsDistanceM / (activeDurationMs / 1000)) * 100) / 100;
    const elevationGainM = computeElevationGainMeters(points);
    const simplified = simplifyDouglasPeucker(points, 2.5);
    const polyline = encodePolyline(simplified, 5);
    const bbox = computeBoundingBox(points);
    const splits = computeWalkSplits(points, 1000, { includePartial: true });
    const finalTitle = (typeof title === 'string' && title.trim()) ? title.trim() : w.title;
    const finalNotes = typeof notes === 'string' ? notes.trim() : (w.notes || '');
    const startedAtIso = new Date(w.startedAtMs).toISOString();
    const endedAtIso = new Date(endedAtMs).toISOString();

    const sessionObj = {
      id: w.id,
      sessionId: w.id,
      dateKey: w.dateKey,
      startedAt: startedAtIso,
      startedAtMs: w.startedAtMs,
      endedAt: endedAtIso,
      endedAtMs,
      status: 'completed',
      updatedAt: endedAtIso,
      deletedAt: null,
      meta: {
        title: finalTitle,
        notes: finalNotes,
        steps: w.steps,
        activeDurationMs,
        pausedDurationMs: Math.round(w.pausedDurationMs),
        gpsDistanceM,
        stepDistanceM,
        avgSpeedMps,
        elevationGainM,
        bbox,
        polyline,
        splits,
        pointCount: points.length,
        source: 'browser_simulator',
      },
    };

    const compactTrack = encodeCompactTrack(w.startedAtMs, points);
    walkSessions.set(w.id, sessionObj);
    walkTracks.set(w.id, {
      sessionId: w.id,
      startedAt: startedAtIso,
      startedAtMs: w.startedAtMs,
      pointCount: points.length,
      points,
      compactTrack,
    });

    activeWalk = null;
    recoveredWalk = null;

    emitWalkFinished({ discarded: false, session: sessionObj, compactTrack });
    return {
      ok: true,
      discarded: false,
      session: sessionObj,
      points,
      compactTrack,
    };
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

    async getDayMinuteBuckets(dateKey) {
      return {
        dateKey,
        buckets: getMinuteBucketsArray(dateKey),
      };
    },

    async replaceDayMinuteBuckets(dateKey, buckets = []) {
      const clean = sanitizeMinuteBuckets(buckets);
      const map = new Map();
      for (const [m, s, d] of clean) {
        map.set(m, [s, d]);
      }
      minuteBucketsByDate.set(dateKey, map);
      return { ok: true, dateKey, count: clean.length };
    },

    // --- Simulated Explicit GPS Walk Sessions ---

    async startWalkSession({ title = '' } = {}) {
      if (permissions.locationFine !== 'granted') {
        return {
          ok: false,
          started: false,
          needsPermission: 'location',
          gpsProviderEnabled: permissions.gpsProviderEnabled,
        };
      }
      if (activeWalk) {
        const live = buildActiveWalkLiveState(activeWalk);
        return {
          ok: true,
          started: true,
          alreadyRunning: true,
          sessionId: live.sessionId,
          startedAtMs: live.startedAtMs,
          dateKey: live.dateKey,
          status: live.status,
          session: live,
        };
      }

      const nowMs = Date.now();
      const id = genWalkId();
      const dk = simTodayKey;
      const startPt = sampleParkLoopAtDistance(0);
      const initialPoint = {
        tsMs: nowMs,
        lat: Number(startPt.lat.toFixed(6)),
        lon: Number(startPt.lon.toFixed(6)),
        altM: Number(startPt.altM.toFixed(1)),
        accuracyM: 6.5,
        speedMps: 0,
        cumSteps: 0,
      };

      activeWalk = {
        id,
        dateKey: dk,
        startedAtMs: nowMs,
        lastTickMs: nowMs,
        pausedSinceMs: null,
        status: 'recording',
        title: (typeof title === 'string' && title.trim()) ? title.trim() : defaultWalkTitleForDate(nowMs),
        notes: '',
        steps: 0,
        stepRemainder: 0,
        activeDurationMs: 0,
        pausedDurationMs: 0,
        gpsDistanceM: 0,
        loopDistanceM: 0,
        tickCount: 0,
        pendingSegmentBreak: false,
        gpsSignalState: 'acquiring',
        lastAccuracyM: 12.0,
        lastStepRateSpm: 0,
        points: [initialPoint],
      };

      startActiveWalkTimer();
      const live = buildActiveWalkLiveState(activeWalk);
      emitWalkUpdate(live);

      return {
        ok: true,
        started: true,
        sessionId: id,
        startedAtMs: nowMs,
        dateKey: dk,
        status: 'recording',
        gpsProviderEnabled: permissions.gpsProviderEnabled,
        session: live,
      };
    },

    async pauseWalkSession() {
      if (!activeWalk) return { ok: false, error: 'No active walk session' };
      const now = Date.now();
      if (activeWalk.status === 'recording') {
        activeWalk.activeDurationMs += Math.max(0, now - activeWalk.lastTickMs);
        activeWalk.status = 'paused';
        activeWalk.pausedSinceMs = now;
        activeWalk.lastStepRateSpm = 0;
        stopActiveWalkTimer();
        emitWalkUpdate(buildActiveWalkLiveState(activeWalk));
      }
      return { ok: true, status: 'paused' };
    },

    async resumeWalkSession({ sessionId = null } = {}) {
      if (permissions.locationFine !== 'granted') {
        return { ok: false, started: false, needsPermission: 'location' };
      }
      if (!activeWalk && recoveredWalk && (!sessionId || recoveredWalk.id === sessionId)) {
        activeWalk = recoveredWalk;
        recoveredWalk = null;
      }
      if (!activeWalk) {
        return { ok: false, started: false, error: 'No paused or interrupted walk session' };
      }
      const now = Date.now();
      if (activeWalk.pausedSinceMs) {
        activeWalk.pausedDurationMs += Math.max(0, now - activeWalk.pausedSinceMs);
        activeWalk.pausedSinceMs = null;
      }
      activeWalk.status = 'recording';
      activeWalk.lastTickMs = now;
      activeWalk.pendingSegmentBreak = true;
      // Advance loop slightly so resume visually demonstrates a pause gap connector
      activeWalk.loopDistanceM += 28;
      startActiveWalkTimer();
      emitWalkUpdate(buildActiveWalkLiveState(activeWalk));
      return { ok: true, started: true, status: 'recording' };
    },

    async stopWalkSession({ discard = false, title = null, notes = null, sessionId = null } = {}) {
      if (activeWalk) {
        return finalizeSimulatedWalk(activeWalk, { discard, title, notes });
      }
      if (recoveredWalk && (!sessionId || recoveredWalk.id === sessionId)) {
        return finalizeSimulatedWalk(recoveredWalk, { discard, title, notes });
      }
      return { ok: false, error: 'No active or interrupted walk session found' };
    },

    async getActiveWalkSession() {
      if (activeWalk) {
        return {
          active: true,
          needsRecovery: false,
          session: buildActiveWalkLiveState(activeWalk),
        };
      }
      if (recoveredWalk) {
        return {
          active: true,
          needsRecovery: true,
          session: buildActiveWalkLiveState(recoveredWalk),
        };
      }
      return { active: false, needsRecovery: false, session: null };
    },

    async getWalkSessions({ fromDateKey = null, toDateKey = null } = {}) {
      const list = [...walkSessions.values()]
        .filter((w) => !w.deletedAt)
        .filter((w) => (!fromDateKey || w.dateKey >= fromDateKey) && (!toDateKey || w.dateKey <= toDateKey))
        .sort((a, b) => (b.startedAtMs || 0) - (a.startedAtMs || 0));
      return { sessions: list };
    },

    async getWalkTrack(sessionId) {
      if (activeWalk && activeWalk.id === sessionId) {
        return {
          sessionId,
          startedAt: new Date(activeWalk.startedAtMs).toISOString(),
          startedAtMs: activeWalk.startedAtMs,
          pointCount: activeWalk.points.length,
          points: activeWalk.points.map((p) => ({ ...p })),
          compactTrack: encodeCompactTrack(activeWalk.startedAtMs, activeWalk.points),
        };
      }
      const track = walkTracks.get(sessionId);
      if (!track) {
        return { sessionId, startedAt: null, startedAtMs: 0, pointCount: 0, points: [], compactTrack: [] };
      }
      return {
        ...track,
        points: track.points.map((p) => ({ ...p })),
      };
    },

    async updateWalkMeta(sessionId, { title, notes } = {}) {
      const rec = walkSessions.get(sessionId);
      if (!rec) return { ok: false, session: null };
      if (title !== undefined) rec.meta.title = title;
      if (notes !== undefined) rec.meta.notes = notes;
      rec.updatedAt = new Date().toISOString();
      return { ok: true, session: { ...rec, meta: { ...rec.meta } } };
    },

    async deleteWalkSession(sessionId) {
      walkSessions.delete(sessionId);
      walkTracks.delete(sessionId);
      return { ok: true, sessionId };
    },

    async shareNativeScreenshot() {
      return { ok: false, fallback: 'browser' };
    },

    async shareGpxFile() {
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

    async requestLocationPermission() {
      permissions.locationFine = 'granted';
      permissions.locationCoarse = 'granted';
      return normalizePermissionsStatus({ ...permissions, status: permissions.locationFine });
    },

    async openLocationSettings() {
      permissions.gpsProviderEnabled = true;
      return { ok: true, gpsProviderEnabled: true };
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

    onWalkUpdate(cb) {
      walkUpdateListeners.add(cb);
      return () => walkUpdateListeners.delete(cb);
    },

    onWalkFinished(cb) {
      walkFinishedListeners.add(cb);
      return () => walkFinishedListeners.delete(cb);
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
          const norm = normalizeDayEntry(entry);
          days.set(dateKey, norm);
          if (!minuteBucketsByDate.has(dateKey) && norm.steps > 0) {
            const synth = synthesizeMinuteBucketsFromHourly(norm);
            const map = new Map();
            for (const [m, s, d] of synth) map.set(m, [s, d]);
            minuteBucketsByDate.set(dateKey, map);
          }
        }
      }
    },

    simulatorAddSteps: addSteps,

    /**
     * Immediately advances the active simulated GPS walk by N seconds (handy for QA & tests).
     */
    simulatorAdvanceWalkSeconds(seconds = 10) {
      const count = Math.max(1, Math.min(300, Math.floor(Number(seconds) || 1)));
      if (!activeWalk || activeWalk.status !== 'recording') return null;
      for (let i = 0; i < count; i += 1) {
        activeWalk.lastTickMs = Date.now() - 1000;
        stepSimulatedWalkTick();
      }
      return buildActiveWalkLiveState(activeWalk);
    },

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

    // Precision 1-Minute Steps (v2 SQLite)
    getDayMinuteBuckets: (dateKey) => requirePlugin().getDayMinuteBuckets({ dateKey }),
    replaceDayMinuteBuckets: (dateKey, buckets) => requirePlugin().replaceDayMinuteBuckets({ dateKey, buckets }),

    // Explicit GPS Walk Sessions (WalkSessionService + SQLite v2)
    startWalkSession: (opts = {}) => requirePlugin().startWalkSession(opts),
    pauseWalkSession: () => requirePlugin().pauseWalkSession(),
    resumeWalkSession: (opts = {}) => requirePlugin().resumeWalkSession(opts),
    stopWalkSession: (opts = {}) => requirePlugin().stopWalkSession(opts),
    getActiveWalkSession: () => requirePlugin().getActiveWalkSession(),
    getWalkSessions: (opts = {}) => requirePlugin().getWalkSessions(opts),
    getWalkTrack: (sessionId) => requirePlugin().getWalkTrack({ sessionId }),
    updateWalkMeta: (sessionId, { title, notes } = {}) =>
      requirePlugin().updateWalkMeta({ sessionId, ...(title !== undefined ? { title } : {}), ...(notes !== undefined ? { notes } : {}) }),
    deleteWalkSession: (sessionId) => requirePlugin().deleteWalkSession({ sessionId }),
    shareGpxFile: ({ gpxXml, filename, sessionId }) =>
      requirePlugin().shareGpxFile({ gpxXml, filename, sessionId }),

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

    async requestLocationPermission() {
      const raw = await requirePlugin().requestLocationPermission();
      return normalizePermissionsStatus(raw);
    },

    openLocationSettings: () => requirePlugin().openLocationSettings(),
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
    onWalkUpdate: (cb) => addPluginListener('walkUpdate', (p) => cb(p)),
    onWalkFinished: (cb) => addPluginListener('walkFinished', (p) => cb(p)),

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
