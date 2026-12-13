/**
 * Pure pedometer settings constants, locale auto-detection, defaults, and normalization.
 * Zero DOM access and zero external dependencies.
 * Matches SPEC §5.2 and Plan/00_OVERVIEW.md §3.3.
 */

export const TRACKING_MODES = Object.freeze({
  HARDWARE: 'hardware',
  SOFTWARE_NORMAL: 'software_normal',
  SOFTWARE_SAVING: 'software_saving',
});

export const VALID_TRACKING_MODES = Object.freeze(Object.values(TRACKING_MODES));

export const SENSITIVITY_LEVELS = Object.freeze([10, 20, 30, 40, 50, 60, 70, 80, 90]);

export const DISTANCE_UNITS = Object.freeze({
  METER: 1,
  MILE: 2,
  KILOMETER: 3,
});

export const WEIGHT_UNITS = Object.freeze({
  KG: 0,
  LBS: 1,
});

export const STEP_LENGTH_UNITS = Object.freeze({
  CM: 0,
  INCH: 1,
});

export const FIRST_DAY_OF_WEEK = Object.freeze({
  SUNDAY: 1,
  MONDAY: 2,
  SATURDAY: 3,
});

export const SEX = Object.freeze({
  MALE: 1,
  FEMALE: 2,
});

export const SLEEP_MAX_INTERVALS = Object.freeze([10, 20, 30]);

export const THEMES = Object.freeze(['light', 'dark']);

export const MAP_TILE_PROVIDERS = Object.freeze({
  CARTO: 'carto',
  OSM: 'osm',
});

export const VALID_MAP_TILE_PROVIDERS = Object.freeze(Object.values(MAP_TILE_PROVIDERS));

export const IMPERIAL_COUNTRIES = new Set(['US', 'LR', 'MM', 'GB']);

export const TIME_HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function extractCountryCode(localeString) {
  let raw = typeof localeString === 'string' ? localeString.trim() : '';
  if (!raw) {
    try {
      raw = Intl.DateTimeFormat().resolvedOptions().locale || '';
    } catch {
      raw = '';
    }
  }
  if (!raw) return '';

  const parts = raw.split(/[-_]/).filter(Boolean);
  if (parts.length === 1) {
    return /^[A-Za-z]{2}$/.test(parts[0]) ? parts[0].toUpperCase() : '';
  }

  for (let i = 1; i < parts.length; i += 1) {
    const token = parts[i];
    if (/^[A-Za-z]{2}$/.test(token)) {
      return token.toUpperCase();
    }
  }
  return '';
}

/**
 * First-launch locale auto-detection (SPEC §5.2).
 * Imperial countries (US, LR, MM, GB): mile, 154 lbs, 28 in.
 * Otherwise metric: km, 70 kg, 70 cm.
 */
export function detectLocaleDefaults(localeString) {
  const country = extractCountryCode(localeString);
  const isImperial = IMPERIAL_COUNTRIES.has(country);
  if (isImperial) {
    return {
      isImperial: true,
      distanceUnit: DISTANCE_UNITS.MILE,
      weightUnit: WEIGHT_UNITS.LBS,
      weight: 154,
      stepLengthUnit: STEP_LENGTH_UNITS.INCH,
      stepLength: 28,
    };
  }
  return {
    isImperial: false,
    distanceUnit: DISTANCE_UNITS.KILOMETER,
    weightUnit: WEIGHT_UNITS.KG,
    weight: 70,
    stepLengthUnit: STEP_LENGTH_UNITS.CM,
    stepLength: 70,
  };
}

/**
 * Generates canonical default settings sections for a given locale.
 */
export function defaultSettings(localeString) {
  const loc = detectLocaleDefaults(localeString);
  return {
    pedometerProfile: {
      age: 30,
      sex: SEX.MALE,
      weight: loc.weight,
      weightUnit: loc.weightUnit,
      stepLength: loc.stepLength,
      stepLengthUnit: loc.stepLengthUnit,
    },
    pedometerDisplay: {
      distanceUnit: loc.distanceUnit,
      firstDayOfWeek: FIRST_DAY_OF_WEEK.SUNDAY,
      displayDayOfWeek: false,
      theme: 'light',
      mapTileProvider: MAP_TILE_PROVIDERS.CARTO,
    },
    pedometerTracking: {
      trackingMode: TRACKING_MODES.HARDWARE,
      isTracking: false,
      sensitivityNormal: 50,
      sensitivitySaving: 50,
      syncSensitivity: true,
      sleepEnabled: false,
      sleepMaxIntervalSec: 20,
      sleepCorrectionEnabled: true,
      preferStepDetector: false,
      autoStartEnabled: false,
      autoStartTime: '07:00',
      autoStopEnabled: false,
      autoStopTime: '22:00',
    },
  };
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function normalizeSensitivity(value, fallback = 50) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(10, Math.min(90, Math.round(n / 10) * 10));
  return SENSITIVITY_LEVELS.includes(clamped) ? clamped : fallback;
}

function normalizeSleepMaxInterval(value, fallback = 20) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (SLEEP_MAX_INTERVALS.includes(n)) return n;
  let closest = SLEEP_MAX_INTERVALS[0];
  let bestDist = Math.abs(n - closest);
  for (const candidate of SLEEP_MAX_INTERVALS) {
    const dist = Math.abs(n - candidate);
    if (dist < bestDist) {
      closest = candidate;
      bestDist = dist;
    }
  }
  return closest;
}

function normalizeTimeHHMM(value, fallback) {
  if (typeof value === 'string' && TIME_HHMM_RE.test(value.trim())) {
    return value.trim();
  }
  return fallback;
}

function normalizeBoolean(value, fallback) {
  if (typeof value === 'boolean') return value;
  return fallback;
}

export function normalizeProfile(raw = {}, fallback = null) {
  const base = fallback || defaultSettings('de-DE').pedometerProfile;
  const src = raw && typeof raw === 'object' ? raw : {};

  const sexRaw = Number(src.sex);
  const sex = sexRaw === SEX.MALE || sexRaw === SEX.FEMALE ? sexRaw : base.sex;

  const weightUnitRaw = Number(src.weightUnit);
  const weightUnit = weightUnitRaw === WEIGHT_UNITS.KG || weightUnitRaw === WEIGHT_UNITS.LBS
    ? weightUnitRaw
    : base.weightUnit;

  const stepLengthUnitRaw = Number(src.stepLengthUnit);
  const stepLengthUnit = stepLengthUnitRaw === STEP_LENGTH_UNITS.CM || stepLengthUnitRaw === STEP_LENGTH_UNITS.INCH
    ? stepLengthUnitRaw
    : base.stepLengthUnit;

  return {
    age: clampInt(src.age, 0, 150, base.age),
    sex,
    weight: clampInt(src.weight, 1, 999, base.weight),
    weightUnit,
    stepLength: clampInt(src.stepLength, 10, 300, base.stepLength),
    stepLengthUnit,
  };
}

export function normalizeDisplay(raw = {}, fallback = null) {
  const base = fallback || defaultSettings('de-DE').pedometerDisplay;
  const src = raw && typeof raw === 'object' ? raw : {};

  const distRaw = Number(src.distanceUnit);
  const distanceUnit = (
    distRaw === DISTANCE_UNITS.METER ||
    distRaw === DISTANCE_UNITS.MILE ||
    distRaw === DISTANCE_UNITS.KILOMETER
  ) ? distRaw : base.distanceUnit;

  const fdowRaw = Number(src.firstDayOfWeek);
  const firstDayOfWeek = (
    fdowRaw === FIRST_DAY_OF_WEEK.SUNDAY ||
    fdowRaw === FIRST_DAY_OF_WEEK.MONDAY ||
    fdowRaw === FIRST_DAY_OF_WEEK.SATURDAY
  ) ? fdowRaw : base.firstDayOfWeek;

  const theme = typeof src.theme === 'string' && THEMES.includes(src.theme)
    ? src.theme
    : base.theme;

  const mapTileProvider = typeof src.mapTileProvider === 'string' && VALID_MAP_TILE_PROVIDERS.includes(src.mapTileProvider)
    ? src.mapTileProvider
    : (base.mapTileProvider || MAP_TILE_PROVIDERS.CARTO);

  return {
    distanceUnit,
    firstDayOfWeek,
    displayDayOfWeek: normalizeBoolean(src.displayDayOfWeek, base.displayDayOfWeek),
    theme,
    mapTileProvider,
  };
}

export function normalizeTracking(raw = {}, fallback = null) {
  const base = fallback || defaultSettings('de-DE').pedometerTracking;
  const src = raw && typeof raw === 'object' ? raw : {};

  const trackingMode = typeof src.trackingMode === 'string' && VALID_TRACKING_MODES.includes(src.trackingMode)
    ? src.trackingMode
    : base.trackingMode;

  return {
    trackingMode,
    isTracking: normalizeBoolean(src.isTracking, base.isTracking),
    sensitivityNormal: normalizeSensitivity(src.sensitivityNormal, base.sensitivityNormal),
    sensitivitySaving: normalizeSensitivity(src.sensitivitySaving, base.sensitivitySaving),
    syncSensitivity: normalizeBoolean(src.syncSensitivity, base.syncSensitivity),
    sleepEnabled: normalizeBoolean(src.sleepEnabled, base.sleepEnabled),
    sleepMaxIntervalSec: normalizeSleepMaxInterval(src.sleepMaxIntervalSec, base.sleepMaxIntervalSec),
    sleepCorrectionEnabled: normalizeBoolean(src.sleepCorrectionEnabled, base.sleepCorrectionEnabled),
    preferStepDetector: normalizeBoolean(src.preferStepDetector, base.preferStepDetector),
    autoStartEnabled: normalizeBoolean(src.autoStartEnabled, base.autoStartEnabled),
    autoStartTime: normalizeTimeHHMM(src.autoStartTime, base.autoStartTime),
    autoStopEnabled: normalizeBoolean(src.autoStopEnabled, base.autoStopEnabled),
    autoStopTime: normalizeTimeHHMM(src.autoStopTime, base.autoStopTime),
  };
}

export function normalizeSettings(raw = {}, localeString) {
  const defaults = defaultSettings(localeString);
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    pedometerProfile: normalizeProfile(src.pedometerProfile, defaults.pedometerProfile),
    pedometerDisplay: normalizeDisplay(src.pedometerDisplay, defaults.pedometerDisplay),
    pedometerTracking: normalizeTracking(src.pedometerTracking, defaults.pedometerTracking),
  };
}
