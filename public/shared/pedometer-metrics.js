/**
 * Pure pedometer metric calculation formulas matching SPEC §5.4 verbatim.
 * Zero DOM access and zero external dependencies.
 */
import {
  DISTANCE_UNITS,
  WEIGHT_UNITS,
  STEP_LENGTH_UNITS,
  SEX,
} from './pedometer-settings.js';

const CENTI_MILES_K_CM = 6.21371192e-4;
const CENTI_MILES_K_INCH = 1.57828283e-3;
const MS_PER_HOUR = 3_600_000.0;
const FALLBACK_MS_PER_STEP = 600;

const INT_FORMATTER = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 0,
});

const FIXED1_FORMATTER = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

const FIXED2_FORMATTER = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function formatInteger(value) {
  return INT_FORMATTER.format(Number.isFinite(value) ? value : 0);
}

export function formatDecimal(value, decimals = 1) {
  const safe = Number.isFinite(value) ? value : 0;
  if (decimals === 0) return INT_FORMATTER.format(roundHalfUp(safe, 0));
  if (decimals === 1) return FIXED1_FORMATTER.format(roundHalfUp(safe, 1));
  if (decimals === 2) return FIXED2_FORMATTER.format(roundHalfUp(safe, 2));
  return new Intl.NumberFormat('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(roundHalfUp(safe, decimals));
}

/**
 * Deterministic HALF_UP rounding (away from zero on ties) avoiding IEEE-754 float drift
 * such as `1.005 * 100 === 100.49999999999999`.
 */
export function roundHalfUp(value, decimals = 0) {
  if (!Number.isFinite(value)) return 0;
  const sign = value < 0 ? -1 : 1;
  const abs = Math.abs(value);
  const factor = 10 ** decimals;
  const scaled = Number((abs * factor).toPrecision(15));
  const rounded = Math.floor(scaled + 0.5) / factor;
  const result = sign * rounded;
  return Object.is(result, -0) ? 0 : result;
}

/**
 * SPEC §5.4.1 — Step length normalized to integer centimeters.
 */
export function stepLengthCm(profile) {
  const stepLength = Number(profile?.stepLength ?? 70);
  const unit = Number(profile?.stepLengthUnit ?? STEP_LENGTH_UNITS.CM);
  if (!Number.isFinite(stepLength) || stepLength <= 0) return 70;
  return unit === STEP_LENGTH_UNITS.INCH
    ? Math.floor(stepLength * 2.54)
    : Math.floor(stepLength);
}

/**
 * SPEC §5.4.1 — Body weight normalized to integer kilograms.
 */
export function weightKg(profile) {
  const weight = Number(profile?.weight ?? 70);
  const unit = Number(profile?.weightUnit ?? WEIGHT_UNITS.KG);
  if (!Number.isFinite(weight) || weight <= 0) return 70;
  return unit === WEIGHT_UNITS.LBS
    ? Math.floor(weight * 0.453592)
    : Math.floor(weight);
}

/**
 * SPEC §5.4.2 — Distance in whole meters: floor((steps * stepCm) / 100).
 */
export function computeDistanceMeters(steps, profile) {
  const safeSteps = Math.max(0, Math.floor(Number(steps) || 0));
  return Math.floor((safeSteps * stepLengthCm(profile)) / 100);
}

/**
 * SPEC §5.4.2 — Distance in centi-miles: floor(steps * stepLength * K).
 */
export function computeCentiMiles(steps, profile) {
  const safeSteps = Math.max(0, Math.floor(Number(steps) || 0));
  const stepLength = Number(profile?.stepLength ?? 70);
  const unit = Number(profile?.stepLengthUnit ?? STEP_LENGTH_UNITS.CM);
  if (!Number.isFinite(stepLength) || stepLength <= 0) return 0;
  const k = unit === STEP_LENGTH_UNITS.INCH ? CENTI_MILES_K_INCH : CENTI_MILES_K_CM;
  return Math.floor(safeSteps * stepLength * k);
}

/**
 * SPEC §5.4.2 — Formatted distance object for Meter (1), Mile (2), or Kilometer (3).
 */
export function computeDistance(steps, profile, distanceUnit = DISTANCE_UNITS.KILOMETER) {
  const unit = Number(distanceUnit);
  if (unit === DISTANCE_UNITS.METER) {
    const meters = computeDistanceMeters(steps, profile);
    return {
      rawValue: meters,
      formatted: formatInteger(meters),
      unitLabel: 'm',
    };
  }
  if (unit === DISTANCE_UNITS.MILE) {
    const centiMiles = computeCentiMiles(steps, profile);
    const miles = centiMiles / 100.0;
    return {
      rawValue: miles,
      formatted: formatDecimal(miles, 2),
      unitLabel: 'mi',
    };
  }
  const meters = computeDistanceMeters(steps, profile);
  const km = meters / 1000.0;
  return {
    rawValue: km,
    formatted: formatDecimal(km, 2),
    unitLabel: 'km',
  };
}

/**
 * SPEC §5.4.3 — Age-and-sex basal adjustment factor F(age, sex).
 */
export function ageSexFactor(age, sex) {
  const a = Number.isFinite(Number(age)) ? Number(age) : 30;
  const isFemale = Number(sex) === SEX.FEMALE;
  if (isFemale) {
    if (a < 30) return 0.95;
    if (a <= 39) return 0.87;
    if (a <= 49) return 0.85;
    if (a <= 59) return 0.84;
    return 0.84;
  }
  if (a < 30) return 1.00;
  if (a <= 39) return 0.96;
  if (a <= 49) return 0.94;
  if (a <= 59) return 0.92;
  return 0.91;
}

/**
 * SPEC §5.4.3 — Tiered MET lookup for walking speed in meters/hour.
 */
export function metForSpeedMetersPerHour(vMh) {
  const v = Number(vMh);
  if (!Number.isFinite(v) || v <= 3200) return 2.5;
  if (v <= 4000) return 3.0;
  if (v <= 4800) return 3.3;
  if (v <= 5600) return 3.8;
  if (v <= 6400) return 5.0;
  return 8.0;
}

/**
 * Unrounded calorie calculation per SPEC §5.4.3.
 */
export function computeCaloriesKcalRaw(steps, activeDurationMs, profile) {
  const safeSteps = Math.max(0, Math.floor(Number(steps) || 0));
  const safeDurationMs = Math.max(0, Math.floor(Number(activeDurationMs) || 0));
  if (safeSteps === 0) return 0;

  const kg = weightKg(profile);
  const factor = ageSexFactor(profile?.age ?? 30, profile?.sex ?? SEX.MALE);

  if (safeDurationMs > 0) {
    const h = safeDurationMs / MS_PER_HOUR;
    const meters = computeDistanceMeters(safeSteps, profile);
    const vMh = meters / h;
    const met = metForSpeedMetersPerHour(vMh);
    return kg * 1.05 * met * h * factor;
  }

  return ((kg * 1.05 * 3.2 * safeSteps) / 6000.0) * factor;
}

/**
 * SPEC §5.4.3 — Calories burned (kcal), rounded HALF_UP to 1 decimal place.
 */
export function computeCaloriesKcal(steps, activeDurationMs, profile) {
  return roundHalfUp(computeCaloriesKcalRaw(steps, activeDurationMs, profile), 1);
}

/**
 * SPEC §5.4.4 — Average walking speed in km/h (metric) or mph (imperial), 1 decimal place.
 */
export function computeSpeed(steps, activeDurationMs, profile, distanceUnit = DISTANCE_UNITS.KILOMETER) {
  const isImperial = Number(distanceUnit) === DISTANCE_UNITS.MILE;
  const unitLabel = isImperial ? 'mph' : 'km/h';
  const safeSteps = Math.max(0, Math.floor(Number(steps) || 0));
  const safeDurationMs = Math.max(0, Math.floor(Number(activeDurationMs) || 0));

  if (safeDurationMs <= 0 || safeSteps <= 0) {
    return {
      rawValue: 0,
      formatted: '0.0',
      unitLabel,
    };
  }

  const h = safeDurationMs / MS_PER_HOUR;
  const raw = isImperial
    ? (computeCentiMiles(safeSteps, profile) / 100.0) / h
    : (computeDistanceMeters(safeSteps, profile) / 1000.0) / h;
  const rounded = roundHalfUp(raw, 1);

  return {
    rawValue: rounded,
    formatted: formatDecimal(rounded, 1),
    unitLabel,
  };
}

/**
 * SPEC §5.4.5 — Format active walking duration as HH:MM:SS from floor(ms / 1000).
 */
export function formatDurationHMS(activeDurationMs) {
  const totalSeconds = Math.max(0, Math.floor((Number(activeDurationMs) || 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

/**
 * Computes all 5 formatted & numeric summary metrics in one pass.
 */
export function computeSummaryMetrics(steps, activeDurationMs, profile, distanceUnit = DISTANCE_UNITS.KILOMETER) {
  const safeSteps = Math.max(0, Math.floor(Number(steps) || 0));
  const safeDurationMs = Math.max(0, Math.floor(Number(activeDurationMs) || 0));
  const kcal = computeCaloriesKcal(safeSteps, safeDurationMs, profile);
  const distance = computeDistance(safeSteps, profile, distanceUnit);
  const speed = computeSpeed(safeSteps, safeDurationMs, profile, distanceUnit);

  return {
    steps: {
      rawValue: safeSteps,
      formatted: formatInteger(safeSteps),
      unitLabel: 'steps',
    },
    calories: {
      rawValue: kcal,
      formatted: formatDecimal(kcal, 1),
      unitLabel: 'kcal',
    },
    duration: {
      rawValue: safeDurationMs,
      minutes: roundHalfUp(safeDurationMs / 60_000, 1),
      formatted: formatDurationHMS(safeDurationMs),
      unitLabel: 'min',
    },
    distance,
    speed,
  };
}

/**
 * SPEC §5.4.5 — 4-tier fallback cadence inference chain:
 * hour -> day -> month -> 600 ms/step.
 */
export function inferMsPerStep({
  hourSteps = 0,
  hourDurationMs = 0,
  daySteps = 0,
  dayDurationMs = 0,
  monthSteps = 0,
  monthDurationMs = 0,
} = {}) {
  if (hourSteps > 0 && hourDurationMs > 0) return hourDurationMs / hourSteps;
  if (daySteps > 0 && dayDurationMs > 0) return dayDurationMs / daySteps;
  if (monthSteps > 0 && monthDurationMs > 0) return monthDurationMs / monthSteps;
  return FALLBACK_MS_PER_STEP;
}
