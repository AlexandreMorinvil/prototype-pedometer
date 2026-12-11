import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DISTANCE_UNITS,
  FIRST_DAY_OF_WEEK,
  SEX,
  STEP_LENGTH_UNITS,
  WEIGHT_UNITS,
} from '../public/shared/pedometer-settings.js';

import {
  MAX_BUCKET_DURATION_MS,
  MAX_BUCKET_STEPS,
  METRIC_INDEX,
  addDays,
  applyHourlyStepEdit,
  buildDailyBarSeries,
  buildDayCumulativeSeries,
  dateKeyToInt,
  emptyHourlyArray,
  exportEntriesToCsv,
  fromDateKey,
  intToDateKey,
  isValidDateKey,
  mergeRestoredCsv,
  monthRangeForDate,
  normalizeDayEntry,
  parseCsvWalkData,
  toDateKey,
  weekRangeForDate,
} from '../public/shared/pedometer-calendar.js';

const PROFILE = {
  age: 30,
  sex: SEX.MALE,
  weight: 70,
  weightUnit: WEIGHT_UNITS.KG,
  stepLength: 70,
  stepLengthUnit: STEP_LENGTH_UNITS.CM,
};

describe('pedometer-calendar date helpers & normalization', () => {
  it('converts between Date, YYYY-MM-DD, and YYYYMMDD accurately', () => {
    const dt = fromDateKey('2026-12-12');
    assert.equal(toDateKey(dt), '2026-12-12');
    assert.equal(dateKeyToInt('2026-12-12'), 20261212);
    assert.equal(intToDateKey(20261212), '2026-12-12');
    assert.equal(addDays('2024-02-28', 1), '2024-02-29'); // leap year
    assert.equal(addDays('2026-02-28', 1), '2026-03-01');
    assert.equal(addDays('2026-01-01', -1), '2025-12-31');

    assert.equal(isValidDateKey('2024-02-29'), true);
    assert.equal(isValidDateKey('2026-02-29'), false);
    assert.equal(isValidDateKey('2026-13-01'), false);
    assert.throws(() => intToDateKey(20260230));
  });

  it('applies SPEC §4.2 sanity sweep and recalculates daily sums', () => {
    const hourlySteps = emptyHourlyArray();
    const hourlyDurationMs = emptyHourlyArray();
    hourlySteps[8] = 1200;
    hourlySteps[9] = -50; // corrupt negative -> 0
    hourlySteps[10] = MAX_BUCKET_STEPS + 1; // corrupt overflow -> 0
    hourlyDurationMs[8] = 720_000;
    hourlyDurationMs[9] = -100; // corrupt -> 0
    hourlyDurationMs[10] = MAX_BUCKET_DURATION_MS + 1; // corrupt -> 0

    const norm = normalizeDayEntry({ hourlySteps, hourlyDurationMs, pedometerSource: 'hardware' });
    assert.equal(norm.steps, 1200);
    assert.equal(norm.activeDurationMs, 720_000);
    assert.equal(norm.hourlySteps[9], 0);
    assert.equal(norm.hourlySteps[10], 0);
    assert.equal(norm.hourlyDurationMs[9], 0);
    assert.equal(norm.hourlyDurationMs[10], 0);
    assert.equal(norm.pedometerSource, 'hardware');
  });
});

describe('pedometer-calendar series & ranges', () => {
  it('builds 25-point cumulative Day series with future-hour cap and cumulative avg speed', () => {
    const hourlySteps = emptyHourlyArray();
    const hourlyDurationMs = emptyHourlyArray();
    // Hour 7 (07:00-08:00): 2000 steps in 20 min (1,200,000 ms) -> 1400m in 1/3h = 4.2 km/h
    hourlySteps[7] = 2000;
    hourlyDurationMs[7] = 1_200_000;
    // Hour 12 (12:00-13:00): 4000 steps in 30 min (1,800,000 ms) -> cum 6000 steps (4200m) in 50 min (5/6h) = 5.04 -> 5.0 km/h
    hourlySteps[12] = 4000;
    hourlyDurationMs[12] = 1_800_000;

    const entry = { hourlySteps, hourlyDurationMs };

    const stepsSeries = buildDayCumulativeSeries(entry, PROFILE, DISTANCE_UNITS.KILOMETER, METRIC_INDEX.STEPS, 13);
    assert.equal(stepsSeries.length, 25);
    assert.equal(stepsSeries[0].value, 0);
    assert.equal(stepsSeries[7].value, 0);
    assert.equal(stepsSeries[8].value, 2000);
    assert.equal(stepsSeries[12].value, 2000);
    assert.equal(stepsSeries[13].value, 6000);
    assert.equal(stepsSeries[13].isFuture, false);
    assert.equal(stepsSeries[14].isFuture, true);
    assert.equal(stepsSeries[24].value, 6000);
    assert.equal(stepsSeries[24].label, '24:00');

    const speedSeries = buildDayCumulativeSeries(entry, PROFILE, DISTANCE_UNITS.KILOMETER, METRIC_INDEX.SPEED, 24);
    assert.equal(speedSeries[0].value, 0);
    assert.equal(speedSeries[8].value, 4.2);
    assert.equal(speedSeries[13].value, 5.0);
    assert.equal(speedSeries[24].value, 5.0);

    const durSeries = buildDayCumulativeSeries(entry, PROFILE, DISTANCE_UNITS.KILOMETER, METRIC_INDEX.DURATION, 24);
    assert.equal(durSeries[8].value, 20);
    assert.equal(durSeries[8].formatted, '00:20:00');
    assert.equal(durSeries[24].value, 50);
    assert.equal(durSeries[24].formatted, '00:50:00');
  });

  it('computes week ranges for Sunday, Monday, Saturday and month ranges including leap years', () => {
    // 2026-12-12 is Saturday
    const sunWeek = weekRangeForDate('2026-12-12', FIRST_DAY_OF_WEEK.SUNDAY);
    assert.equal(sunWeek.length, 7);
    assert.equal(sunWeek[0], '2026-12-06');
    assert.equal(sunWeek[6], '2026-12-12');

    const monWeek = weekRangeForDate('2026-12-12', FIRST_DAY_OF_WEEK.MONDAY);
    assert.equal(monWeek[0], '2026-12-07');
    assert.equal(monWeek[6], '2026-12-13');

    const satWeek = weekRangeForDate('2026-12-12', FIRST_DAY_OF_WEEK.SATURDAY);
    assert.equal(satWeek[0], '2026-12-12');
    assert.equal(satWeek[6], '2026-12-18');

    const febLeap = monthRangeForDate('2024-02-15');
    assert.equal(febLeap.length, 29);
    assert.equal(febLeap[0], '2024-02-01');
    assert.equal(febLeap[28], '2024-02-29');

    const febCommon = monthRangeForDate('2026-02-10');
    assert.equal(febCommon.length, 28);

    const dec = monthRangeForDate('2026-12-01');
    assert.equal(dec.length, 31);
    assert.equal(dec[30], '2026-12-31');

    const bars = buildDailyBarSeries(
      monWeek,
      { '2026-12-10': { steps: 3500, activeDurationMs: 2_100_000 } },
      PROFILE,
      DISTANCE_UNITS.KILOMETER,
      METRIC_INDEX.STEPS,
      '2026-12-12',
    );
    assert.equal(bars.length, 7);
    assert.equal(bars[3].dateKey, '2026-12-10');
    assert.equal(bars[3].value, 3500);
    assert.equal(bars[5].isFuture, false); // 2026-12-12
    assert.equal(bars[6].isFuture, true);  // 2026-12-13
  });
});

describe('pedometer-calendar manual 24-hour edit engine (SPEC §7.3)', () => {
  it('preserves proportional ms/step on modified non-zero hours and uses fallback chain on zero->non-zero hours', () => {
    const existingSteps = emptyHourlyArray();
    const existingDur = emptyHourlyArray();
    existingSteps[8] = 1000;
    existingDur[8] = 500_000; // 500 ms/step
    existingSteps[9] = 2000;
    existingDur[9] = 1_400_000; // 700 ms/step -> day total: 3000 steps, 1,900,000 ms (633.333 ms/step)

    const nextSteps = [...existingSteps];
    nextSteps[8] = 1500; // modified non-zero -> 500 * 1500 = 750,000 ms
    // hour 9 unchanged -> stays 1,400,000 ms
    nextSteps[10] = 300; // previously 0 -> day avg (1,900,000 / 3000) * 300 = 190,000 ms

    const res = applyHourlyStepEdit({
      dateKey: '2026-12-10',
      todayKey: '2026-12-12',
      newHourlySteps: nextSteps,
      existingEntry: { hourlySteps: existingSteps, hourlyDurationMs: existingDur },
    });

    assert.equal(res.deleted, false);
    assert.equal(res.entry.hourlyDurationMs[8], 750_000);
    assert.equal(res.entry.hourlyDurationMs[9], 1_400_000);
    assert.equal(res.entry.hourlyDurationMs[10], 190_000);
    assert.equal(res.entry.steps, 3800);
    assert.equal(res.entry.activeDurationMs, 2_340_000);
  });

  it('uses month average and 600 ms/step fallbacks when day has no prior data', () => {
    const newSteps = emptyHourlyArray();
    newSteps[14] = 1000;

    const withMonth = applyHourlyStepEdit({
      dateKey: '2026-12-11',
      todayKey: '2026-12-12',
      newHourlySteps: newSteps,
      existingEntry: null,
      monthStats: { steps: 10_000, activeDurationMs: 6_500_000 }, // 650 ms/step
    });
    assert.equal(withMonth.entry.hourlyDurationMs[14], 650_000);

    const noHistory = applyHourlyStepEdit({
      dateKey: '2026-12-11',
      todayKey: '2026-12-12',
      newHourlySteps: newSteps,
      existingEntry: null,
      monthStats: null,
    });
    assert.equal(noHistory.entry.hourlyDurationMs[14], 600_000);
  });

  it('deletes past all-zero days while preserving today empty day', () => {
    const zeros = emptyHourlyArray();

    const pastCleared = applyHourlyStepEdit({
      dateKey: '2026-12-10',
      todayKey: '2026-12-12',
      newHourlySteps: zeros,
      existingEntry: { hourlySteps: [100, ...zeros.slice(1)], hourlyDurationMs: [60_000, ...zeros.slice(1)] },
    });
    assert.deepEqual(pastCleared, { deleted: true, entry: null });

    const todayCleared = applyHourlyStepEdit({
      dateKey: '2026-12-12',
      todayKey: '2026-12-12',
      newHourlySteps: zeros,
      existingEntry: { hourlySteps: [100, ...zeros.slice(1)], hourlyDurationMs: [60_000, ...zeros.slice(1)] },
    });
    assert.equal(todayCleared.deleted, false);
    assert.equal(todayCleared.entry.steps, 0);
    assert.equal(todayCleared.entry.activeDurationMs, 0);
  });
});

describe('pedometer-calendar CSV export, import & additive merge (SPEC §5.3)', () => {
  it('round-trips 49-col CSV, skips empty past days, tolerates 73-col legacy rows, and merges additively', () => {
    const day1Steps = emptyHourlyArray();
    const day1Dur = emptyHourlyArray();
    day1Steps[8] = 2500;
    day1Dur[8] = 1_500_000;

    const day2Steps = emptyHourlyArray();
    const day2Dur = emptyHourlyArray();
    day2Steps[17] = 4000;
    day2Dur[17] = 2_400_000;

    const entries = {
      '2026-12-10': normalizeDayEntry({ hourlySteps: day1Steps, hourlyDurationMs: day1Dur }),
      '2026-12-11': normalizeDayEntry({ hourlySteps: emptyHourlyArray(), hourlyDurationMs: emptyHourlyArray() }), // empty past day
      '2026-12-12': normalizeDayEntry({ hourlySteps: day2Steps, hourlyDurationMs: day2Dur }),
    };

    const csv = exportEntriesToCsv(entries);
    const lines = csv.split('\n');
    assert.equal(lines.length, 2); // 2026-12-11 skipped
    assert.equal(lines[0].split(',').length, 49);
    assert.ok(lines[0].startsWith('20261210,'));
    assert.ok(lines[1].startsWith('20261212,'));

    // Add a legacy 73-column row + a corrupt row with negative/overflow values + malformed garbage lines
    const legacyRow = [
      20261209,
      ...Array.from({ length: 24 }, (_, i) => (i === 7 ? 1500 : 0)),
      ...Array.from({ length: 24 }, (_, i) => (i === 7 ? 900_000 : 0)),
      ...new Array(24).fill(99), // ignored trailing legacy columns
    ].join(',');
    const corruptRow = [
      20261208,
      ...Array.from({ length: 24 }, (_, i) => (i === 6 ? 500 : i === 7 ? -10 : i === 8 ? MAX_BUCKET_STEPS + 5 : 0)),
      ...Array.from({ length: 24 }, (_, i) => (i === 6 ? 300_000 : i === 7 ? MAX_BUCKET_DURATION_MS + 5 : 0)),
    ].join(',');

    const combinedCsv = [
      '',
      'not,a,valid,row',
      '20260230,' + new Array(48).fill(0).join(','), // invalid calendar date
      legacyRow,
      corruptRow,
      csv,
    ].join('\n');

    const parsed = parseCsvWalkData(combinedCsv);
    assert.equal(parsed.length, 4);
    assert.deepEqual(parsed.map((r) => r.dateKey), ['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-12']);
    assert.equal(parsed[0].entry.steps, 500);
    assert.equal(parsed[0].entry.activeDurationMs, 300_000);
    assert.equal(parsed[1].entry.steps, 1500);
    assert.equal(parsed[2].entry.steps, 2500);
    assert.equal(parsed[3].entry.steps, 4000);

    // Non-destructive additive merge: local 2026-12-10 has 9999 steps and MUST stay untouched
    const localDay10 = normalizeDayEntry({
      hourlySteps: [9999, ...new Array(23).fill(0)],
      hourlyDurationMs: [5_000_000, ...new Array(23).fill(0)],
    });
    const merged = mergeRestoredCsv({ '2026-12-10': localDay10 }, parsed);
    assert.deepEqual(merged.skippedDates, ['2026-12-10']);
    assert.deepEqual(merged.addedDates, ['2026-12-08', '2026-12-09', '2026-12-12']);
    assert.equal(merged.mergedEntries['2026-12-10'].steps, 9999);
    assert.equal(merged.mergedEntries['2026-12-09'].steps, 1500);
  });
});
