/**
 * Interactive Walk Route Map Engine:
 * - Self-hosted Leaflet (`window.L`) with Light/Dark theme-aware tile layers
 *   (CartoDB Positron / CartoDB Dark Matter / OpenStreetMap)
 * - Automatic & user-toggleable zero-dependency Offline SVG Route Renderer
 *   using local equirectangular projection `(lon * cos(meanLat), lat)` with
 *   scale bar, North indicator, start/finish/split pins, cadence colors,
 *   dashed pause-gap connectors, and interactive scrubber pinpoint
 * - Instant zero-network mini SVG polyline thumbnails for Day & Walks cards
 *
 * Pure projection/geometry helpers (`projectRouteToSvg`, `renderMiniRouteSvgMarkup`)
 * contain zero DOM access so they can be unit-tested directly under Node.js.
 */
import {
  CADENCE_BANDS,
  EARTH_RADIUS_M,
  computeSegmentCadenceColors,
  computeWalkSplits,
  decodePolyline,
  haversineMeters,
} from '../shared/pedometer-geo.js';
import { DISTANCE_UNITS, MAP_TILE_PROVIDERS } from '../shared/pedometer-settings.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const DEG_TO_RAD = Math.PI / 180;
const METERS_PER_DEG_LAT = DEG_TO_RAD * EARTH_RADIUS_M;

export const TILE_LAYERS = Object.freeze({
  cartoLight: {
    url: 'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png',
    attribution: '&copy; OpenStreetMap contributors &copy; CARTO',
    subdomains: 'abcd',
    maxZoom: 19,
  },
  cartoDark: {
    url: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
    attribution: '&copy; OpenStreetMap contributors &copy; CARTO',
    subdomains: 'abcd',
    maxZoom: 19,
  },
  osm: {
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; OpenStreetMap contributors',
    maxZoom: 19,
  },
});

export function getTileLayerSpec(theme = 'light', provider = MAP_TILE_PROVIDERS.CARTO) {
  if (provider === MAP_TILE_PROVIDERS.OSM) {
    return TILE_LAYERS.osm;
  }
  return theme === 'dark' ? TILE_LAYERS.cartoDark : TILE_LAYERS.cartoLight;
}

function niceScaleBarMeters(rawMeters) {
  const candidates = [10, 20, 50, 100, 200, 250, 500, 1000, 2000, 5000, 10000];
  let best = candidates[0];
  for (const c of candidates) {
    if (c <= rawMeters * 1.15) best = c;
  }
  return best;
}

function formatScaleBarLabel(meters) {
  return meters >= 1000 ? `${meters / 1000} km` : `${meters} m`;
}

/**
 * Pure local equirectangular projection of GPS coordinates onto SVG pixel space.
 */
export function projectRouteToSvg(points, { width = 560, height = 300, pad = 28 } = {}) {
  const valid = Array.isArray(points)
    ? points.filter((p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lon)))
    : [];

  const safeW = Math.max(80, Number(width) || 560);
  const safeH = Math.max(60, Number(height) || 300);
  const safePad = Math.max(4, Math.min(safeW / 3, safeH / 3, Number(pad) || 28));

  if (valid.length === 0) {
    return {
      width: safeW,
      height: safeH,
      pad: safePad,
      projected: [],
      scaleMeters: 100,
      scalePx: 60,
      scaleLabel: '100 m',
      metersPerPixel: 1,
      projectLatLon: () => ({ x: safeW / 2, y: safeH / 2 }),
    };
  }

  let sumLat = 0;
  for (const p of valid) sumLat += Number(p.lat);
  const meanLat = sumLat / valid.length;
  const cosLat = Math.max(0.05, Math.cos(meanLat * DEG_TO_RAD));

  const rawXY = valid.map((p) => ({
    mx: Number(p.lon) * METERS_PER_DEG_LAT * cosLat,
    my: Number(p.lat) * METERS_PER_DEG_LAT,
  }));

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const r of rawXY) {
    if (r.mx < minX) minX = r.mx;
    if (r.mx > maxX) maxX = r.mx;
    if (r.my < minY) minY = r.my;
    if (r.my > maxY) maxY = r.my;
  }

  const spanX = Math.max(20, maxX - minX);
  const spanY = Math.max(20, maxY - minY);
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;

  const innerW = Math.max(20, safeW - safePad * 2);
  const innerH = Math.max(20, safeH - safePad * 2);
  const pxPerMeter = Math.min(innerW / spanX, innerH / spanY);

  const projectLatLon = (lat, lon) => {
    const mx = Number(lon) * METERS_PER_DEG_LAT * cosLat;
    const my = Number(lat) * METERS_PER_DEG_LAT;
    return {
      x: safeW / 2 + (mx - midX) * pxPerMeter,
      y: safeH / 2 - (my - midY) * pxPerMeter,
    };
  };

  const projected = valid.map((pt, idx) => {
    const xy = projectLatLon(pt.lat, pt.lon);
    return {
      index: idx,
      x: xy.x,
      y: xy.y,
      point: pt,
    };
  });

  const targetBarPx = Math.min(110, Math.max(48, innerW * 0.22));
  const rawMeters = targetBarPx / pxPerMeter;
  const scaleMeters = niceScaleBarMeters(rawMeters);
  const scalePx = Math.max(24, Math.min(innerW * 0.45, scaleMeters * pxPerMeter));

  return {
    width: safeW,
    height: safeH,
    pad: safePad,
    projected,
    scaleMeters,
    scalePx,
    scaleLabel: formatScaleBarLabel(scaleMeters),
    metersPerPixel: 1 / pxPerMeter,
    projectLatLon,
  };
}

/**
 * Pure SVG markup string for an instant zero-network mini route thumbnail
 * (rendered from `session.meta.polyline` or raw points on Day & Walks cards).
 */
export function renderMiniRouteSvgMarkup(polylineOrPoints, {
  width = 84,
  height = 64,
  strokeWidth = 2.8,
  accentColor = 'var(--accent)',
} = {}) {
  const pts = typeof polylineOrPoints === 'string'
    ? decodePolyline(polylineOrPoints, 5)
    : (Array.isArray(polylineOrPoints) ? polylineOrPoints : []);

  if (pts.length === 0) {
    return `<svg class="walk-mini-svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" aria-hidden="true">
      <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="10" class="walk-mini-bg"/>
      <path d="M18 ${height * 0.68} Q ${width * 0.42} ${height * 0.28}, ${width - 18} ${height * 0.45}" fill="none" stroke="var(--border)" stroke-width="2.2" stroke-dasharray="4 4" stroke-linecap="round"/>
    </svg>`;
  }

  const proj = projectRouteToSvg(pts, { width, height, pad: 10 });
  const coords = proj.projected;
  const pathD = coords.map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const start = coords[0];
  const end = coords[coords.length - 1];

  return `<svg class="walk-mini-svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" aria-hidden="true">
    <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="10" class="walk-mini-bg"/>
    ${coords.length >= 2 ? `<path d="${pathD}" fill="none" stroke="${accentColor}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"/>` : ''}
    <circle cx="${start.x.toFixed(1)}" cy="${start.y.toFixed(1)}" r="3.4" fill="#22c55e" stroke="var(--card)" stroke-width="1.3"/>
    ${coords.length >= 2 ? `<circle cx="${end.x.toFixed(1)}" cy="${end.y.toFixed(1)}" r="3.4" fill="${accentColor}" stroke="var(--card)" stroke-width="1.3"/>` : ''}
  </svg>`;
}

/**
 * Pure SVG markup for a full offline route diagram (used by both offline fallback
 * and walk route share card rasterization).
 */
export function buildOfflineSvgRouteMarkup(points, {
  width = 580,
  height = 310,
  splits = null,
  distanceUnit = DISTANCE_UNITS.KILOMETER,
  scrubberIndex = null,
  liveMode = false,
  showOverlay = true,
} = {}) {
  const valid = Array.isArray(points)
    ? points.filter((p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lon)))
    : [];
  const proj = projectRouteToSvg(valid, { width, height, pad: 34 });
  const coords = proj.projected;
  const splitUnitM = distanceUnit === DISTANCE_UNITS.MILE ? 1609.344 : 1000;
  const resolvedSplits = Array.isArray(splits) ? splits : computeWalkSplits(valid, splitUnitM);
  const segs = computeSegmentCadenceColors(valid);

  // Subtle geometric grid
  const gridLines = [];
  const step = 44;
  for (let x = step; x < width; x += step) {
    gridLines.push(`<line x1="${x}" y1="0" x2="${x}" y2="${height}" class="walk-svg-grid"/>`);
  }
  for (let y = step; y < height; y += step) {
    gridLines.push(`<line x1="0" y1="${y}" x2="${width}" y2="${y}" class="walk-svg-grid"/>`);
  }

  const segPaths = [];
  for (const s of segs) {
    const a = coords[s.fromIndex];
    const b = coords[s.toIndex];
    if (!a || !b) continue;
    if (s.segmentBreak) {
      segPaths.push(
        `<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="${CADENCE_BANDS.PAUSE.color}" stroke-width="2.5" stroke-dasharray="6 5" stroke-linecap="round" opacity="0.78"/>`,
      );
    } else {
      segPaths.push(
        `<line x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}" stroke="${s.color}" stroke-width="4.4" stroke-linecap="round"/>`,
      );
    }
  }

  // Split markers (1, 2, 3 km/mi)
  const splitMarkers = [];
  for (const sp of resolvedSplits) {
    if (sp.partial || !Number.isFinite(sp.lat) || !Number.isFinite(sp.lon)) continue;
    const xy = proj.projectLatLon(sp.lat, sp.lon);
    splitMarkers.push(`
      <g class="walk-svg-split" transform="translate(${xy.x.toFixed(1)},${xy.y.toFixed(1)})">
        <circle r="9.5" class="walk-svg-split-bg"/>
        <text y="3.5" text-anchor="middle" class="walk-svg-split-txt">${sp.splitIndex}</text>
      </g>
    `);
  }

  // Start / End pins
  let pins = '';
  if (coords.length > 0) {
    const start = coords[0];
    pins += `<circle cx="${start.x.toFixed(1)}" cy="${start.y.toFixed(1)}" r="6.5" fill="#22c55e" stroke="var(--card)" stroke-width="2.2"/>`;
    if (coords.length >= 2) {
      const end = coords[coords.length - 1];
      if (liveMode) {
        pins += `
          <circle cx="${end.x.toFixed(1)}" cy="${end.y.toFixed(1)}" r="13" fill="#2563eb" opacity="0.22"/>
          <circle cx="${end.x.toFixed(1)}" cy="${end.y.toFixed(1)}" r="6.5" fill="#2563eb" stroke="#ffffff" stroke-width="2.2"/>
        `;
      } else {
        pins += `<circle cx="${end.x.toFixed(1)}" cy="${end.y.toFixed(1)}" r="6.5" fill="var(--accent)" stroke="var(--card)" stroke-width="2.2"/>`;
      }
    }
  }

  // Interactive scrubber pinpoint
  let scrubber = '';
  if (scrubberIndex != null && coords[scrubberIndex]) {
    const sc = coords[scrubberIndex];
    scrubber = `
      <g class="walk-svg-scrubber" data-scrubber-marker>
        <circle cx="${sc.x.toFixed(1)}" cy="${sc.y.toFixed(1)}" r="14" fill="var(--accent)" opacity="0.22"/>
        <circle cx="${sc.x.toFixed(1)}" cy="${sc.y.toFixed(1)}" r="6.5" fill="var(--accent)" stroke="#ffffff" stroke-width="2.4"/>
      </g>
    `;
  }

  // Empty placeholder when acquiring GPS
  const emptyNotice = coords.length === 0
    ? `<text x="${width / 2}" y="${height / 2}" text-anchor="middle" class="walk-svg-empty">Waiting for GPS signal…</text>`
    : '';

  // North arrow + Scale bar overlay
  const overlay = showOverlay ? `
    <g transform="translate(${width - 34}, 28)" class="walk-svg-north" aria-hidden="true">
      <circle r="14" class="walk-svg-hud-bg"/>
      <path d="M0 -8 L4 4 L0 1.5 L-4 4 Z" fill="var(--accent)"/>
      <text y="11" text-anchor="middle" class="walk-svg-north-txt">N</text>
    </g>
    <g transform="translate(16, ${height - 20})" class="walk-svg-scale" aria-hidden="true">
      <rect x="-6" y="-14" width="${(proj.scalePx + 14).toFixed(1)}" height="22" rx="6" class="walk-svg-hud-bg"/>
      <path d="M0 -1 V3 H${proj.scalePx.toFixed(1)} V-1" fill="none" stroke="var(--text)" stroke-width="1.8"/>
      <text x="${(proj.scalePx / 2).toFixed(1)}" y="-3" text-anchor="middle" class="walk-svg-scale-txt">${proj.scaleLabel}</text>
    </g>
  ` : '';

  return `<svg xmlns="${SVG_NS}" class="walk-offline-svg" viewBox="0 0 ${width} ${height}" width="100%" height="${height}" role="img" aria-label="Walk route map">
    <rect x="0" y="0" width="${width}" height="${height}" class="walk-svg-canvas"/>
    <g>${gridLines.join('')}</g>
    <g>${segPaths.join('')}</g>
    <g>${splitMarkers.join('')}</g>
    <g>${pins}</g>
    ${scrubber}
    ${emptyNotice}
    ${overlay}
  </svg>`;
}

/**
 * Renders the offline SVG route directly inside `container`.
 */
export function renderOfflineSvgRoute(container, points, options = {}) {
  if (!container) return null;
  const width = Math.max(260, Math.round(container.clientWidth || options.width || 560));
  const height = Math.max(180, Math.round(options.height || container.clientHeight || 300));
  container.innerHTML = buildOfflineSvgRouteMarkup(points, { ...options, width, height });
  return container.querySelector('svg');
}

/**
 * Computes cumulative distance and live stats at a scrubber point index
 * so Walk Detail can answer "Where was I when I hit X steps?".
 */
export function computeScrubberReadout(points, index, startedAtMs = null) {
  if (!Array.isArray(points) || points.length === 0) return null;
  const clamped = Math.max(0, Math.min(points.length - 1, Math.floor(index)));
  let cumDistM = 0;
  let activeMs = 0;
  for (let i = 1; i <= clamped; i += 1) {
    const prev = points[i - 1];
    const curr = points[i];
    if (curr.segmentBreak) continue;
    cumDistM += haversineMeters(prev.lat, prev.lon, curr.lat, curr.lon);
    activeMs += Math.max(0, (Number(curr.tsMs) || 0) - (Number(prev.tsMs) || 0));
  }
  const pt = points[clamped];
  const baseTs = Number.isFinite(Number(startedAtMs)) ? Number(startedAtMs) : (Number(points[0].tsMs) || 0);
  const elapsedMs = activeMs > 0 ? activeMs : Math.max(0, (Number(pt.tsMs) || baseTs) - baseTs);

  // Local window speed & cadence around `clamped`
  const winStart = Math.max(0, clamped - 2);
  let winDist = 0;
  let winDt = 0;
  let winSteps = 0;
  for (let i = winStart + 1; i <= clamped; i += 1) {
    const prev = points[i - 1];
    const curr = points[i];
    if (curr.segmentBreak) {
      winDist = 0;
      winDt = 0;
      winSteps = 0;
      continue;
    }
    winDist += haversineMeters(prev.lat, prev.lon, curr.lat, curr.lon);
    winDt += Math.max(0, (Number(curr.tsMs) || 0) - (Number(prev.tsMs) || 0));
    winSteps += Math.max(0, (Number(curr.cumSteps) || 0) - (Number(prev.cumSteps) || 0));
  }
  const speedMps = winDt > 0 ? winDist / (winDt / 1000) : (Number(pt.speedMps) || 0);
  const cadenceSpm = winDt > 0 ? Math.round((winSteps / (winDt / 60_000))) : 0;

  return {
    index: clamped,
    point: pt,
    elapsedMs,
    cumSteps: Math.max(0, Math.round(Number(pt.cumSteps) || 0)),
    cumDistanceM: Math.round(cumDistM * 10) / 10,
    speedMps: Math.round(speedMps * 100) / 100,
    cadenceSpm,
  };
}

/**
 * Interactive Walk Map Controller wrapping self-hosted Leaflet with automatic
 * offline SVG fallback and seamless Light/Dark + Tiles/SVG mode switching.
 */
export function createWalkMapController(container, {
  points = [],
  splits = null,
  distanceUnit = DISTANCE_UNITS.KILOMETER,
  theme = 'light',
  tileProvider = MAP_TILE_PROVIDERS.CARTO,
  preferSvg = false,
  liveMode = false,
  height = 300,
  onModeChange = null,
} = {}) {
  let currentPoints = Array.isArray(points) ? points.slice() : [];
  let currentSplits = Array.isArray(splits) ? splits : null;
  let currentTheme = theme;
  let currentProvider = tileProvider;
  let currentDistUnit = distanceUnit;
  let currentScrubberIdx = null;
  let forceSvg = Boolean(preferSvg);
  let tileErrorCount = 0;
  let activeMode = 'svg'; // 'leaflet' | 'svg'

  let map = null;
  let tileLayer = null;
  let routeGroup = null;
  let markerGroup = null;
  let scrubberMarker = null;
  let liveMarker = null;
  let destroyed = false;

  function canUseLeaflet() {
    if (forceSvg) return false;
    if (typeof window === 'undefined' || !window.L) return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    return true;
  }

  function destroyLeaflet() {
    if (map) {
      try {
        map.remove();
      } catch {
        // Ignore teardown issues
      }
      map = null;
      tileLayer = null;
      routeGroup = null;
      markerGroup = null;
      scrubberMarker = null;
      liveMarker = null;
    }
  }

  function applyTileLayer() {
    if (!map || !window.L) return;
    if (tileLayer) {
      map.removeLayer(tileLayer);
    }
    const spec = getTileLayerSpec(currentTheme, currentProvider);
    tileErrorCount = 0;
    tileLayer = window.L.tileLayer(spec.url, {
      attribution: spec.attribution,
      maxZoom: spec.maxZoom || 19,
      ...(spec.subdomains ? { subdomains: spec.subdomains } : {}),
    });
    tileLayer.on('tileerror', () => {
      tileErrorCount += 1;
      if (tileErrorCount >= 4 && !destroyed && activeMode === 'leaflet') {
        // Automatic offline SVG fallback if tiles fail to load
        renderSvgFallback();
      }
    });
    tileLayer.addTo(map);
  }

  function renderLeafletRoute({ fitBounds = true } = {}) {
    if (!map || !window.L) return;
    routeGroup.clearLayers();
    markerGroup.clearLayers();
    scrubberMarker = null;
    liveMarker = null;

    const valid = currentPoints.filter((p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lon)));
    if (valid.length === 0) return;

    const segs = computeSegmentCadenceColors(valid);
    for (const s of segs) {
      const a = valid[s.fromIndex];
      const b = valid[s.toIndex];
      if (!a || !b) continue;
      if (s.segmentBreak) {
        window.L.polyline([[a.lat, a.lon], [b.lat, b.lon]], {
          color: CADENCE_BANDS.PAUSE.color,
          weight: 3,
          dashArray: '6 6',
          opacity: 0.78,
        }).addTo(routeGroup);
      } else {
        window.L.polyline([[a.lat, a.lon], [b.lat, b.lon]], {
          color: s.color,
          weight: 5,
          opacity: 0.94,
          lineCap: 'round',
        }).addTo(routeGroup);
      }
    }

    // Start marker (green)
    const start = valid[0];
    window.L.circleMarker([start.lat, start.lon], {
      radius: 7,
      fillColor: '#22c55e',
      color: '#ffffff',
      weight: 2.2,
      fillOpacity: 1,
    }).bindTooltip('Start', { direction: 'top' }).addTo(markerGroup);

    // Finish or Live Blue Dot marker
    const end = valid[valid.length - 1];
    if (liveMode) {
      liveMarker = window.L.circleMarker([end.lat, end.lon], {
        radius: 8,
        fillColor: '#2563eb',
        color: '#ffffff',
        weight: 2.5,
        fillOpacity: 1,
      }).addTo(markerGroup);
    } else if (valid.length >= 2) {
      window.L.circleMarker([end.lat, end.lon], {
        radius: 7,
        fillColor: '#c82333',
        color: '#ffffff',
        weight: 2.2,
        fillOpacity: 1,
      }).bindTooltip('Finish', { direction: 'top' }).addTo(markerGroup);
    }

    // Distance split markers (1, 2, 3 km/mi)
    if (!liveMode) {
      const splitUnitM = currentDistUnit === DISTANCE_UNITS.MILE ? 1609.344 : 1000;
      const splitList = currentSplits || computeWalkSplits(valid, splitUnitM);
      for (const sp of splitList) {
        if (sp.partial || !Number.isFinite(sp.lat) || !Number.isFinite(sp.lon)) continue;
        const icon = window.L.divIcon({
          className: 'walk-split-pin-wrap',
          html: `<span class="walk-split-pin">${sp.splitIndex}</span>`,
          iconSize: [22, 22],
          iconAnchor: [11, 11],
        });
        window.L.marker([sp.lat, sp.lon], { icon, interactive: false }).addTo(markerGroup);
      }
    }

    if (currentScrubberIdx != null && valid[currentScrubberIdx]) {
      const sc = valid[currentScrubberIdx];
      scrubberMarker = window.L.circleMarker([sc.lat, sc.lon], {
        radius: 8.5,
        fillColor: '#c82333',
        color: '#ffffff',
        weight: 2.8,
        fillOpacity: 1,
      }).addTo(markerGroup);
    }

    if (liveMode) {
      map.setView([end.lat, end.lon], Math.max(map.getZoom() || 16, 16), { animate: true });
    } else if (fitBounds) {
      const latLngs = valid.map((p) => [p.lat, p.lon]);
      if (latLngs.length >= 2) {
        map.fitBounds(window.L.latLngBounds(latLngs), { padding: [26, 26], maxZoom: 17 });
      } else {
        map.setView(latLngs[0], 16);
      }
    }
  }

  function renderSvgFallback() {
    destroyLeaflet();
    activeMode = 'svg';
    if (!container) return;
    container.classList.remove('is-leaflet-active');
    container.classList.add('is-svg-active');
    renderOfflineSvgRoute(container, currentPoints, {
      height,
      splits: currentSplits,
      distanceUnit: currentDistUnit,
      scrubberIndex: currentScrubberIdx,
      liveMode,
    });
    onModeChange?.('svg');
  }

  function initLeaflet() {
    if (!container || !window.L) {
      renderSvgFallback();
      return;
    }
    try {
      destroyLeaflet();
      container.innerHTML = '';
      container.style.height = `${height}px`;
      container.classList.add('is-leaflet-active');
      container.classList.remove('is-svg-active');

      const mapEl = document.createElement('div');
      mapEl.className = 'walk-leaflet-canvas';
      mapEl.style.width = '100%';
      mapEl.style.height = `${height}px`;
      container.appendChild(mapEl);

      const first = currentPoints.find((p) => Number.isFinite(Number(p?.lat)) && Number.isFinite(Number(p?.lon)));
      const center = first ? [first.lat, first.lon] : [37.7726, -122.4602];

      map = window.L.map(mapEl, {
        zoomControl: true,
        attributionControl: true,
        scrollWheelZoom: !liveMode,
      }).setView(center, 16);

      routeGroup = window.L.layerGroup().addTo(map);
      markerGroup = window.L.layerGroup().addTo(map);
      applyTileLayer();
      activeMode = 'leaflet';
      renderLeafletRoute({ fitBounds: true });
      setTimeout(() => {
        if (map && !destroyed) map.invalidateSize();
      }, 60);
      onModeChange?.('leaflet');
    } catch {
      renderSvgFallback();
    }
  }

  function mount() {
    if (canUseLeaflet()) {
      initLeaflet();
    } else {
      renderSvgFallback();
    }
  }

  mount();

  return {
    getMode: () => activeMode,

    setTheme(nextTheme, nextProvider = currentProvider) {
      currentTheme = nextTheme === 'dark' ? 'dark' : 'light';
      currentProvider = nextProvider;
      if (activeMode === 'leaflet' && map) {
        applyTileLayer();
      } else {
        renderSvgFallback();
      }
    },

    setRenderMode(useSvg) {
      forceSvg = Boolean(useSvg);
      mount();
    },

    setPoints(nextPoints, { splits: nextSplits = null, fitBounds = !liveMode } = {}) {
      currentPoints = Array.isArray(nextPoints) ? nextPoints.slice() : [];
      if (nextSplits !== null) currentSplits = nextSplits;
      if (activeMode === 'leaflet' && map) {
        renderLeafletRoute({ fitBounds });
      } else {
        renderSvgFallback();
      }
    },

    setScrubberIndex(idx) {
      currentScrubberIdx = idx;
      if (activeMode === 'leaflet' && map && window.L) {
        const valid = currentPoints.filter((p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lon)));
        if (scrubberMarker) {
          markerGroup.removeLayer(scrubberMarker);
          scrubberMarker = null;
        }
        if (idx != null && valid[idx]) {
          const sc = valid[idx];
          scrubberMarker = window.L.circleMarker([sc.lat, sc.lon], {
            radius: 8.5,
            fillColor: '#c82333',
            color: '#ffffff',
            weight: 2.8,
            fillOpacity: 1,
          }).addTo(markerGroup);
        }
      } else {
        renderSvgFallback();
      }
    },

    invalidateSize() {
      if (activeMode === 'leaflet' && map) {
        map.invalidateSize();
      }
    },

    destroy() {
      destroyed = true;
      destroyLeaflet();
    },
  };
}
