import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DISTANCE_UNITS,
  FIRST_DAY_OF_WEEK,
  defaultSettings,
} from '../public/shared/pedometer-settings.js';
import {
  METRIC_INDEX,
  buildDailyBarSeries,
  buildDayCumulativeSeries,
  emptyHourlyArray,
  monthRangeForDate,
  weekRangeForDate,
} from '../public/shared/pedometer-calendar.js';
import {
  getMetricMeta,
  niceYAxis,
  prepareChartGeometry,
  preparePrecisionChartGeometry,
} from '../public/js/charts.js';
import {
  buildOfflineSvgRouteMarkup,
  computeScrubberReadout,
  projectRouteToSvg,
  renderMiniRouteSvgMarkup,
} from '../public/js/walk-map.js';
import { encodePolyline } from '../public/shared/pedometer-geo.js';

const profile = defaultSettings('de-DE').pedometerProfile; // 30M, 70kg, 70cm

describe('Chart Geometry & Metric Formatters (SPEC §7.2)', () => {
  it('prepares Day cumulative line geometry with 25 points, future mask, and 0/6/12/18/24 ticks', () => {
    const hourlySteps = emptyHourlyArray();
    const hourlyDurationMs = emptyHourlyArray();
    hourlySteps[7] = 1200;
    hourlyDurationMs[7] = 720_000;
    hourlySteps[10] = 2800;
    hourlyDurationMs[10] = 1_680_000;

    const points = buildDayCumulativeSeries(
      { hourlySteps, hourlyDurationMs },
      profile,
      DISTANCE_UNITS.KILOMETER,
      METRIC_INDEX.STEPS,
      12,
    );

    const geom = prepareChartGeometry({
      mode: 'day',
      points,
      metricIndex: METRIC_INDEX.STEPS,
      distanceUnit: DISTANCE_UNITS.KILOMETER,
      width: 600,
      height: 230,
      selectedIndex: 11,
    });

    assert.equal(geom.points.length, 25);
    assert.equal(geom.plottedCount, 13); // hours 0..12 inclusive
    assert.deepEqual(geom.xTicks.map((t) => t.hour), [0, 6, 12, 18, 24]);
    assert.equal(geom.points[0].value, 0);
    assert.equal(geom.points[8].value, 1200);
    assert.equal(geom.points[11].value, 4000);
    assert.equal(geom.points[12].selectable, true);
    assert.equal(geom.points[13].isFuture, true);
    assert.equal(geom.points[13].selectable, false);
    assert.ok(geom.linePath.startsWith('M'));
    assert.ok(geom.areaPath.endsWith('Z'));
    assert.equal(geom.selectedIndex, 11);
    assert.ok(geom.tooltip);
    assert.equal(geom.tooltip.titleText, '11:00');
    assert.equal(geom.tooltip.valueText, '4,000 steps');

    // Selecting a future hour is ignored
    const futureSel = prepareChartGeometry({
      mode: 'day',
      points,
      metricIndex: METRIC_INDEX.STEPS,
      width: 600,
      height: 230,
      selectedIndex: 18,
    });
    assert.equal(futureSel.selectedIndex, null);
    assert.equal(futureSel.tooltip, null);
  });

  it('clamps tooltips safely inside left and right plot edges for Day and Bar charts', () => {
    const hourlySteps = emptyHourlyArray();
    hourlySteps[0] = 500;
    hourlySteps[23] = 9500;
    const points = buildDayCumulativeSeries({ hourlySteps }, profile, DISTANCE_UNITS.KILOMETER, METRIC_INDEX.STEPS, 24);

    const leftGeom = prepareChartGeometry({
      mode: 'day',
      points,
      width: 360,
      height: 220,
      selectedIndex: 0,
    });
    assert.ok(leftGeom.tooltip);
    assert.ok(leftGeom.tooltip.x >= leftGeom.pad.l);
    assert.ok(leftGeom.tooltip.x + leftGeom.tooltip.width <= leftGeom.width - leftGeom.pad.r);
    assert.equal(leftGeom.tooltip.align, 'left');

    const rightGeom = prepareChartGeometry({
      mode: 'day',
      points,
      width: 360,
      height: 220,
      selectedIndex: 24,
    });
    assert.ok(rightGeom.tooltip);
    assert.ok(rightGeom.tooltip.x >= rightGeom.pad.l);
    assert.ok(rightGeom.tooltip.x + rightGeom.tooltip.width <= rightGeom.width - rightGeom.pad.r + 0.01);
    assert.equal(rightGeom.tooltip.align, 'right');
    assert.ok(rightGeom.tooltip.y >= 4);
  });

  it('prepares Week bar chart with 7 bars, exact 0.2 * barWidth gap, and future selection guard', () => {
    const weekKeys = weekRangeForDate('2026-12-10', FIRST_DAY_OF_WEEK.SUNDAY); // Dec 6 .. Dec 12
    assert.equal(weekKeys.length, 7);

    const entries = {
      '2026-12-06': { steps: 5000, activeDurationMs: 3_000_000 },
      '2026-12-09': { steps: 8200, activeDurationMs: 4_920_000 },
      '2026-12-12': { steps: 1500, activeDurationMs: 900_000 }, // future date with data
    };
    const bars = buildDailyBarSeries(
      weekKeys,
      entries,
      profile,
      DISTANCE_UNITS.KILOMETER,
      METRIC_INDEX.STEPS,
      '2026-12-10', // today
    );

    const geom = prepareChartGeometry({
      mode: 'week',
      bars,
      metricIndex: METRIC_INDEX.STEPS,
      width: 560,
      height: 230,
      selectedIndex: 3, // Dec 9
    });

    assert.equal(geom.bars.length, 7);
    assert.ok(Math.abs(geom.barGap - 0.2 * geom.barWidth) < 1e-9);
    for (let i = 0; i < geom.bars.length - 1; i += 1) {
      const actualGap = geom.bars[i + 1].x - (geom.bars[i].x + geom.bars[i].width);
      assert.ok(Math.abs(actualGap - 0.2 * geom.barWidth) < 1e-6);
    }

    // Dec 11 is future with 0 data -> not selectable
    assert.equal(geom.bars[5].isFuture, true);
    assert.equal(geom.bars[5].selectable, false);
    // Dec 12 is future WITH data -> selectable per SPEC §7.2
    assert.equal(geom.bars[6].isFuture, true);
    assert.equal(geom.bars[6].selectable, true);

    assert.equal(geom.selectedIndex, 3);
    assert.equal(geom.tooltip.valueText, '8,200 steps');

    // Selecting empty future bar Dec 11 returns no tooltip
    const blocked = prepareChartGeometry({
      mode: 'week',
      bars,
      width: 560,
      height: 230,
      selectedIndex: 5,
    });
    assert.equal(blocked.selectedIndex, null);
    assert.equal(blocked.tooltip, null);
  });

  it('prepares Month bar charts for 28, 29, and 31-day months with smart narrow-viewport label stride', () => {
    for (const [sampleDate, expectedLen] of [['2026-02-15', 28], ['2024-02-15', 29], ['2026-12-15', 31]]) {
      const monthKeys = monthRangeForDate(sampleDate);
      assert.equal(monthKeys.length, expectedLen);
      const bars = buildDailyBarSeries(monthKeys, {}, profile, DISTANCE_UNITS.KILOMETER, METRIC_INDEX.STEPS, sampleDate);

      const geom = prepareChartGeometry({
        mode: 'month',
        bars,
        width: 320,
        height: 220,
        selectedIndex: 0,
      });

      assert.equal(geom.bars.length, expectedLen);
      assert.ok(Math.abs(geom.barGap - 0.2 * geom.barWidth) < 1e-9);
      assert.ok(geom.labelStride >= 2, `Expected labelStride >= 2 on 320px width, got ${geom.labelStride}`);
      const labeledCount = geom.bars.filter((b) => b.xLabel !== '').length;
      assert.ok(labeledCount >= 5 && labeledCount <= 16);
      assert.ok(geom.tooltip.x >= geom.pad.l);
    }
  });

  it('formats Y-axis ticks and tooltips correctly for all 5 metrics and distance units', () => {
    const stepsMeta = getMetricMeta(METRIC_INDEX.STEPS, DISTANCE_UNITS.KILOMETER);
    assert.equal(stepsMeta.formatAxis(2500), '2.5k');
    assert.equal(stepsMeta.formatTooltip({ value: 8420, formatted: '8,420' }), '8,420 steps');

    const calMeta = getMetricMeta(METRIC_INDEX.CALORIES, DISTANCE_UNITS.KILOMETER);
    assert.equal(calMeta.formatAxis(400), '400');
    assert.equal(calMeta.formatTooltip({ value: 312.4, formatted: '312.4' }), '312.4 kcal');

    const durMeta = getMetricMeta(METRIC_INDEX.DURATION, DISTANCE_UNITS.KILOMETER);
    assert.equal(durMeta.formatAxis(60), '60m');
    assert.equal(durMeta.formatTooltip({ value: 82.5, formatted: '01:22:30' }), '01:22:30');

    const distM = getMetricMeta(METRIC_INDEX.DISTANCE, DISTANCE_UNITS.METER);
    assert.equal(distM.unitLabel, 'm');
    assert.equal(distM.formatTooltip({ value: 4200, formatted: '4,200' }), '4,200 m');

    const distKm = getMetricMeta(METRIC_INDEX.DISTANCE, DISTANCE_UNITS.KILOMETER);
    assert.equal(distKm.unitLabel, 'km');
    assert.equal(distKm.formatTooltip({ value: 4.2, formatted: '4.20' }), '4.20 km');

    const distMi = getMetricMeta(METRIC_INDEX.DISTANCE, DISTANCE_UNITS.MILE);
    assert.equal(distMi.unitLabel, 'mi');
    assert.equal(distMi.formatTooltip({ value: 2.61, formatted: '2.61' }), '2.61 mi');

    const spdMetric = getMetricMeta(METRIC_INDEX.SPEED, DISTANCE_UNITS.KILOMETER);
    assert.equal(spdMetric.unitLabel, 'km/h');
    assert.equal(spdMetric.formatTooltip({ value: 5.1, formatted: '5.1' }), '5.1 km/h');

    const spdImp = getMetricMeta(METRIC_INDEX.SPEED, DISTANCE_UNITS.MILE);
    assert.equal(spdImp.unitLabel, 'mph');
    assert.equal(spdImp.formatTooltip({ value: 3.2, formatted: '3.2' }), '3.2 mph');

    const scale = niceYAxis(4300, 4);
    assert.ok(scale.yMax >= 4300);
    assert.equal(scale.ticks[0], 0);
  });

  it('prepares 15m (96-bin) and 1m (1440-bin) Day precision geometry with edge-clamped tooltips and edited bands', () => {
    const buckets = [
      [0, 45, 27_000],        // 00:00 (left edge)
      [510, 120, 60_000],     // 08:30
      [515, 110, 58_000],     // 08:35
      [1439, 80, 48_000],     // 23:59 (right edge)
    ];

    const geom15Left = preparePrecisionChartGeometry({
      buckets,
      binSizeMin: 15,
      profile,
      metricIndex: METRIC_INDEX.STEPS,
      distanceUnit: DISTANCE_UNITS.KILOMETER,
      maxMinute: 1440,
      manuallyAdjustedHours: new Set([8]),
      width: 340,
      height: 220,
      selectedIndex: 0,
    });
    assert.equal(geom15Left.bins.length, 96);
    assert.equal(geom15Left.editedBands.length, 1);
    assert.equal(geom15Left.editedBands[0].hour, 8);
    assert.ok(geom15Left.tooltip);
    assert.ok(geom15Left.tooltip.x >= geom15Left.pad.l);
    assert.ok(geom15Left.tooltip.x + geom15Left.tooltip.width <= geom15Left.width - geom15Left.pad.r + 0.01);
    assert.equal(geom15Left.tooltip.titleText, '00:00–00:15');

    // 08:30..08:45 is bin index 34 (510 / 15 = 34) with 230 combined steps and Edited badge
    const geom15Mid = preparePrecisionChartGeometry({
      buckets,
      binSizeMin: 15,
      profile,
      metricIndex: METRIC_INDEX.STEPS,
      manuallyAdjustedHours: new Set([8]),
      width: 560,
      height: 220,
      selectedIndex: 34,
    });
    assert.equal(geom15Mid.bins[34].steps, 230);
    assert.equal(geom15Mid.bins[34].isManuallyAdjusted, true);
    assert.ok(geom15Mid.tooltip.titleText.includes('Edited'));
    assert.equal(geom15Mid.tooltip.valueText, '230 steps');

    // 1-minute resolution: 1440 bins, right-edge tooltip clamped safely, future minutes blocked
    const geom1mRight = preparePrecisionChartGeometry({
      buckets,
      binSizeMin: 1,
      profile,
      metricIndex: METRIC_INDEX.STEPS,
      maxMinute: 1440,
      width: 340,
      height: 220,
      selectedIndex: 1439,
    });
    assert.equal(geom1mRight.bins.length, 1440);
    assert.equal(geom1mRight.activeBinCount, 4);
    assert.ok(geom1mRight.tooltip);
    assert.ok(geom1mRight.tooltip.x + geom1mRight.tooltip.width <= geom1mRight.width - geom1mRight.pad.r + 0.01);
    assert.equal(geom1mRight.tooltip.align, 'right');
    assert.equal(geom1mRight.tooltip.titleText, '23:59');

    // Selecting a future empty minute returns null tooltip
    const geom1mFuture = preparePrecisionChartGeometry({
      buckets: [[510, 120, 60_000]],
      binSizeMin: 1,
      profile,
      maxMinute: 600,
      width: 500,
      selectedIndex: 700,
    });
    assert.equal(geom1mFuture.bins[700].isFuture, true);
    assert.equal(geom1mFuture.selectedIndex, null);
    assert.equal(geom1mFuture.tooltip, null);
  });

  it('projects GPS routes to offline SVG with scale bar, pause connectors, mini thumbnails, and scrubber readouts', () => {
    const startMs = Date.parse('2026-12-13T08:00:00.000Z');
    const pts = [
      { tsMs: startMs, lat: 37.7726, lon: -122.4602, altM: 72, cumSteps: 0 },
      { tsMs: startMs + 30_000, lat: 37.7726, lon: -122.4590, altM: 73, cumSteps: 55 },
      { tsMs: startMs + 90_000, lat: 37.7720, lon: -122.4580, altM: 75, cumSteps: 55, segmentBreak: true },
      { tsMs: startMs + 120_000, lat: 37.7715, lon: -122.4570, altM: 76, cumSteps: 120 },
    ];

    const proj = projectRouteToSvg(pts, { width: 500, height: 280, pad: 24 });
    assert.equal(proj.projected.length, 4);
    assert.ok(proj.scaleMeters >= 10);
    assert.ok(proj.scalePx >= 24);

    const poly = encodePolyline(pts, 5);
    const miniSvg = renderMiniRouteSvgMarkup(poly, { width: 84, height: 64 });
    assert.ok(miniSvg.includes('<svg'));
    assert.ok(miniSvg.includes('<path'));

    const fullSvg = buildOfflineSvgRouteMarkup(pts, { width: 520, height: 300, scrubberIndex: 1 });
    assert.ok(fullSvg.includes('walk-offline-svg'));
    assert.ok(fullSvg.includes('stroke-dasharray="6 5"')); // pause segmentBreak connector
    assert.ok(fullSvg.includes('data-scrubber-marker'));

    const scrub = computeScrubberReadout(pts, 3, startMs);
    assert.equal(scrub.cumSteps, 120);
    assert.ok(scrub.cumDistanceM > 150);
    assert.ok(scrub.cadenceSpm > 0);
  });
});
