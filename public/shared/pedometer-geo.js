/**
 * Pure geospatial & walk-session calculation module.
 * Zero DOM access and zero external dependencies.
 * Core formulas match Android's WalkSessionMath.java bit-for-bit.
 *
 * Normalized point object:
 *   { tsMs, lat, lon, altM, accuracyM, speedMps, cumSteps, segmentBreak? }
 *
 * Compact delta-encoded tuple (relative to session start & previous point):
 *   [dtMs, dLatE6, dLonE6, altDeciM, accDeciM, dSteps]
 *   (with optional 7th element `1` when `segmentBreak === true`)
 */

export const EARTH_RADIUS_M = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;
const METERS_PER_DEG_LAT = DEG_TO_RAD * EARTH_RADIUS_M;

export const CADENCE_BANDS = Object.freeze({
  PAUSE: { band: 'pause', color: '#94a3b8' },
  SLOW: { band: 'slow', color: '#3b82f6' },
  BRISK: { band: 'brisk', color: '#22c55e' },
  FAST: { band: 'fast', color: '#f59e0b' },
  RUNNING: { band: 'running', color: '#ef4444' },
});

function isValidCoord(lat, lon) {
  return Number.isFinite(lat) && Number.isFinite(lon)
    && lat >= -90 && lat <= 90
    && lon >= -180 && lon <= 180;
}

function isValidPoint(p) {
  return Boolean(p) && typeof p === 'object' && isValidCoord(Number(p.lat), Number(p.lon));
}

function toEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

/**
 * Great-circle distance in meters using the Haversine formula (WGS84 mean radius 6,371,000 m).
 */
export function haversineMeters(lat1, lon1, lat2, lon2) {
  const aLat = Number(lat1);
  const aLon = Number(lon1);
  const bLat = Number(lat2);
  const bLon = Number(lon2);
  if (!isValidCoord(aLat, aLon) || !isValidCoord(bLat, bLon)) return 0;

  const dLat = (bLat - aLat) * DEG_TO_RAD;
  const dLon = (bLon - aLon) * DEG_TO_RAD;
  const sinDLat = Math.sin(dLat * 0.5);
  const sinDLon = Math.sin(dLon * 0.5);

  const a = sinDLat * sinDLat
    + Math.cos(aLat * DEG_TO_RAD) * Math.cos(bLat * DEG_TO_RAD) * sinDLon * sinDLon;
  const clampedA = Math.min(1, Math.max(0, a));
  const c = 2 * Math.atan2(Math.sqrt(clampedA), Math.sqrt(1 - clampedA));
  return EARTH_RADIUS_M * c;
}

/**
 * Sums Haversine distances across sequential valid points.
 * Skips distance across explicit `segmentBreak: true` pause boundaries.
 */
export function computeTrackDistanceMeters(points) {
  if (!Array.isArray(points) || points.length < 2) return 0;
  let total = 0;
  let prev = null;

  for (const pt of points) {
    if (!isValidPoint(pt)) continue;
    if (prev && !pt.segmentBreak) {
      total += haversineMeters(prev.lat, prev.lon, pt.lat, pt.lon);
    }
    prev = pt;
  }
  return total;
}

/**
 * Computes axis-aligned bounding box `{ minLat, maxLat, minLon, maxLon }` or `null`.
 */
export function computeBoundingBox(points) {
  if (!Array.isArray(points) || points.length === 0) return null;
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  let found = false;

  for (const pt of points) {
    if (!isValidPoint(pt)) continue;
    const lat = Number(pt.lat);
    const lon = Number(pt.lon);
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    found = true;
  }

  return found ? { minLat, maxLat, minLon, maxLon } : null;
}

function encodeSignedInt(delta) {
  let v = delta < 0 ? ~(delta << 1) : (delta << 1);
  let out = '';
  while (v >= 0x20) {
    out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
    v >>>= 5;
  }
  out += String.fromCharCode(v + 63);
  return out;
}

/**
 * Standard Google Encoded Polyline Algorithm (default precision 5 ≈ 1.1 m).
 */
export function encodePolyline(points, precision = 5) {
  if (!Array.isArray(points) || points.length === 0) return '';
  const factor = 10 ** Math.max(1, Math.min(6, Math.floor(Number(precision) || 5)));
  let prevLat = 0;
  let prevLon = 0;
  let out = '';

  for (const pt of points) {
    if (!isValidPoint(pt)) continue;
    const latInt = Math.round(Number(pt.lat) * factor);
    const lonInt = Math.round(Number(pt.lon) * factor);
    out += encodeSignedInt(latInt - prevLat);
    out += encodeSignedInt(lonInt - prevLon);
    prevLat = latInt;
    prevLon = lonInt;
  }

  return out;
}

/**
 * Decodes a Google Encoded Polyline string into `[{ lat, lon }, ...]`.
 */
export function decodePolyline(str, precision = 5) {
  if (typeof str !== 'string' || str.length === 0) return [];
  const factor = 10 ** Math.max(1, Math.min(6, Math.floor(Number(precision) || 5)));
  const out = [];
  let index = 0;
  let lat = 0;
  let lon = 0;

  while (index < str.length) {
    let shift = 0;
    let result = 0;
    let byte;
    do {
      if (index >= str.length) return out;
      byte = str.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    const dLat = (result & 1) !== 0 ? ~(result >> 1) : (result >> 1);
    lat += dLat;

    shift = 0;
    result = 0;
    do {
      if (index >= str.length) return out;
      byte = str.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20);
    const dLon = (result & 1) !== 0 ? ~(result >> 1) : (result >> 1);
    lon += dLon;

    out.push({ lat: lat / factor, lon: lon / factor });
  }

  return out;
}

function perpendicularDistanceMeters(pt, start, end) {
  const meanLatRad = ((Number(start.lat) + Number(end.lat)) * 0.5) * DEG_TO_RAD;
  const mPerDegLon = METERS_PER_DEG_LAT * Math.cos(meanLatRad);

  const ax = 0;
  const ay = 0;
  const bx = (Number(end.lon) - Number(start.lon)) * mPerDegLon;
  const by = (Number(end.lat) - Number(start.lat)) * METERS_PER_DEG_LAT;
  const px = (Number(pt.lon) - Number(start.lon)) * mPerDegLon;
  const py = (Number(pt.lat) - Number(start.lat)) * METERS_PER_DEG_LAT;

  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) {
    return Math.hypot(px, py);
  }

  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  return Math.hypot(px - projX, py - projY);
}

function simplifyContiguousSegment(segment, epsilonMeters) {
  const n = segment.length;
  if (n <= 2) return segment.slice();

  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

  const stack = [[0, n - 1]];
  while (stack.length > 0) {
    const [first, last] = stack.pop();
    let maxDist = -1;
    let maxIdx = -1;

    for (let i = first + 1; i < last; i += 1) {
      const d = perpendicularDistanceMeters(segment[i], segment[first], segment[last]);
      if (d > maxDist) {
        maxDist = d;
        maxIdx = i;
      }
    }

    if (maxDist > epsilonMeters && maxIdx !== -1) {
      keep[maxIdx] = 1;
      stack.push([first, maxIdx], [maxIdx, last]);
    }
  }

  const out = [];
  for (let i = 0; i < n; i += 1) {
    if (keep[i]) out.push(segment[i]);
  }
  return out;
}

/**
 * Douglas-Peucker route simplification using perpendicular distance in meters.
 * Preserves pause-boundary segments independently so `segmentBreak` points are never dropped.
 */
export function simplifyDouglasPeucker(points, epsilonMeters = 2.5) {
  if (!Array.isArray(points) || points.length === 0) return [];
  const valid = points.filter(isValidPoint);
  if (valid.length <= 2) return valid.slice();

  const eps = Math.max(0, Number(epsilonMeters) || 0);
  const segments = [];
  let current = [valid[0]];

  for (let i = 1; i < valid.length; i += 1) {
    if (valid[i].segmentBreak) {
      segments.push(current);
      current = [valid[i]];
    } else {
      current.push(valid[i]);
    }
  }
  segments.push(current);

  const simplified = [];
  for (const seg of segments) {
    for (const pt of simplifyContiguousSegment(seg, eps)) {
      simplified.push(pt);
    }
  }
  return simplified;
}

/**
 * Encodes normalized track points into delta-encoded compact integer tuples:
 * `[dtMs, dLatE6, dLonE6, altDeciM, accDeciM, dSteps]` (plus optional `1` for `segmentBreak`).
 */
export function encodeCompactTrack(startedAtMs, points) {
  if (!Array.isArray(points) || points.length === 0) return [];
  const startMs = toEpochMs(startedAtMs);
  let prevTsMs = startMs;
  let prevLatE6 = 0;
  let prevLonE6 = 0;
  let prevSteps = 0;

  const tuples = [];
  for (const pt of points) {
    if (!isValidPoint(pt)) continue;

    const tsMs = toEpochMs(pt.tsMs);
    const dtMs = tsMs - prevTsMs;
    const latE6 = Math.round(Number(pt.lat) * 1_000_000);
    const lonE6 = Math.round(Number(pt.lon) * 1_000_000);
    const dLatE6 = latE6 - prevLatE6;
    const dLonE6 = lonE6 - prevLonE6;

    const altDeciM = pt.altM === null || pt.altM === undefined || !Number.isFinite(Number(pt.altM))
      ? null
      : Math.round(Number(pt.altM) * 10);
    const accDeciM = pt.accuracyM === null || pt.accuracyM === undefined || !Number.isFinite(Number(pt.accuracyM))
      ? null
      : Math.round(Number(pt.accuracyM) * 10);

    const cumSteps = Math.max(0, Math.round(Number(pt.cumSteps) || 0));
    const dSteps = cumSteps - prevSteps;

    prevTsMs = tsMs;
    prevLatE6 = latE6;
    prevLonE6 = lonE6;
    prevSteps = cumSteps;

    if (pt.segmentBreak) {
      tuples.push([dtMs, dLatE6, dLonE6, altDeciM, accDeciM, dSteps, 1]);
    } else {
      tuples.push([dtMs, dLatE6, dLonE6, altDeciM, accDeciM, dSteps]);
    }
  }

  return tuples;
}

/**
 * Decodes delta-encoded compact tuples back into normalized point objects.
 */
export function decodeCompactTrack(startedAtMs, compactTuples) {
  if (!Array.isArray(compactTuples) || compactTuples.length === 0) return [];
  const startMs = toEpochMs(startedAtMs);
  let tsMs = startMs;
  let latE6 = 0;
  let lonE6 = 0;
  let cumSteps = 0;

  const points = [];
  for (let i = 0; i < compactTuples.length; i += 1) {
    const t = compactTuples[i];
    if (!Array.isArray(t) || t.length < 6) continue;

    const dtMs = Math.round(Number(t[0]) || 0);
    const dLatE6 = Math.round(Number(t[1]) || 0);
    const dLonE6 = Math.round(Number(t[2]) || 0);
    const altDeciM = t[3] === null || t[3] === undefined ? null : Number(t[3]);
    const accDeciM = t[4] === null || t[4] === undefined ? null : Number(t[4]);
    const dSteps = Math.round(Number(t[5]) || 0);
    const segmentBreak = Boolean(t[6]);

    tsMs += dtMs;
    latE6 += dLatE6;
    lonE6 += dLonE6;
    cumSteps = Math.max(0, cumSteps + dSteps);

    const lat = latE6 / 1_000_000;
    const lon = lonE6 / 1_000_000;
    const altM = altDeciM === null || !Number.isFinite(altDeciM) ? null : altDeciM / 10;
    const accuracyM = accDeciM === null || !Number.isFinite(accDeciM) ? null : accDeciM / 10;

    let speedMps = 0;
    if (points.length > 0 && !segmentBreak && dtMs > 0) {
      const prev = points[points.length - 1];
      const dist = haversineMeters(prev.lat, prev.lon, lat, lon);
      speedMps = Math.round((dist / (dtMs / 1000)) * 100) / 100;
    }

    const pt = {
      tsMs,
      lat,
      lon,
      altM,
      accuracyM,
      speedMps,
      cumSteps,
    };
    if (segmentBreak) pt.segmentBreak = true;
    points.push(pt);
  }

  return points;
}

/**
 * Computes cumulative elevation gain in meters using a hysteresis deadband
 * (default 3 m) to suppress noisy GPS altitude jitter.
 */
export function computeElevationGainMeters(points, deadbandM = 3) {
  if (!Array.isArray(points) || points.length < 2) return 0;
  const threshold = Math.max(0, Number(deadbandM) || 0);
  let gain = 0;
  let anchorAlt = null;

  for (const pt of points) {
    if (!pt || typeof pt !== 'object') continue;
    const hasAlt = pt.altM !== null && pt.altM !== undefined && Number.isFinite(Number(pt.altM));
    if (pt.segmentBreak) {
      anchorAlt = hasAlt ? Number(pt.altM) : null;
      continue;
    }
    if (!hasAlt) continue;
    const alt = Number(pt.altM);
    if (anchorAlt === null) {
      anchorAlt = alt;
      continue;
    }
    if (alt - anchorAlt >= threshold) {
      gain += alt - anchorAlt;
      anchorAlt = alt;
    } else if (anchorAlt - alt >= threshold) {
      anchorAlt = alt;
    }
  }

  return Math.round(gain * 10) / 10;
}

/**
 * Interpolates exact split boundaries (`1000 m` for km or `1609.344 m` for miles).
 * Returns `[{ splitIndex, distanceM, durationMs, steps, cadenceSpm, paceSecPerUnit, lat, lon }]`.
 */
export function computeWalkSplits(points, splitMeters = 1000, { includePartial = false } = {}) {
  if (!Array.isArray(points) || points.length < 2) return [];
  const unitDist = Number(splitMeters);
  if (!Number.isFinite(unitDist) || unitDist <= 0) {
    throw new Error(`Invalid splitMeters: ${splitMeters}`);
  }

  const valid = points.filter(isValidPoint);
  if (valid.length < 2) return [];

  const splits = [];
  let cumDist = 0;
  let cumActiveMs = 0;
  let lastSplitDist = 0;
  let lastSplitActiveMs = 0;
  let lastSplitSteps = Math.max(0, Number(valid[0].cumSteps) || 0);
  let splitIndex = 1;
  let nextTarget = unitDist;

  for (let i = 1; i < valid.length; i += 1) {
    const prev = valid[i - 1];
    const curr = valid[i];
    if (curr.segmentBreak) continue;

    const segDist = haversineMeters(prev.lat, prev.lon, curr.lat, curr.lon);
    const segDt = Math.max(0, toEpochMs(curr.tsMs) - toEpochMs(prev.tsMs));
    const prevSteps = Math.max(0, Number(prev.cumSteps) || 0);
    const currSteps = Math.max(prevSteps, Number(curr.cumSteps) || prevSteps);
    const segSteps = currSteps - prevSteps;

    if (segDist > 0) {
      while (cumDist + segDist >= nextTarget - 1e-9) {
        const frac = Math.max(0, Math.min(1, (nextTarget - cumDist) / segDist));
        const lat = Number(prev.lat) + (Number(curr.lat) - Number(prev.lat)) * frac;
        const lon = Number(prev.lon) + (Number(curr.lon) - Number(prev.lon)) * frac;
        const boundaryActiveMs = cumActiveMs + segDt * frac;
        const boundarySteps = prevSteps + segSteps * frac;

        const durationMs = Math.max(0, Math.round(boundaryActiveMs - lastSplitActiveMs));
        const steps = Math.max(0, Math.round(boundarySteps - lastSplitSteps));
        const cadenceSpm = durationMs > 0
          ? Math.round((steps / (durationMs / 60_000)) * 10) / 10
          : 0;
        const paceSecPerUnit = Math.round((durationMs / 1000) * 10) / 10;

        splits.push({
          splitIndex,
          distanceM: unitDist,
          durationMs,
          steps,
          cadenceSpm,
          paceSecPerUnit,
          lat,
          lon,
        });

        lastSplitDist = nextTarget;
        lastSplitActiveMs = boundaryActiveMs;
        lastSplitSteps = boundarySteps;
        splitIndex += 1;
        nextTarget = splitIndex * unitDist;
      }
    }

    cumDist += segDist;
    cumActiveMs += segDt;
  }

  if (includePartial && cumDist - lastSplitDist >= 10) {
    const lastPt = valid[valid.length - 1];
    const remDist = Math.round((cumDist - lastSplitDist) * 10) / 10;
    const durationMs = Math.max(0, Math.round(cumActiveMs - lastSplitActiveMs));
    const endSteps = Math.max(lastSplitSteps, Number(lastPt.cumSteps) || lastSplitSteps);
    const steps = Math.max(0, Math.round(endSteps - lastSplitSteps));
    const cadenceSpm = durationMs > 0
      ? Math.round((steps / (durationMs / 60_000)) * 10) / 10
      : 0;
    const paceSecPerUnit = remDist > 0
      ? Math.round(((durationMs / 1000) / (remDist / unitDist)) * 10) / 10
      : 0;

    splits.push({
      splitIndex,
      distanceM: remDist,
      durationMs,
      steps,
      cadenceSpm,
      paceSecPerUnit,
      lat: Number(lastPt.lat),
      lon: Number(lastPt.lon),
      partial: true,
    });
  }

  return splits;
}

function classifyEffortBand(cadenceSpm, speedMps) {
  if (cadenceSpm > 0) {
    if (cadenceSpm >= 140) return CADENCE_BANDS.RUNNING;
    if (cadenceSpm >= 115) return CADENCE_BANDS.FAST;
    if (cadenceSpm >= 95) return CADENCE_BANDS.BRISK;
    return CADENCE_BANDS.SLOW;
  }
  if (speedMps >= 2.1) return CADENCE_BANDS.RUNNING;
  if (speedMps >= 1.55) return CADENCE_BANDS.FAST;
  if (speedMps >= 1.1) return CADENCE_BANDS.BRISK;
  return CADENCE_BANDS.SLOW;
}

/**
 * Assigns effort/cadence bands (slow / brisk / fast / running / pause) to map segments.
 */
export function computeSegmentCadenceColors(points) {
  if (!Array.isArray(points) || points.length < 2) return [];
  const valid = points.filter(isValidPoint);
  const segments = [];

  for (let i = 1; i < valid.length; i += 1) {
    const prev = valid[i - 1];
    const curr = valid[i];

    if (curr.segmentBreak) {
      segments.push({
        fromIndex: i - 1,
        toIndex: i,
        band: CADENCE_BANDS.PAUSE.band,
        color: CADENCE_BANDS.PAUSE.color,
        cadenceSpm: 0,
        speedMps: 0,
        distanceM: 0,
        segmentBreak: true,
      });
      continue;
    }

    const distanceM = haversineMeters(prev.lat, prev.lon, curr.lat, curr.lon);
    const dtMs = Math.max(0, toEpochMs(curr.tsMs) - toEpochMs(prev.tsMs));
    const dSteps = Math.max(0, (Number(curr.cumSteps) || 0) - (Number(prev.cumSteps) || 0));
    const cadenceSpm = dtMs > 0 ? Math.round((dSteps / (dtMs / 60_000)) * 10) / 10 : 0;
    const speedMps = dtMs > 0 ? Math.round((distanceM / (dtMs / 1000)) * 100) / 100 : 0;
    const style = classifyEffortBand(cadenceSpm, speedMps);

    segments.push({
      fromIndex: i - 1,
      toIndex: i,
      band: style.band,
      color: style.color,
      cadenceSpm,
      speedMps,
      distanceM: Math.round(distanceM * 100) / 100,
      segmentBreak: false,
    });
  }

  return segments;
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function formatIsoTime(val) {
  if (typeof val === 'string' && !Number.isNaN(Date.parse(val))) {
    return new Date(Date.parse(val)).toISOString();
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    return new Date(val).toISOString();
  }
  return new Date().toISOString();
}

/**
 * Generates standards-compliant GPX 1.1 XML with custom `pedometer:steps` extensions
 * and proper XML escaping. Splits `<trkseg>` across `segmentBreak` pause boundaries.
 */
export function buildWalkGpxXml(session = {}, points = []) {
  const meta = session.meta && typeof session.meta === 'object' ? session.meta : {};
  const title = (typeof meta.title === 'string' && meta.title.trim())
    || (typeof session.title === 'string' && session.title.trim())
    || (session.dateKey ? `Walk ${session.dateKey}` : 'Recorded Walk');
  const notes = (typeof meta.notes === 'string' && meta.notes.trim())
    || (typeof session.notes === 'string' && session.notes.trim())
    || '';

  const validPoints = Array.isArray(points) ? points.filter(isValidPoint) : [];
  const metaTime = session.startedAt
    ? formatIsoTime(session.startedAt)
    : (validPoints.length > 0 ? formatIsoTime(validPoints[0].tsMs) : new Date().toISOString());

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="Pedometer App" xmlns="http://www.topografix.com/GPX/1/1" xmlns:pedometer="https://lifestyleassistant.local/ns/pedometer/1">',
    '  <metadata>',
    `    <name>${escapeXml(title)}</name>`,
  ];
  if (notes) {
    lines.push(`    <desc>${escapeXml(notes)}</desc>`);
  }
  lines.push(`    <time>${escapeXml(metaTime)}</time>`);
  lines.push('  </metadata>');
  lines.push('  <trk>');
  lines.push(`    <name>${escapeXml(title)}</name>`);
  if (notes) {
    lines.push(`    <desc>${escapeXml(notes)}</desc>`);
  }

  // Group into track segments on segmentBreak
  const trksegs = [];
  let currentSeg = [];
  for (const pt of validPoints) {
    if (pt.segmentBreak && currentSeg.length > 0) {
      trksegs.push(currentSeg);
      currentSeg = [];
    }
    currentSeg.push(pt);
  }
  if (currentSeg.length > 0 || trksegs.length === 0) {
    trksegs.push(currentSeg);
  }

  for (const seg of trksegs) {
    lines.push('    <trkseg>');
    for (const pt of seg) {
      const latStr = Number(pt.lat).toFixed(6);
      const lonStr = Number(pt.lon).toFixed(6);
      lines.push(`      <trkpt lat="${latStr}" lon="${lonStr}">`);
      if (pt.altM !== null && pt.altM !== undefined && Number.isFinite(Number(pt.altM))) {
        lines.push(`        <ele>${Number(pt.altM).toFixed(1)}</ele>`);
      }
      if (pt.tsMs !== null && pt.tsMs !== undefined) {
        lines.push(`        <time>${escapeXml(formatIsoTime(pt.tsMs))}</time>`);
      }
      const stepsVal = Math.max(0, Math.round(Number(pt.cumSteps) || 0));
      lines.push(`        <extensions><pedometer:steps>${stepsVal}</pedometer:steps></extensions>`);
      lines.push('      </trkpt>');
    }
    lines.push('    </trkseg>');
  }

  lines.push('  </trk>');
  lines.push('</gpx>');
  return `${lines.join('\n')}\n`;
}
