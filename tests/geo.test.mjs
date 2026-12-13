import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildWalkGpxXml,
  computeBoundingBox,
  computeElevationGainMeters,
  computeSegmentCadenceColors,
  computeTrackDistanceMeters,
  computeWalkSplits,
  decodeCompactTrack,
  decodePolyline,
  encodeCompactTrack,
  encodePolyline,
  haversineMeters,
  simplifyDouglasPeucker,
} from '../public/shared/pedometer-geo.js';

describe('pedometer-geo', () => {
  it('computes accurate Haversine reference distances and respects pause segment breaks', () => {
    // 1 degree of latitude on WGS84 mean sphere (6,371,000 m) = ~111,194.9 m
    const oneDegLat = haversineMeters(0, 0, 1, 0);
    assert.ok(Math.abs(oneDegLat - 111_194.9) < 1.0, `Expected ~111194.9m, got ${oneDegLat}`);

    // NYC (40.7128, -74.0060) to London (51.5074, -0.1278) ≈ 5,570.2 km
    const nycLon = haversineMeters(40.7128, -74.006, 51.5074, -0.1278);
    assert.ok(Math.abs(nycLon - 5_570_222) < 2000, `Expected ~5570.2km, got ${nycLon}`);

    assert.equal(haversineMeters(37.7749, -122.4194, 37.7749, -122.4194), 0);

    // Pause break must NOT count transit jump between point 1 and point 2
    const trackWithPause = [
      { lat: 0.0, lon: 0.0 },
      { lat: 0.001, lon: 0.0 }, // ~111.19 m
      { lat: 0.05, lon: 0.0, segmentBreak: true }, // huge bus jump while paused -> ignored
      { lat: 0.051, lon: 0.0 }, // ~111.19 m
    ];
    const dist = computeTrackDistanceMeters(trackWithPause);
    assert.ok(Math.abs(dist - 222.39) < 0.5, `Expected ~222.39m, got ${dist}`);
  });

  it('encodes and decodes Google Encoded Polylines matching reference vectors', () => {
    const googleExample = [
      { lat: 38.5, lon: -120.2 },
      { lat: 40.7, lon: -120.95 },
      { lat: 43.252, lon: -126.453 },
    ];
    const encoded = encodePolyline(googleExample, 5);
    assert.equal(encoded, '_p~iF~ps|U_ulLnnqC_mqNvxq`@');

    const decoded = decodePolyline(encoded, 5);
    assert.equal(decoded.length, 3);
    for (let i = 0; i < googleExample.length; i += 1) {
      assert.ok(Math.abs(decoded[i].lat - googleExample[i].lat) < 1e-5);
      assert.ok(Math.abs(decoded[i].lon - googleExample[i].lon) < 1e-5);
    }

    assert.equal(encodePolyline([]), '');
    assert.deepEqual(decodePolyline(''), []);
  });

  it('simplifies tracks with Douglas-Peucker while preserving corners and pause boundaries', () => {
    // Straight line north (~500m) with tiny 0.5m wobble, then 90-degree turn east (~200m)
    const pts = [];
    for (let i = 0; i <= 20; i += 1) {
      pts.push({
        lat: 37.77 + i * 0.00022,
        lon: -122.42 + (i % 2 === 0 ? 0 : 0.000004), // ~0.35m wobble < 2.5m epsilon
      });
    }
    const cornerIdx = pts.length - 1;
    for (let j = 1; j <= 10; j += 1) {
      pts.push({
        lat: pts[cornerIdx].lat,
        lon: pts[cornerIdx].lon + j * 0.00022,
      });
    }

    const simplified = simplifyDouglasPeucker(pts, 2.5);
    assert.equal(simplified.length, 3, 'Should reduce noisy L-shape to start, corner, end');
    assert.deepEqual(simplified[0], pts[0]);
    assert.deepEqual(simplified[1], pts[cornerIdx]);
    assert.deepEqual(simplified[2], pts[pts.length - 1]);

    // Bounding box check
    const bbox = computeBoundingBox(pts);
    assert.equal(bbox.minLat, pts[0].lat);
    assert.equal(bbox.maxLat, pts[cornerIdx].lat);
  });

  it('losslessly round-trips delta-encoded compact tracks including null altitudes and segmentBreak', () => {
    const startedAtMs = Date.parse('2026-12-13T08:00:00.000Z');
    const points = [
      { tsMs: startedAtMs, lat: 37.774901, lon: -122.419402, altM: 12.4, accuracyM: 5.2, speedMps: 0, cumSteps: 0 },
      { tsMs: startedAtMs + 4000, lat: 37.774955, lon: -122.419402, altM: 12.8, accuracyM: 4.8, speedMps: 1.5, cumSteps: 8 },
      { tsMs: startedAtMs + 9000, lat: 37.775015, lon: -122.419350, altM: null, accuracyM: 6.1, speedMps: 1.6, cumSteps: 18 },
      { tsMs: startedAtMs + 69000, lat: 37.776000, lon: -122.418000, altM: 15.0, accuracyM: 7.5, speedMps: 0, cumSteps: 18, segmentBreak: true },
      { tsMs: startedAtMs + 74000, lat: 37.776060, lon: -122.418000, altM: 15.5, accuracyM: 5.0, speedMps: 1.33, cumSteps: 28 },
    ];

    const compact = encodeCompactTrack(startedAtMs, points);
    assert.equal(compact.length, points.length);
    assert.equal(compact[0].length, 6);
    assert.equal(compact[3].length, 7);
    assert.equal(compact[3][6], 1);

    const decoded = decodeCompactTrack(startedAtMs, compact);
    assert.equal(decoded.length, points.length);
    for (let i = 0; i < points.length; i += 1) {
      assert.equal(decoded[i].tsMs, points[i].tsMs);
      assert.equal(decoded[i].lat, points[i].lat);
      assert.equal(decoded[i].lon, points[i].lon);
      assert.equal(decoded[i].altM, points[i].altM);
      assert.equal(decoded[i].accuracyM, points[i].accuracyM);
      assert.equal(decoded[i].cumSteps, points[i].cumSteps);
      assert.equal(Boolean(decoded[i].segmentBreak), Boolean(points[i].segmentBreak));
    }
    assert.equal(decoded[3].speedMps, 0);
    assert.ok(decoded[1].speedMps > 1.0 && decoded[1].speedMps < 2.0);
  });

  it('interpolates 1 km and 1 mi splits accurately and computes cadence bands & elevation gain', () => {
    // Walk due north at constant speed: ~111.195 m per 0.001 deg lat -> 25 steps * 0.001 deg ≈ 2,779.87 m
    const startMs = Date.parse('2026-12-13T09:00:00.000Z');
    const stepLat = 0.001; // ~111.195 m
    const stepDtMs = 74_130; // ~1.5 m/s => ~666.7s per km
    const stepSteps = 148; // ~119.8 spm
    const pts = [];
    for (let i = 0; i <= 25; i += 1) {
      // Elevation oscillates with ±1.5m jitter (should be ignored) plus a real +20m climb
      const jitter = (i % 2 === 0 ? 1.0 : -1.0);
      const realClimb = i >= 10 && i <= 15 ? (i - 10) * 4 : (i > 15 ? 20 : 0);
      pts.push({
        tsMs: startMs + i * stepDtMs,
        lat: 0.0 + i * stepLat,
        lon: 0.0,
        altM: 100 + realClimb + jitter,
        accuracyM: 5,
        cumSteps: i * stepSteps,
      });
    }

    const kmSplits = computeWalkSplits(pts, 1000);
    assert.equal(kmSplits.length, 2);
    assert.equal(kmSplits[0].splitIndex, 1);
    assert.equal(kmSplits[0].distanceM, 1000);
    assert.equal(kmSplits[1].splitIndex, 2);
    // Exact 1 km north of equator is ~0.0089932 deg lat
    assert.ok(Math.abs(kmSplits[0].lat - 0.0089932) < 1e-5);
    assert.ok(Math.abs(kmSplits[1].lat - 0.0179864) < 1e-5);
    assert.ok(Math.abs(kmSplits[0].durationMs - 666_667) < 200);
    assert.ok(Math.abs(kmSplits[0].cadenceSpm - 119.8) < 0.5);

    const kmSplitsWithPartial = computeWalkSplits(pts, 1000, { includePartial: true });
    assert.equal(kmSplitsWithPartial.length, 3);
    assert.equal(kmSplitsWithPartial[2].partial, true);
    assert.ok(Math.abs(kmSplitsWithPartial[2].distanceM - 779.9) < 1.0);

    const miSplits = computeWalkSplits(pts, 1609.344);
    assert.equal(miSplits.length, 1);
    assert.equal(miSplits[0].distanceM, 1609.344);

    // Elevation gain hysteresis (deadband 3m) ignores ±1m jitter and captures ~20m climb
    const elevGain = computeElevationGainMeters(pts, 3);
    assert.ok(elevGain >= 18 && elevGain <= 22, `Expected ~20m elevation gain, got ${elevGain}`);

    // Cadence color bands
    const bandPts = [
      { tsMs: 0, lat: 0, lon: 0, cumSteps: 0 },
      { tsMs: 60_000, lat: 0.0005, lon: 0, cumSteps: 70 }, // 70 spm -> slow
      { tsMs: 120_000, lat: 0.0012, lon: 0, cumSteps: 175 }, // 105 spm -> brisk
      { tsMs: 180_000, lat: 0.0022, lon: 0, cumSteps: 300 }, // 125 spm -> fast
      { tsMs: 240_000, lat: 0.0038, lon: 0, cumSteps: 460 }, // 160 spm -> running
      { tsMs: 300_000, lat: 0.0050, lon: 0, cumSteps: 460, segmentBreak: true }, // pause
    ];
    const segColors = computeSegmentCadenceColors(bandPts);
    assert.deepEqual(segColors.map((s) => s.band), ['slow', 'brisk', 'fast', 'running', 'pause']);
  });

  it('generates valid GPX 1.1 XML with proper XML escaping and pause track segments', () => {
    const startMs = Date.parse('2026-12-13T08:00:00.000Z');
    const session = {
      id: 'walk-gpx-1',
      dateKey: '2026-12-13',
      startedAt: '2026-12-13T08:00:00.000Z',
      meta: {
        title: 'Park & River <Morning> "Loop"',
        notes: "Watch out for dog's leash & puddles",
      },
    };
    const points = [
      { tsMs: startMs, lat: 37.7749, lon: -122.4194, altM: 12.3, cumSteps: 0 },
      { tsMs: startMs + 5000, lat: 37.7750, lon: -122.4194, altM: null, cumSteps: 10 },
      { tsMs: startMs + 60000, lat: 37.7760, lon: -122.4190, altM: 15.0, cumSteps: 10, segmentBreak: true },
      { tsMs: startMs + 65000, lat: 37.7761, lon: -122.4190, altM: 15.2, cumSteps: 22 },
    ];

    const xml = buildWalkGpxXml(session, points);
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
    assert.match(xml, /<gpx version="1\.1"/);
    assert.match(xml, /xmlns="http:\/\/www\.topografix\.com\/GPX\/1\/1"/);
    assert.match(xml, /<name>Park &amp; River &lt;Morning&gt; &quot;Loop&quot;<\/name>/);
    assert.match(xml, /<desc>Watch out for dog&apos;s leash &amp; puddles<\/desc>/);
    assert.match(xml, /<trkpt lat="37\.774900" lon="-122\.419400">/);
    assert.match(xml, /<ele>12\.3<\/ele>/);
    assert.match(xml, /<pedometer:steps>22<\/pedometer:steps>/);

    // Pause segmentBreak splits into 2 <trkseg> blocks
    const trksegCount = (xml.match(/<trkseg>/g) || []).length;
    assert.equal(trksegCount, 2);
  });
});
