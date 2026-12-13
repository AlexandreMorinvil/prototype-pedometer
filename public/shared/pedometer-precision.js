/**
 * Pure sparse 1-minute passive step precision domain module.
 * Zero DOM access and zero external dependencies.
 *
 * Canonical wire / storage shape for a local day's minute buckets:
 *   Array of sorted, strictly non-zero triples:
 *   [minuteOfDay (0..1439), steps (> 0), activeDurationMs (>= 0)]
 */
import {
  emptyHourlyArray,
  normalizeDayEntry,
} from './pedometer-calendar.js';

export const MINUTES_PER_DAY = 1440;
export const MAX_MINUTE_STEPS = 500;
export const MAX_MINUTE_DURATION_MS = 60_000;
export const VALID_BIN_SIZES = Object.freeze([1, 5, 15, 60]);

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatMinuteOfDay(minute) {
  const clamped = Math.max(0, Math.min(MINUTES_PER_DAY, Math.floor(Number(minute) || 0)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${pad2(h)}:${pad2(m)}`;
}

/**
 * Validates and normalizes sparse 1-minute buckets:
 * - accepts `[minute, steps, durationMs]` tuples (or `{ minute, steps, durationMs|activeDurationMs }` objects)
 * - keeps only integer minutes in `0..1439`
 * - merges duplicate minutes by summing steps & duration
 * - drops zero/negative/non-finite step entries
 * - clamps steps (<= maxStepsPerMinute) and durationMs (<= maxDurationPerMinuteMs)
 * - sorts ascending by minuteOfDay
 */
export function sanitizeMinuteBuckets(
  raw,
  {
    maxStepsPerMinute = MAX_MINUTE_STEPS,
    maxDurationPerMinuteMs = MAX_MINUTE_DURATION_MS,
  } = {},
) {
  if (!Array.isArray(raw) || raw.length === 0) return [];

  const merged = new Map();

  for (const item of raw) {
    let rawMin;
    let rawSteps;
    let rawDur;

    if (Array.isArray(item)) {
      rawMin = item[0];
      rawSteps = item[1];
      rawDur = item[2];
    } else if (item && typeof item === 'object') {
      rawMin = item.minute ?? item.minuteOfDay;
      rawSteps = item.steps ?? item.stepCount;
      rawDur = item.activeDurationMs ?? item.durationMs;
    } else {
      continue;
    }

    const minute = Number(rawMin);
    if (!Number.isInteger(minute) || minute < 0 || minute >= MINUTES_PER_DAY) continue;

    const stepsNum = Number(rawSteps);
    if (!Number.isFinite(stepsNum) || stepsNum <= 0) continue;
    const steps = Math.floor(stepsNum);
    if (steps <= 0) continue;

    const durNum = Number(rawDur);
    const durationMs = Number.isFinite(durNum) && durNum > 0 ? Math.floor(durNum) : 0;

    const prev = merged.get(minute);
    if (prev) {
      prev[0] += steps;
      prev[1] += durationMs;
    } else {
      merged.set(minute, [steps, durationMs]);
    }
  }

  const out = [];
  for (const [minute, [steps, durationMs]] of merged.entries()) {
    const clampedSteps = Math.min(maxStepsPerMinute, steps);
    if (clampedSteps <= 0) continue;
    const clampedDur = Math.min(maxDurationPerMinuteMs, durationMs);
    out.push([minute, clampedSteps, clampedDur]);
  }

  out.sort((a, b) => a[0] - b[0]);
  return out;
}

/**
 * Commutative, idempotent union-max merge for two days' sparse minute buckets.
 * Preserves minutes recorded on either device when syncing offline phone + desktop data.
 */
export function mergeMinuteBuckets(existingRaw, incomingRaw, options = {}) {
  const existing = sanitizeMinuteBuckets(existingRaw, options);
  const incoming = sanitizeMinuteBuckets(incomingRaw, options);
  const byMinute = new Map();

  for (const [m, s, d] of existing) {
    byMinute.set(m, [s, d]);
  }
  for (const [m, s, d] of incoming) {
    const prev = byMinute.get(m);
    if (!prev) {
      byMinute.set(m, [s, d]);
    } else {
      byMinute.set(m, [Math.max(prev[0], s), Math.max(prev[1], d)]);
    }
  }

  return Array.from(byMinute.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([m, [s, d]]) => [m, s, d]);
}

/**
 * Rolls sparse 1-minute buckets up into 24-element hourly arrays.
 */
export function rollupMinutesToHourly(buckets) {
  const clean = sanitizeMinuteBuckets(buckets);
  const hourlySteps = emptyHourlyArray();
  const hourlyDurationMs = emptyHourlyArray();

  for (const [minute, steps, durationMs] of clean) {
    const hour = Math.floor(minute / 60);
    hourlySteps[hour] += steps;
    hourlyDurationMs[hour] += durationMs;
  }

  return { hourlySteps, hourlyDurationMs };
}

function distributeUniformlyAcrossHour(hour, targetSteps, targetDurationMs) {
  const baseMin = hour * 60;
  const out = [];
  if (targetSteps <= 0) return out;

  const baseSteps = Math.floor(targetSteps / 60);
  const remSteps = targetSteps % 60;
  const activeCount = baseSteps > 0 ? 60 : remSteps;
  const baseDur = activeCount > 0 ? Math.floor(targetDurationMs / activeCount) : 0;
  const remDur = activeCount > 0 ? targetDurationMs % activeCount : 0;

  for (let i = 0; i < 60; i += 1) {
    const s = baseSteps + (i < remSteps ? 1 : 0);
    if (s <= 0) continue;
    const d = Math.min(MAX_MINUTE_DURATION_MS, baseDur + (i < remDur ? 1 : 0));
    out.push([baseMin + i, s, d]);
  }
  return out;
}

function scaleHourBucketsProportionally(hour, hourBuckets, targetSteps, targetDurationMs) {
  let rawStepsSum = 0;
  for (const [, s] of hourBuckets) rawStepsSum += s;
  if (rawStepsSum <= 0) {
    return distributeUniformlyAcrossHour(hour, targetSteps, targetDurationMs);
  }

  const ratio = targetSteps / rawStepsSum;
  // If proportional scaling would push any single minute past the sanity cap,
  // spread across the hour instead so we preserve the exact manual total cleanly.
  for (const [, s] of hourBuckets) {
    if (Math.ceil(s * ratio) > MAX_MINUTE_STEPS) {
      return distributeUniformlyAcrossHour(hour, targetSteps, targetDurationMs);
    }
  }

  // Largest-remainder rounding to preserve exact sum === targetSteps
  const entries = hourBuckets.map(([minute, s, d]) => {
    const exactS = s * ratio;
    const floorS = Math.floor(exactS);
    return {
      minute,
      steps: floorS,
      frac: exactS - floorS,
      origSteps: s,
      origDur: d,
    };
  });

  let allocated = 0;
  for (const e of entries) allocated += e.steps;
  let remainder = targetSteps - allocated;
  const byFrac = [...entries].sort((a, b) => b.frac - a.frac || a.minute - b.minute);
  for (let i = 0; i < remainder && i < byFrac.length; i += 1) {
    byFrac[i].steps += 1;
  }

  const nonZero = entries.filter((e) => e.steps > 0);
  if (nonZero.length === 0) {
    return distributeUniformlyAcrossHour(hour, targetSteps, targetDurationMs);
  }

  let totalScaledSteps = 0;
  for (const e of nonZero) totalScaledSteps += e.steps;

  let durRemaining = Math.max(0, Math.floor(targetDurationMs));
  const out = [];
  for (let i = 0; i < nonZero.length; i += 1) {
    const e = nonZero[i];
    const d = i === nonZero.length - 1
      ? durRemaining
      : Math.round((e.steps / totalScaledSteps) * targetDurationMs);
    const clampedD = Math.max(0, Math.min(MAX_MINUTE_DURATION_MS, d));
    durRemaining = Math.max(0, durRemaining - clampedD);
    out.push([e.minute, e.steps, clampedD]);
  }
  return out;
}

/**
 * Reconciles an hourly day entry against recorded sparse 1-minute buckets.
 * Detects hours where manual 24-hour edits diverge from the minute rollup and
 * builds an `effectiveBuckets` array for charting without mutating sensor minutes.
 */
export function reconcileHourlyWithMinutes(hourlyEntry, buckets) {
  const cleanBuckets = sanitizeMinuteBuckets(buckets);
  const norm = normalizeDayEntry(hourlyEntry || {});
  const rolled = rollupMinutesToHourly(cleanBuckets);

  const byHour = Array.from({ length: 24 }, () => []);
  for (const tuple of cleanBuckets) {
    byHour[Math.floor(tuple[0] / 60)].push(tuple);
  }

  const manuallyAdjustedHours = new Set();
  const effectiveBuckets = [];

  for (let h = 0; h < 24; h += 1) {
    const targetSteps = norm.hourlySteps[h];
    const targetDur = norm.hourlyDurationMs[h];
    const rolledSteps = rolled.hourlySteps[h];

    if (targetSteps === rolledSteps) {
      for (const tuple of byHour[h]) {
        effectiveBuckets.push([tuple[0], tuple[1], tuple[2]]);
      }
    } else {
      manuallyAdjustedHours.add(h);
      if (targetSteps > 0) {
        const reconciled = byHour[h].length > 0
          ? scaleHourBucketsProportionally(h, byHour[h], targetSteps, targetDur)
          : distributeUniformlyAcrossHour(h, targetSteps, targetDur);
        for (const tuple of reconciled) {
          effectiveBuckets.push(tuple);
        }
      }
      // If targetSteps === 0, omit sensor buckets for that cleared hour from effectiveBuckets
    }
  }

  effectiveBuckets.sort((a, b) => a[0] - b[0]);

  return {
    effectiveBuckets,
    manuallyAdjustedHours,
  };
}

/**
 * Aggregates sparse 1-minute buckets into fixed-interval bins for Day View
 * granularity switching (`binSizeMin` ∈ {1, 5, 15, 60}).
 */
export function aggregateMinuteBins(buckets, binSizeMin = 15, { cumulative = false } = {}) {
  const size = Number(binSizeMin);
  if (!VALID_BIN_SIZES.includes(size)) {
    throw new Error(`Invalid binSizeMin: ${binSizeMin}. Expected one of ${VALID_BIN_SIZES.join(', ')}`);
  }

  const clean = sanitizeMinuteBuckets(buckets);
  const numBins = MINUTES_PER_DAY / size;
  const bins = new Array(numBins);

  for (let i = 0; i < numBins; i += 1) {
    const startMinute = i * size;
    const endMinute = startMinute + size;
    bins[i] = {
      binIndex: i,
      startMinute,
      endMinute,
      label: formatMinuteOfDay(startMinute),
      steps: 0,
      activeDurationMs: 0,
      cumSteps: 0,
      cumDurationMs: 0,
      value: 0,
    };
  }

  for (const [minute, steps, durationMs] of clean) {
    const idx = Math.floor(minute / size);
    bins[idx].steps += steps;
    bins[idx].activeDurationMs += durationMs;
  }

  let runningSteps = 0;
  let runningDur = 0;
  for (let i = 0; i < numBins; i += 1) {
    runningSteps += bins[i].steps;
    runningDur += bins[i].activeDurationMs;
    bins[i].cumSteps = runningSteps;
    bins[i].cumDurationMs = runningDur;
    bins[i].value = cumulative ? runningSteps : bins[i].steps;
  }

  return bins;
}

/**
 * Groups contiguous or near-contiguous active minutes into passive walking bouts.
 */
export function extractWalkingBouts(buckets, { minSteps = 30, maxGapMinutes = 2 } = {}) {
  const clean = sanitizeMinuteBuckets(buckets);
  if (clean.length === 0) return [];

  const minStepThreshold = Math.max(1, Math.floor(Number(minSteps) || 1));
  const maxGap = Math.max(0, Math.floor(Number(maxGapMinutes) || 0));

  const bouts = [];
  let current = null;

  function flushCurrent() {
    if (!current) return;
    if (current.steps >= minStepThreshold) {
      const spanMinutes = current.endMinute - current.startMinute + 1;
      const effectiveMin = current.durationMs > 0
        ? current.durationMs / 60_000
        : spanMinutes;
      const avgCadenceSpm = effectiveMin > 0
        ? Math.round((current.steps / effectiveMin) * 10) / 10
        : 0;

      bouts.push({
        startMinute: current.startMinute,
        endMinute: current.endMinute,
        steps: current.steps,
        durationMs: current.durationMs,
        avgCadenceSpm,
      });
    }
    current = null;
  }

  for (const [minute, steps, durationMs] of clean) {
    if (!current) {
      current = {
        startMinute: minute,
        endMinute: minute,
        steps,
        durationMs,
      };
      continue;
    }

    const gapEmptyMinutes = minute - current.endMinute - 1;
    if (gapEmptyMinutes <= maxGap) {
      current.endMinute = minute;
      current.steps += steps;
      current.durationMs += durationMs;
    } else {
      flushCurrent();
      current = {
        startMinute: minute,
        endMinute: minute,
        steps,
        durationMs,
      };
    }
  }

  flushCurrent();
  return bouts;
}
