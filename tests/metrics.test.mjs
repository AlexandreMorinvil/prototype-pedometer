import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DISTANCE_UNITS,
  FIRST_DAY_OF_WEEK,
  SENSITIVITY_LEVELS,
  SEX,
  STEP_LENGTH_UNITS,
  TRACKING_MODES,
  WEIGHT_UNITS,
  defaultSettings,
  detectLocaleDefaults,
  normalizeDisplay,
  normalizeProfile,
  normalizeTracking,
} from '../public/shared/pedometer-settings.js';

import {
  ageSexFactor,
  computeCaloriesKcal,
  computeCaloriesKcalRaw,
  computeCentiMiles,
  computeDistance,
  computeDistanceMeters,
  computeSpeed,
  computeSummaryMetrics,
  formatDurationHMS,
  inferMsPerStep,
  metForSpeedMetersPerHour,
  roundHalfUp,
  stepLengthCm,
  weightKg,
} from '../public/shared/pedometer-metrics.js';

describe('pedometer-settings', () => {
  it('detects imperial vs metric locale defaults per SPEC §5.2', () => {
    for (const loc of ['en-US', 'en_GB', 'my-MM', 'en-LR', 'en-Latn-US', 'US']) {
      const d = detectLocaleDefaults(loc);
      assert.equal(d.isImperial, true, `Expected imperial for ${loc}`);
      assert.equal(d.distanceUnit, DISTANCE_UNITS.MILE);
      assert.equal(d.weightUnit, WEIGHT_UNITS.LBS);
      assert.equal(d.weight, 154);
      assert.equal(d.stepLengthUnit, STEP_LENGTH_UNITS.INCH);
      assert.equal(d.stepLength, 28);
    }

    for (const loc of ['fr-FR', 'de-DE', 'ja-JP', 'zh-Hant-TW', 'en-AU']) {
      const d = detectLocaleDefaults(loc);
      assert.equal(d.isImperial, false, `Expected metric for ${loc}`);
      assert.equal(d.distanceUnit, DISTANCE_UNITS.KILOMETER);
      assert.equal(d.weightUnit, WEIGHT_UNITS.KG);
      assert.equal(d.weight, 70);
      assert.equal(d.stepLengthUnit, STEP_LENGTH_UNITS.CM);
      assert.equal(d.stepLength, 70);
    }
  });

  it('clamps and normalizes profile, display, and tracking settings strictly', () => {
    const profile = normalizeProfile({
      age: 999,
      sex: 99,
      weight: -5,
      weightUnit: 1,
      stepLength: 5,
      stepLengthUnit: 0,
    });
    assert.deepEqual(profile, {
      age: 150,
      sex: SEX.MALE,
      weight: 1,
      weightUnit: WEIGHT_UNITS.LBS,
      stepLength: 10,
      stepLengthUnit: STEP_LENGTH_UNITS.CM,
    });

    const display = normalizeDisplay({
      distanceUnit: 99,
      firstDayOfWeek: FIRST_DAY_OF_WEEK.MONDAY,
      displayDayOfWeek: true,
      theme: 'dark',
    });
    assert.equal(display.distanceUnit, DISTANCE_UNITS.KILOMETER);
    assert.equal(display.firstDayOfWeek, FIRST_DAY_OF_WEEK.MONDAY);
    assert.equal(display.displayDayOfWeek, true);
    assert.equal(display.theme, 'dark');

    const tracking = normalizeTracking({
      trackingMode: 'invalid_mode',
      isTracking: true,
      sensitivityNormal: 46,
      sensitivitySaving: 120,
      sleepMaxIntervalSec: 27,
      autoStartTime: '25:99',
      autoStopTime: '21:30',
    });
    assert.equal(tracking.trackingMode, TRACKING_MODES.HARDWARE);
    assert.equal(tracking.isTracking, true);
    assert.equal(tracking.sensitivityNormal, 50);
    assert.equal(tracking.sensitivitySaving, 90);
    assert.equal(tracking.sleepMaxIntervalSec, 30);
    assert.equal(tracking.autoStartTime, '07:00');
    assert.equal(tracking.autoStopTime, '21:30');

    const def = defaultSettings('en-US');
    assert.equal(def.pedometerProfile.weight, 154);
    assert.equal(def.pedometerDisplay.distanceUnit, DISTANCE_UNITS.MILE);
    assert.deepEqual(SENSITIVITY_LEVELS, [10, 20, 30, 40, 50, 60, 70, 80, 90]);
  });
});

describe('pedometer-metrics', () => {
  const metricProfile = {
    age: 30,
    sex: SEX.MALE,
    weight: 70,
    weightUnit: WEIGHT_UNITS.KG,
    stepLength: 70,
    stepLengthUnit: STEP_LENGTH_UNITS.CM,
  };

  const imperialProfile = {
    age: 35,
    sex: SEX.FEMALE,
    weight: 154,
    weightUnit: WEIGHT_UNITS.LBS,
    stepLength: 28,
    stepLengthUnit: STEP_LENGTH_UNITS.INCH,
  };

  it('normalizes step length (cm) and body weight (kg) with floor truncation', () => {
    assert.equal(stepLengthCm(metricProfile), 70);
    assert.equal(stepLengthCm(imperialProfile), Math.floor(28 * 2.54)); // 71
    assert.equal(weightKg(metricProfile), 70);
    assert.equal(weightKg(imperialProfile), Math.floor(154 * 0.453592)); // 69
  });

  it('computes golden distance values in m, km, and mi (with cm and inch stride)', () => {
    // 10,000 steps * 70 cm / 100 = 7,000 m = 7.00 km
    assert.equal(computeDistanceMeters(10_000, metricProfile), 7000);
    const mDist = computeDistance(10_000, metricProfile, DISTANCE_UNITS.METER);
    assert.deepEqual(mDist, { rawValue: 7000, formatted: '7,000', unitLabel: 'm' });

    const kmDist = computeDistance(12_480, metricProfile, DISTANCE_UNITS.KILOMETER);
    // floor(12480 * 70 / 100) = 8736 m -> 8.736 km -> formatted 8.74
    assert.equal(kmDist.rawValue, 8.736);
    assert.equal(kmDist.formatted, '8.74');
    assert.equal(kmDist.unitLabel, 'km');

    // Imperial miles with cm stride: floor(10000 * 70 * 6.21371192e-4) = floor(434.9598344) = 434 centi-miles = 4.34 mi
    assert.equal(computeCentiMiles(10_000, metricProfile), 434);
    const miFromCm = computeDistance(10_000, metricProfile, DISTANCE_UNITS.MILE);
    assert.deepEqual(miFromCm, { rawValue: 4.34, formatted: '4.34', unitLabel: 'mi' });

    // Imperial miles with inch stride: floor(10000 * 28 * 1.57828283e-3) = floor(441.9191924) = 441 centi-miles = 4.41 mi
    assert.equal(computeCentiMiles(10_000, imperialProfile), 441);
    const miFromIn = computeDistance(10_000, imperialProfile, DISTANCE_UNITS.MILE);
    assert.deepEqual(miFromIn, { rawValue: 4.41, formatted: '4.41', unitLabel: 'mi' });
  });

  it('evaluates exact 5x2 age/sex factor table', () => {
    const cases = [
      [18, SEX.MALE, 1.00], [29, SEX.MALE, 1.00],
      [30, SEX.MALE, 0.96], [39, SEX.MALE, 0.96],
      [40, SEX.MALE, 0.94], [49, SEX.MALE, 0.94],
      [50, SEX.MALE, 0.92], [59, SEX.MALE, 0.92],
      [60, SEX.MALE, 0.91], [85, SEX.MALE, 0.91],
      [25, SEX.FEMALE, 0.95], [29, SEX.FEMALE, 0.95],
      [30, SEX.FEMALE, 0.87], [39, SEX.FEMALE, 0.87],
      [40, SEX.FEMALE, 0.85], [49, SEX.FEMALE, 0.85],
      [50, SEX.FEMALE, 0.84], [59, SEX.FEMALE, 0.84],
      [60, SEX.FEMALE, 0.84], [75, SEX.FEMALE, 0.84],
    ];
    for (const [age, sex, expected] of cases) {
      assert.equal(ageSexFactor(age, sex), expected, `age=${age}, sex=${sex}`);
    }
  });

  it('evaluates all 6 MET speed tiers including exact boundary points', () => {
    assert.equal(metForSpeedMetersPerHour(0), 2.5);
    assert.equal(metForSpeedMetersPerHour(3200), 2.5);
    assert.equal(metForSpeedMetersPerHour(3200.1), 3.0);
    assert.equal(metForSpeedMetersPerHour(4000), 3.0);
    assert.equal(metForSpeedMetersPerHour(4001), 3.3);
    assert.equal(metForSpeedMetersPerHour(4800), 3.3);
    assert.equal(metForSpeedMetersPerHour(4801), 3.8);
    assert.equal(metForSpeedMetersPerHour(5600), 3.8);
    assert.equal(metForSpeedMetersPerHour(5601), 5.0);
    assert.equal(metForSpeedMetersPerHour(6400), 5.0);
    assert.equal(metForSpeedMetersPerHour(6401), 8.0);
  });

  it('performs deterministic HALF_UP rounding on tricky floating-point ties', () => {
    assert.equal(roundHalfUp(1.005, 2), 1.01);
    assert.equal(roundHalfUp(35.855, 2), 35.86);
    assert.equal(roundHalfUp(0.15, 1), 0.2);
    assert.equal(roundHalfUp(2.5, 0), 3);
    assert.equal(roundHalfUp(3.5, 0), 4);
    assert.equal(roundHalfUp(1.0049, 2), 1.00);
    assert.equal(roundHalfUp(-1.25, 1), -1.3);
    assert.equal(roundHalfUp(0, 1), 0);
  });

  it('computes calories across all 6 MET tiers, age/sex brackets, and zero-duration fallback', () => {
    // 1 hour duration, stepLength = 100cm so meters === steps, weight = 70kg, age 25 male (F = 1.00)
    const unitStrideMale = { age: 25, sex: SEX.MALE, weight: 70, weightUnit: 0, stepLength: 100, stepLengthUnit: 0 };
    const oneHour = 3_600_000;

    // Tier 1: 3000 m/h -> MET 2.5 -> 70 * 1.05 * 2.5 * 1 * 1.0 = 183.75 -> HALF_UP 183.8
    assert.equal(computeCaloriesKcalRaw(3000, oneHour, unitStrideMale), 183.75);
    assert.equal(computeCaloriesKcal(3000, oneHour, unitStrideMale), 183.8);

    // Tier 2: 4000 m/h -> MET 3.0 -> 70 * 1.05 * 3.0 = 220.5
    assert.equal(computeCaloriesKcal(4000, oneHour, unitStrideMale), 220.5);

    // Tier 3: 4500 m/h -> MET 3.3 -> 70 * 1.05 * 3.3 = 242.55 -> HALF_UP 242.6
    assert.equal(computeCaloriesKcal(4500, oneHour, unitStrideMale), 242.6);

    // Tier 4: 5200 m/h -> MET 3.8 -> 70 * 1.05 * 3.8 = 279.3
    assert.equal(computeCaloriesKcal(5200, oneHour, unitStrideMale), 279.3);

    // Tier 5: 6000 m/h -> MET 5.0 -> 70 * 1.05 * 5.0 = 367.5
    assert.equal(computeCaloriesKcal(6000, oneHour, unitStrideMale), 367.5);

    // Tier 6: 7000 m/h -> MET 8.0 -> 70 * 1.05 * 8.0 = 588.0
    assert.equal(computeCaloriesKcal(7000, oneHour, unitStrideMale), 588.0);

    // Zero-duration fallback: (70 * 1.05 * 3.2 * 6000 / 6000) * 0.96 = 225.792 -> 225.8
    assert.equal(computeCaloriesKcal(6000, 0, metricProfile), 225.8);

    // Imperial female age 35 (weightKg = 69, F = 0.87), zero duration, 6000 steps:
    // 69 * 1.05 * 3.2 * 0.87 = 201.69984 -> 201.7
    assert.equal(computeCaloriesKcal(6000, 0, imperialProfile), 201.7);

    // Zero steps -> 0 kcal
    assert.equal(computeCaloriesKcal(0, 0, metricProfile), 0);
  });

  it('computes speed (km/h & mph), HH:MM:SS duration, summary object, and 4-tier inferMsPerStep', () => {
    // Zero-duration guard
    assert.deepEqual(computeSpeed(5000, 0, metricProfile, DISTANCE_UNITS.KILOMETER), {
      rawValue: 0,
      formatted: '0.0',
      unitLabel: 'km/h',
    });
    assert.deepEqual(computeSpeed(5000, 0, imperialProfile, DISTANCE_UNITS.MILE), {
      rawValue: 0,
      formatted: '0.0',
      unitLabel: 'mph',
    });

    // 7000 m in 1.5 h = 4.6667 km/h -> 4.7 km/h
    const kmh = computeSpeed(10_000, 5_400_000, metricProfile, DISTANCE_UNITS.KILOMETER);
    assert.deepEqual(kmh, { rawValue: 4.7, formatted: '4.7', unitLabel: 'km/h' });

    // 10000 steps, 28 in -> 441 centi-miles = 4.41 mi in 1 h = 4.41 mph -> 4.4 mph
    const mph = computeSpeed(10_000, 3_600_000, imperialProfile, DISTANCE_UNITS.MILE);
    assert.deepEqual(mph, { rawValue: 4.4, formatted: '4.4', unitLabel: 'mph' });

    // Duration formatting
    assert.equal(formatDurationHMS(0), '00:00:00');
    assert.equal(formatDurationHMS(5_049_999), '01:24:09');
    assert.equal(formatDurationHMS(367_205_000), '102:00:05');

    // Combined summary
    const summary = computeSummaryMetrics(10_000, 5_400_000, metricProfile, DISTANCE_UNITS.KILOMETER);
    assert.equal(summary.steps.formatted, '10,000');
    assert.equal(summary.distance.formatted, '7.00');
    assert.equal(summary.duration.formatted, '01:30:00');
    assert.equal(summary.speed.formatted, '4.7');
    assert.equal(summary.calories.unitLabel, 'kcal');

    // 4-tier inferMsPerStep fallback chain
    assert.equal(inferMsPerStep({ hourSteps: 100, hourDurationMs: 55_000, daySteps: 1000, dayDurationMs: 700_000 }), 550);
    assert.equal(inferMsPerStep({ hourSteps: 0, hourDurationMs: 0, daySteps: 1000, dayDurationMs: 700_000 }), 700);
    assert.equal(inferMsPerStep({ daySteps: 0, dayDurationMs: 0, monthSteps: 5000, monthDurationMs: 3_250_000 }), 650);
    assert.equal(inferMsPerStep({}), 600);
  });
});
