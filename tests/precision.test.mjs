import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_MINUTE_DURATION_MS,
  MAX_MINUTE_STEPS,
  aggregateMinuteBins,
  extractWalkingBouts,
  mergeMinuteBuckets,
  reconcileHourlyWithMinutes,
  rollupMinutesToHourly,
  sanitizeMinuteBuckets,
} from '../public/shared/pedometer-precision.js';

describe('pedometer-precision', () => {
  it('sanitizes, merges duplicate minutes, drops zero/invalid entries, clamps caps, and sorts ascending', () => {
    const raw = [
      [500, 80, 45_000],
      [492, 60, 35_000],
      [492, 52, 30_000], // duplicate minute -> merged: 112 steps, 65_000 clamped to 60_000
      [493, 0, 10_000], // zero steps -> dropped
      [494, -15, 10_000], // negative steps -> dropped
      [1440, 50, 30_000], // out-of-range minute -> dropped
      [-1, 50, 30_000], // negative minute -> dropped
      [10.5, 50, 30_000], // non-integer minute -> dropped
      [600, 999, 90_000], // exceeds per-minute sanity caps -> clamped
      { minute: 495, steps: 45, durationMs: 25_000 }, // object form accepted
    ];

    const clean = sanitizeMinuteBuckets(raw);
    assert.deepEqual(clean, [
      [492, 112, MAX_MINUTE_DURATION_MS],
      [495, 45, 25_000],
      [500, 80, 45_000],
      [600, MAX_MINUTE_STEPS, MAX_MINUTE_DURATION_MS],
    ]);
  });

  it('performs commutative, idempotent union-max merge across devices', () => {
    const phone = [[480, 90, 50_000], [481, 110, 60_000]];
    const desktop = [[481, 95, 55_000], [720, 120, 60_000]];

    const ab = mergeMinuteBuckets(phone, desktop);
    const ba = mergeMinuteBuckets(desktop, phone);
    assert.deepEqual(ab, [
      [480, 90, 50_000],
      [481, 110, 60_000],
      [720, 120, 60_000],
    ]);
    assert.deepEqual(ab, ba);
    assert.deepEqual(mergeMinuteBuckets(ab, ab), ab);
  });

  it('rolls sparse 1-minute buckets up into exact 24-hour sums', () => {
    const buckets = [
      [480, 100, 55_000], // hour 8
      [485, 120, 60_000], // hour 8
      [539, 80, 45_000], // hour 8 (08:59)
      [540, 95, 50_000], // hour 9 (09:00)
      [1439, 40, 22_000], // hour 23 (23:59)
    ];

    const { hourlySteps, hourlyDurationMs } = rollupMinutesToHourly(buckets);
    assert.equal(hourlySteps.length, 24);
    assert.equal(hourlyDurationMs.length, 24);
    assert.equal(hourlySteps[8], 300);
    assert.equal(hourlyDurationMs[8], 160_000);
    assert.equal(hourlySteps[9], 95);
    assert.equal(hourlyDurationMs[9], 50_000);
    assert.equal(hourlySteps[23], 40);
    assert.equal(hourlyDurationMs[23], 22_000);
    assert.equal(hourlySteps[0], 0);
  });

  it('reconciles manual 24-hour edits without mutating raw sensor minutes', () => {
    const sensorBuckets = [
      [480, 100, 55_000], // hour 8: 250 steps total
      [481, 150, 60_000],
      [540, 120, 60_000], // hour 9: 120 steps total
      [600, 90, 50_000], // hour 10: 90 steps total
    ];
    const snapshotBefore = JSON.stringify(sensorBuckets);

    const hourlySteps = new Array(24).fill(0);
    const hourlyDurationMs = new Array(24).fill(0);
    // Hour 8: untouched (matches sensor 250)
    hourlySteps[8] = 250;
    hourlyDurationMs[8] = 115_000;
    // Hour 9: manually edited upward (120 -> 300)
    hourlySteps[9] = 300;
    hourlyDurationMs[9] = 180_000;
    // Hour 10: manually cleared (90 -> 0)
    hourlySteps[10] = 0;
    hourlyDurationMs[10] = 0;
    // Hour 14: manually added on an hour with zero sensor minutes (0 -> 600)
    hourlySteps[14] = 600;
    hourlyDurationMs[14] = 360_000;

    const { effectiveBuckets, manuallyAdjustedHours } = reconcileHourlyWithMinutes(
      { hourlySteps, hourlyDurationMs },
      sensorBuckets,
    );

    // Original sensor buckets were never mutated
    assert.equal(JSON.stringify(sensorBuckets), snapshotBefore);

    // Adjusted hours detected accurately
    assert.deepEqual(Array.from(manuallyAdjustedHours).sort((a, b) => a - b), [9, 10, 14]);
    assert.equal(manuallyAdjustedHours.has(8), false);

    // Effective buckets roll up identically to the manual hourly entry
    const rolledEffective = rollupMinutesToHourly(effectiveBuckets);
    assert.equal(rolledEffective.hourlySteps[8], 250);
    assert.equal(rolledEffective.hourlySteps[9], 300);
    assert.equal(rolledEffective.hourlySteps[10], 0);
    assert.equal(rolledEffective.hourlySteps[14], 600);
  });

  it('aggregates minute buckets into 1m, 5m, 15m, and 60m bins (per-bin & cumulative)', () => {
    const buckets = [
      [0, 50, 30_000],
      [4, 60, 35_000],
      [15, 100, 55_000],
      [1439, 40, 25_000],
    ];

    const bins5 = aggregateMinuteBins(buckets, 5);
    assert.equal(bins5.length, 288);
    assert.equal(bins5[0].label, '00:00');
    assert.equal(bins5[0].steps, 110); // min 0 + min 4
    assert.equal(bins5[3].label, '00:15');
    assert.equal(bins5[3].steps, 100);
    assert.equal(bins5[287].steps, 40);
    assert.equal(bins5[287].cumSteps, 250);

    const bins15Cum = aggregateMinuteBins(buckets, 15, { cumulative: true });
    assert.equal(bins15Cum.length, 96);
    assert.equal(bins15Cum[0].value, 110);
    assert.equal(bins15Cum[1].value, 210);
    assert.equal(bins15Cum[95].value, 250);

    assert.equal(aggregateMinuteBins(buckets, 1).length, 1440);
    assert.equal(aggregateMinuteBins(buckets, 60).length, 24);
    assert.throws(() => aggregateMinuteBins(buckets, 10), /Invalid binSizeMin/);
  });

  it('extracts walking bouts respecting maxGapMinutes and minSteps thresholds', () => {
    const buckets = [
      // Bout 1: 08:00..08:04 with a 2-minute empty gap (481, 482) bridged -> 280 steps
      [480, 100, 55_000],
      [483, 110, 60_000],
      [484, 70, 35_000],
      // Noise: 3 empty minutes after 484 (485, 486, 487), then 20 steps at 488 -> filtered out (< 30)
      [488, 20, 15_000],
      // Bout 2: 18:00..18:02 contiguous -> 330 steps over 3 min = 110 spm
      [1080, 110, 60_000],
      [1081, 110, 60_000],
      [1082, 110, 60_000],
    ];

    const bouts = extractWalkingBouts(buckets, { minSteps: 30, maxGapMinutes: 2 });
    assert.equal(bouts.length, 2);

    assert.deepEqual(bouts[0], {
      startMinute: 480,
      endMinute: 484,
      steps: 280,
      durationMs: 150_000,
      avgCadenceSpm: 112,
    });

    assert.deepEqual(bouts[1], {
      startMinute: 1080,
      endMinute: 1082,
      steps: 330,
      durationMs: 180_000,
      avgCadenceSpm: 110,
    });
  });
});
