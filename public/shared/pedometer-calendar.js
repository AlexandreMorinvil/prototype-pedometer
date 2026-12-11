/**
 * Pure calendar, pagination, chart series, manual 24-hour edit, and CSV backup/restore engine.
 * Zero DOM access and zero external dependencies.
 * Matches SPEC §4.2, §5.1, §5.3, §7.2, §7.3.
 */
import {
  DISTANCE_UNITS,
  FIRST_DAY_OF_WEEK,
} from './pedometer-settings.js';
import {
  computeCaloriesKcal,
  computeDistance,
  computeSpeed,
  formatDecimal,
  formatDurationHMS,
  formatInteger,
  inferMsPerStep,
  roundHalfUp,
} from './pedometer-metrics.js';

export const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_BUCKET_STEPS = 100_000_000;
export const MAX_BUCKET_DURATION_MS = 10_000_000_000;

export const METRIC_INDEX = Object.freeze({
  STEPS: 0,
  CALORIES: 1,
  DURATION: 2,
  DISTANCE: 3,
  SPEED: 4,
});

function pad2(n) {
  return String(n).padStart(2, '0');
}

function pad4(n) {
  return String(n).padStart(4, '0');
}

export function toDateKey(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new Error('Invalid Date instance');
  }
  return `${pad4(date.getFullYear())}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function fromDateKey(key) {
  if (typeof key !== 'string' || !DATE_KEY_RE.test(key)) {
    throw new Error(`Invalid dateKey: ${key}`);
  }
  const [y, m, d] = key.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
    throw new Error(`Non-existent calendar date: ${key}`);
  }
  return dt;
}

export function isValidDateKey(key) {
  try {
    fromDateKey(key);
    return true;
  } catch {
    return false;
  }
}

export function dateKeyToInt(key) {
  const dt = fromDateKey(key);
  return dt.getFullYear() * 10000 + (dt.getMonth() + 1) * 100 + dt.getDate();
}

export function intToDateKey(intVal) {
  const n = Number(intVal);
  if (!Number.isInteger(n) || n < 10000101 || n > 99991231) {
    throw new Error(`Invalid YYYYMMDD integer: ${intVal}`);
  }
  const y = Math.floor(n / 10000);
  const m = Math.floor((n % 10000) / 100);
  const d = n % 100;
  const key = `${pad4(y)}-${pad2(m)}-${pad2(d)}`;
  fromDateKey(key);
  return key;
}

export function addDays(key, n) {
  const dt = fromDateKey(key);
  const next = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate() + Math.trunc(n));
  return toDateKey(next);
}

export function todayKey(now = new Date()) {
  return toDateKey(now);
}

export function emptyHourlyArray() {
  return new Array(24).fill(0);
}

/**
 * SPEC §4.2 sanity sweep: zero out any bucket < 0 or exceeding upper corruption cap.
 */
export function sanitizeBucketValue(value, maxValue) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > maxValue) return 0;
  return Math.floor(n);
}

export function sanitizeHourlyArray(arr, maxValue) {
  const out = emptyHourlyArray();
  if (!Array.isArray(arr)) return out;
  const len = Math.min(24, arr.length);
  for (let i = 0; i < len; i += 1) {
    out[i] = sanitizeBucketValue(arr[i], maxValue);
  }
  return out;
}

/**
 * Normalizes a daily pedometer entry to 24-length sanitized hourly arrays and
 * recomputes exact `steps` and `activeDurationMs` totals.
 */
export function normalizeDayEntry(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const hourlySteps = sanitizeHourlyArray(src.hourlySteps, MAX_BUCKET_STEPS);
  const hourlyDurationMs = sanitizeHourlyArray(src.hourlyDurationMs, MAX_BUCKET_DURATION_MS);

  let steps = 0;
  let activeDurationMs = 0;
  for (let i = 0; i < 24; i += 1) {
    steps += hourlySteps[i];
    activeDurationMs += hourlyDurationMs[i];
  }

  const normalized = {
    steps,
    activeDurationMs,
    hourlySteps,
    hourlyDurationMs,
  };

  if (typeof src.pedometerSource === 'string' && src.pedometerSource.trim()) {
    normalized.pedometerSource = src.pedometerSource.trim();
  }
  return normalized;
}

function computePointMetric(steps, activeDurationMs, profile, distanceUnit, metricIndex) {
  switch (Number(metricIndex)) {
    case METRIC_INDEX.CALORIES: {
      const val = computeCaloriesKcal(steps, activeDurationMs, profile);
      return { value: val, formatted: formatDecimal(val, 1) };
    }
    case METRIC_INDEX.DURATION: {
      const minutes = roundHalfUp(activeDurationMs / 60_000, 1);
      return { value: minutes, formatted: formatDurationHMS(activeDurationMs) };
    }
    case METRIC_INDEX.DISTANCE: {
      const dist = computeDistance(steps, profile, distanceUnit);
      return { value: dist.rawValue, formatted: dist.formatted };
    }
    case METRIC_INDEX.SPEED: {
      const spd = computeSpeed(steps, activeDurationMs, profile, distanceUnit);
      return { value: spd.rawValue, formatted: spd.formatted };
    }
    case METRIC_INDEX.STEPS:
    default:
      return { value: steps, formatted: formatInteger(steps) };
  }
}

/**
 * SPEC §7.2 — Day Cumulative Line Chart series (25 points: 00:00 through 24:00).
 * Cumulative totals for metrics 0..3; cumulative average for metric 4 (Speed).
 * Points with `hour > maxHour` are flagged `isFuture: true`.
 */
export function buildDayCumulativeSeries(
  entry,
  profile,
  distanceUnit = DISTANCE_UNITS.KILOMETER,
  metricIndex = METRIC_INDEX.STEPS,
  maxHour = 24,
) {
  const normalized = normalizeDayEntry(entry || {});
  const cap = Number.isFinite(Number(maxHour)) ? Math.max(0, Math.min(24, Math.floor(Number(maxHour)))) : 24;
  const points = [];

  let cumSteps = 0;
  let cumDurationMs = 0;

  for (let hour = 0; hour <= 24; hour += 1) {
    if (hour > 0) {
      cumSteps += normalized.hourlySteps[hour - 1];
      cumDurationMs += normalized.hourlyDurationMs[hour - 1];
    }
    const metric = computePointMetric(cumSteps, cumDurationMs, profile, distanceUnit, metricIndex);
    points.push({
      hour,
      label: `${pad2(hour)}:00`,
      value: metric.value,
      formatted: metric.formatted,
      steps: cumSteps,
      activeDurationMs: cumDurationMs,
      isFuture: hour > cap,
    });
  }

  return points;
}

/**
 * Returns 7 consecutive dateKeys for the week containing `dateKey`,
 * aligned to firstDayOfWeek: 1 = Sunday, 2 = Monday, 3 = Saturday.
 */
export function weekRangeForDate(dateKey, firstDayOfWeek = FIRST_DAY_OF_WEEK.SUNDAY) {
  const dt = fromDateKey(dateKey);
  let startDow = 0; // Sunday
  if (Number(firstDayOfWeek) === FIRST_DAY_OF_WEEK.MONDAY) startDow = 1;
  else if (Number(firstDayOfWeek) === FIRST_DAY_OF_WEEK.SATURDAY) startDow = 6;

  const diff = (dt.getDay() - startDow + 7) % 7;
  const weekStart = addDays(dateKey, -diff);
  const range = [];
  for (let i = 0; i < 7; i += 1) {
    range.push(addDays(weekStart, i));
  }
  return range;
}

/**
 * Returns all 28–31 dateKeys in the calendar month containing `dateKey`.
 */
export function monthRangeForDate(dateKey) {
  const dt = fromDateKey(dateKey);
  const y = dt.getFullYear();
  const m = dt.getMonth() + 1;
  const daysInMonth = new Date(y, m, 0).getDate();
  const prefix = `${pad4(y)}-${pad2(m)}-`;
  const range = [];
  for (let day = 1; day <= daysInMonth; day += 1) {
    range.push(`${prefix}${pad2(day)}`);
  }
  return range;
}

function lookupEntry(entriesMap, dateKey) {
  if (!entriesMap) return null;
  if (entriesMap instanceof Map) return entriesMap.get(dateKey) || null;
  return Object.prototype.hasOwnProperty.call(entriesMap, dateKey) ? entriesMap[dateKey] : null;
}

/**
 * SPEC §7.2 — Daily bar series for Week (7 bars) and Month (28–31 bars) charts.
 */
export function buildDailyBarSeries(
  dateKeys,
  entriesMap,
  profile,
  distanceUnit = DISTANCE_UNITS.KILOMETER,
  metricIndex = METRIC_INDEX.STEPS,
  currentTodayKey = todayKey(),
) {
  if (!Array.isArray(dateKeys)) return [];
  return dateKeys.map((dateKey) => {
    const raw = lookupEntry(entriesMap, dateKey);
    let steps = 0;
    let activeDurationMs = 0;
    if (raw) {
      if (Array.isArray(raw.hourlySteps) || Array.isArray(raw.hourlyDurationMs)) {
        const norm = normalizeDayEntry(raw);
        steps = norm.steps;
        activeDurationMs = norm.activeDurationMs;
      } else {
        steps = sanitizeBucketValue(raw.steps, MAX_BUCKET_STEPS);
        activeDurationMs = sanitizeBucketValue(raw.activeDurationMs, MAX_BUCKET_DURATION_MS);
      }
    }
    const metric = computePointMetric(steps, activeDurationMs, profile, distanceUnit, metricIndex);
    return {
      dateKey,
      value: metric.value,
      formatted: metric.formatted,
      steps,
      activeDurationMs,
      isFuture: Boolean(currentTodayKey && dateKey > currentTodayKey),
    };
  });
}

/**
 * SPEC §7.3 — Manual 24-Hour Edit Engine.
 * - Unchanged hours preserve their existing duration verbatim.
 * - Modified hours with oldSteps > 0 scale duration proportionally: (oldDuration / oldSteps) * newSteps.
 * - Modified hours with oldSteps === 0 && newSteps > 0 infer duration via day avg -> month avg -> 600 ms/step.
 * - If all 24 hours are 0 and dateKey !== todayKey, signals deletion ({ deleted: true, entry: null }).
 */
export function applyHourlyStepEdit({
  dateKey,
  todayKey: currentTodayKey,
  newHourlySteps,
  existingEntry = null,
  monthStats = null,
}) {
  fromDateKey(dateKey);
  const existing = existingEntry ? normalizeDayEntry(existingEntry) : normalizeDayEntry({});
  const sanitizedNewSteps = sanitizeHourlyArray(newHourlySteps, MAX_BUCKET_STEPS);
  const outDurations = emptyHourlyArray();

  const fallbackMsPerStep = inferMsPerStep({
    daySteps: existing.steps,
    dayDurationMs: existing.activeDurationMs,
    monthSteps: monthStats?.steps ?? 0,
    monthDurationMs: monthStats?.activeDurationMs ?? 0,
  });

  let totalNewSteps = 0;

  for (let h = 0; h < 24; h += 1) {
    const oldSteps = existing.hourlySteps[h];
    const oldDuration = existing.hourlyDurationMs[h];
    const nextSteps = sanitizedNewSteps[h];
    totalNewSteps += nextSteps;

    if (nextSteps === 0) {
      outDurations[h] = 0;
    } else if (nextSteps === oldSteps) {
      outDurations[h] = oldDuration;
    } else if (oldSteps > 0 && oldDuration > 0) {
      const scaled = Math.round((oldDuration / oldSteps) * nextSteps);
      outDurations[h] = sanitizeBucketValue(scaled, MAX_BUCKET_DURATION_MS);
    } else {
      const inferred = Math.round(nextSteps * fallbackMsPerStep);
      outDurations[h] = sanitizeBucketValue(inferred, MAX_BUCKET_DURATION_MS);
    }
  }

  if (totalNewSteps === 0 && dateKey !== currentTodayKey) {
    return { deleted: true, entry: null };
  }

  const entry = normalizeDayEntry({
    hourlySteps: sanitizedNewSteps,
    hourlyDurationMs: outDurations,
    pedometerSource: existingEntry?.pedometerSource || 'manual',
  });

  return { deleted: false, entry };
}

/**
 * SPEC §5.3 — Export walk history to 49-column CSV:
 * YYYYMMDD,s0..s23,d0..d23 (sorted ascending, skipping empty past days).
 */
export function exportEntriesToCsv(entriesMap, { todayKey: keepEmptyToday = null } = {}) {
  const pairs = entriesMap instanceof Map
    ? Array.from(entriesMap.entries())
    : Object.entries(entriesMap || {});

  const sorted = pairs
    .filter(([dateKey]) => isValidDateKey(dateKey))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const lines = [];
  for (const [dateKey, raw] of sorted) {
    if (!raw || typeof raw !== 'object') continue;
    const norm = normalizeDayEntry(raw);
    if (norm.steps === 0 && dateKey !== keepEmptyToday) continue;
    const cols = [
      dateKeyToInt(dateKey),
      ...norm.hourlySteps,
      ...norm.hourlyDurationMs,
    ];
    lines.push(cols.join(','));
  }

  return lines.join('\n');
}

/**
 * SPEC §5.3 — Parse walk_data.csv (49 integer columns; tolerates legacy 73-column rows).
 * Applies sanity sweep and ignores malformed or empty lines gracefully.
 */
export function parseCsvWalkData(csvText) {
  if (typeof csvText !== 'string' || !csvText.trim()) return [];
  const lines = csvText.split(/\r?\n/);
  const byDate = new Map();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const parts = line.split(',');
    if (parts.length !== 49 && parts.length !== 73) continue;

    const dateToken = parts[0].trim();
    if (!/^\d{8}$/.test(dateToken)) continue;

    let dateKey;
    try {
      dateKey = intToDateKey(Number(dateToken));
    } catch {
      continue;
    }

    const hourlySteps = emptyHourlyArray();
    const hourlyDurationMs = emptyHourlyArray();
    let malformed = false;

    for (let h = 0; h < 24; h += 1) {
      const sRaw = parts[1 + h].trim();
      const dRaw = parts[25 + h].trim();
      if (!/^-?\d+$/.test(sRaw) || !/^-?\d+$/.test(dRaw)) {
        malformed = true;
        break;
      }
      hourlySteps[h] = Number(sRaw);
      hourlyDurationMs[h] = Number(dRaw);
    }

    if (malformed) continue;

    byDate.set(dateKey, normalizeDayEntry({ hourlySteps, hourlyDurationMs }));
  }

  return Array.from(byDate.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([dateKey, entry]) => ({ dateKey, entry }));
}

/**
 * SPEC §5.3 — Non-destructive additive restore merge.
 * Existing local dates are preserved untouched; backup-only dates are added.
 */
export function mergeRestoredCsv(existingEntriesMap, parsedRows) {
  const mergedEntries = {};
  if (existingEntriesMap instanceof Map) {
    for (const [k, v] of existingEntriesMap.entries()) {
      if (v) mergedEntries[k] = v;
    }
  } else if (existingEntriesMap && typeof existingEntriesMap === 'object') {
    for (const [k, v] of Object.entries(existingEntriesMap)) {
      if (v) mergedEntries[k] = v;
    }
  }

  const addedDates = [];
  const skippedDates = [];

  for (const row of Array.isArray(parsedRows) ? parsedRows : []) {
    if (!row || !isValidDateKey(row.dateKey) || !row.entry) continue;
    if (Object.prototype.hasOwnProperty.call(mergedEntries, row.dateKey)) {
      skippedDates.push(row.dateKey);
    } else {
      mergedEntries[row.dateKey] = normalizeDayEntry(row.entry);
      addedDates.push(row.dateKey);
    }
  }

  return {
    mergedEntries,
    addedDates,
    skippedDates,
  };
}
