/**
 * Explicit GPS Walk Recorder HUD, Crash-Recovery Banner, Walks History Tab,
 * and Walk Detail View (interactive map, cadence legend, step/time scrubber,
 * GPS vs. step-distance stride calibration, splits table, GPX 1.1 & Route Card share).
 */
import {
  DISTANCE_UNITS,
  STEP_LENGTH_UNITS,
} from '../shared/pedometer-settings.js';
import {
  computeDistanceMeters,
  formatDecimal,
  formatDurationHMS,
  formatInteger,
} from '../shared/pedometer-metrics.js';
import { fromDateKey } from '../shared/pedometer-calendar.js';
import {
  CADENCE_BANDS,
  buildWalkGpxXml,
  computeWalkSplits,
  decodePolyline,
} from '../shared/pedometer-geo.js';
import {
  buildOfflineSvgRouteMarkup,
  computeScrubberReadout,
  createWalkMapController,
  renderMiniRouteSvgMarkup,
} from './walk-map.js';
import { shareWalkRouteCard } from './share.js';

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function formatWalkDistance(meters, distanceUnit = DISTANCE_UNITS.KILOMETER) {
  const m = Math.max(0, Number(meters) || 0);
  const unit = Number(distanceUnit);
  if (unit === DISTANCE_UNITS.METER) {
    return { value: formatInteger(Math.round(m)), unitLabel: 'm', raw: m };
  }
  if (unit === DISTANCE_UNITS.MILE) {
    const mi = m / 1609.344;
    return { value: formatDecimal(mi, 2), unitLabel: 'mi', raw: mi };
  }
  const km = m / 1000;
  return { value: formatDecimal(km, 2), unitLabel: 'km', raw: km };
}

export function formatWalkPace(distanceMeters, durationMs, distanceUnit = DISTANCE_UNITS.KILOMETER) {
  const m = Math.max(0, Number(distanceMeters) || 0);
  const ms = Math.max(0, Number(durationMs) || 0);
  const isMile = Number(distanceUnit) === DISTANCE_UNITS.MILE;
  const unitLabel = isMile ? 'min/mi' : 'min/km';
  if (m < 10 || ms <= 0) {
    return { formatted: '--:--', unitLabel };
  }
  const units = m / (isMile ? 1609.344 : 1000);
  const secPerUnit = Math.round((ms / 1000) / units);
  if (!Number.isFinite(secPerUnit) || secPerUnit <= 0 || secPerUnit > 3599) {
    return { formatted: '--:--', unitLabel };
  }
  const mins = Math.floor(secPerUnit / 60);
  const secs = secPerUnit % 60;
  return { formatted: `${mins}:${String(secs).padStart(2, '0')}`, unitLabel };
}

export function formatPaceFromSeconds(secPerUnit, distanceUnit = DISTANCE_UNITS.KILOMETER) {
  const isMile = Number(distanceUnit) === DISTANCE_UNITS.MILE;
  const unitLabel = isMile ? 'min/mi' : 'min/km';
  const s = Math.round(Number(secPerUnit) || 0);
  if (!Number.isFinite(s) || s <= 0 || s > 3599) return { formatted: '--:--', unitLabel };
  return {
    formatted: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`,
    unitLabel,
  };
}

export function formatWalkSpeed(speedMps, distanceUnit = DISTANCE_UNITS.KILOMETER) {
  const mps = Math.max(0, Number(speedMps) || 0);
  if (Number(distanceUnit) === DISTANCE_UNITS.MILE) {
    return { formatted: formatDecimal(mps * 2.236936, 1), unitLabel: 'mph' };
  }
  return { formatted: formatDecimal(mps * 3.6, 1), unitLabel: 'km/h' };
}

function formatWalkTimeRange(startedAt, endedAt) {
  const fmt = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  };
  const s = fmt(startedAt);
  const e = fmt(endedAt);
  return e ? `${s} – ${e}` : s;
}

function formatMonthHeading(ymKey) {
  const [y, m] = ymKey.split('-').map(Number);
  if (!y || !m) return ymKey;
  return new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
}

function gpsSignalBadgeInfo(signalState, accuracyM) {
  const accStr = Number.isFinite(Number(accuracyM)) ? ` ±${Math.round(Number(accuracyM))}m` : '';
  if (signalState === 'good') {
    return { cls: 'gps-good', label: `GPS Good${accStr}` };
  }
  if (signalState === 'weak') {
    return { cls: 'gps-weak', label: `Weak Signal${accStr}` };
  }
  return { cls: 'gps-acquiring', label: 'Acquiring GPS…' };
}

function cadenceLegendHtml() {
  return `
    <div class="walk-cadence-legend" aria-label="Cadence speed legend">
      <span><i style="background:${CADENCE_BANDS.SLOW.color}"></i>Stroll</span>
      <span><i style="background:${CADENCE_BANDS.BRISK.color}"></i>Brisk</span>
      <span><i style="background:${CADENCE_BANDS.FAST.color}"></i>Fast</span>
      <span><i style="background:${CADENCE_BANDS.RUNNING.color}"></i>Run</span>
      <span><i class="is-dashed" style="border-color:${CADENCE_BANDS.PAUSE.color}"></i>Pause</span>
    </div>
  `;
}

/**
 * Renders the Crash-Recovery Banner when `getActiveWalkSession()` finds an
 * interrupted session after an OS kill or reboot.
 */
export function buildRecoveryBannerHtml(recoveredSession, distanceUnit) {
  if (!recoveredSession) return '';
  const meta = recoveredSession.meta || recoveredSession;
  const dist = formatWalkDistance(meta.gpsDistanceM || 0, distanceUnit);
  const steps = formatInteger(meta.steps || 0);
  const startTime = recoveredSession.startedAt
    ? new Date(recoveredSession.startedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : 'earlier';

  return `
    <div class="alert-banner walk-recovery-banner" role="alert">
      <div class="alert-banner-body">
        <strong>Unfinished walk from ${escapeHtml(startTime)}</strong>
        <p>${escapeHtml(dist.value)} ${escapeHtml(dist.unitLabel)} • ${escapeHtml(steps)} steps</p>
      </div>
      <div class="row">
        <button type="button" class="btn btn-sm primary" id="walk-recover-resume">Resume</button>
        <button type="button" class="btn btn-sm" id="walk-recover-finish">Finish &amp; Save</button>
        <button type="button" class="btn btn-sm danger" id="walk-recover-discard">Discard</button>
      </div>
    </div>
  `;
}

/**
 * Renders the Live "Record Walk" HUD markup.
 */
export function buildActiveWalkHudHtml(liveWalk, { distanceUnit, expanded = true, useSvg = false } = {}) {
  if (!liveWalk) return '';
  const isPaused = liveWalk.status === 'paused';
  const sig = gpsSignalBadgeInfo(liveWalk.gpsSignalState, liveWalk.lastAccuracyM);
  const dist = formatWalkDistance(liveWalk.gpsDistanceM || 0, distanceUnit);
  const pace = formatWalkPace(liveWalk.gpsDistanceM || 0, liveWalk.activeDurationMs || 0, distanceUnit);
  const cadence = Math.round(Number(liveWalk.currentCadenceSpm)
    || (liveWalk.activeDurationMs > 0 ? (liveWalk.steps || 0) / (liveWalk.activeDurationMs / 60_000) : 0));

  return `
    <section class="card walk-hud-card${isPaused ? ' is-paused' : ''}" id="active-walk-hud" aria-label="Active GPS Walk Recording">
      <div class="walk-hud-top">
        <div class="walk-hud-status">
          <span class="walk-rec-dot${isPaused ? ' is-paused' : ''}"></span>
          <strong class="walk-hud-timer mono" id="walk-hud-timer">${escapeHtml(formatDurationHMS(liveWalk.activeDurationMs || 0))}</strong>
          <span class="walk-hud-state-label">${isPaused ? 'Paused' : 'Recording'}</span>
        </div>
        <div class="row" style="gap:6px;">
          <span class="gps-signal-pill ${sig.cls}" id="walk-hud-gps-pill">${escapeHtml(sig.label)}</span>
          <button type="button" class="btn btn-sm" id="walk-hud-map-mode" title="Toggle Clean SVG or Map Tiles">
            ${useSvg ? 'Map Tiles' : 'Clean SVG'}
          </button>
          <button type="button" class="btn btn-sm" id="walk-hud-expand" aria-expanded="${expanded}">
            ${expanded ? 'Compact' : 'Map'}
          </button>
        </div>
      </div>

      ${expanded ? `
        <div class="walk-map-shell walk-hud-map-shell">
          <div id="walk-hud-map" class="walk-map-canvas"></div>
        </div>
      ` : ''}

      <div class="walk-hud-stats">
        <div class="walk-stat-tile">
          <span class="walk-stat-label">GPS Distance</span>
          <span class="walk-stat-val mono" id="walk-hud-dist">${escapeHtml(dist.value)} <small>${escapeHtml(dist.unitLabel)}</small></span>
        </div>
        <div class="walk-stat-tile">
          <span class="walk-stat-label">Walk Steps</span>
          <span class="walk-stat-val mono" id="walk-hud-steps">${escapeHtml(formatInteger(liveWalk.steps || 0))}</span>
        </div>
        <div class="walk-stat-tile">
          <span class="walk-stat-label">Avg Pace</span>
          <span class="walk-stat-val mono" id="walk-hud-pace">${escapeHtml(pace.formatted)} <small>${escapeHtml(pace.unitLabel)}</small></span>
        </div>
        <div class="walk-stat-tile">
          <span class="walk-stat-label">Cadence</span>
          <span class="walk-stat-val mono" id="walk-hud-cadence">${escapeHtml(String(cadence))} <small>spm</small></span>
        </div>
      </div>

      <div class="walk-hud-controls">
        ${isPaused
          ? '<button type="button" class="btn primary walk-ctrl-btn" id="walk-hud-resume">Resume</button>'
          : '<button type="button" class="btn walk-ctrl-btn" id="walk-hud-pause">Pause</button>'}
        <button type="button" class="btn danger walk-ctrl-btn" id="walk-hud-finish">Finish Walk</button>
      </div>
    </section>
  `;
}

/**
 * Updates live HUD numeric text nodes in-place without tearing down the Leaflet map!
 */
export function patchActiveWalkHudDom(liveWalk, distanceUnit) {
  if (!liveWalk) return;
  const timerEl = document.getElementById('walk-hud-timer');
  const distEl = document.getElementById('walk-hud-dist');
  const stepsEl = document.getElementById('walk-hud-steps');
  const paceEl = document.getElementById('walk-hud-pace');
  const cadenceEl = document.getElementById('walk-hud-cadence');
  const gpsPillEl = document.getElementById('walk-hud-gps-pill');

  const dist = formatWalkDistance(liveWalk.gpsDistanceM || 0, distanceUnit);
  const pace = formatWalkPace(liveWalk.gpsDistanceM || 0, liveWalk.activeDurationMs || 0, distanceUnit);
  const cadence = Math.round(Number(liveWalk.currentCadenceSpm)
    || (liveWalk.activeDurationMs > 0 ? (liveWalk.steps || 0) / (liveWalk.activeDurationMs / 60_000) : 0));
  const sig = gpsSignalBadgeInfo(liveWalk.gpsSignalState, liveWalk.lastAccuracyM);

  if (timerEl) timerEl.textContent = formatDurationHMS(liveWalk.activeDurationMs || 0);
  if (distEl) distEl.innerHTML = `${escapeHtml(dist.value)} <small>${escapeHtml(dist.unitLabel)}</small>`;
  if (stepsEl) stepsEl.textContent = formatInteger(liveWalk.steps || 0);
  if (paceEl) paceEl.innerHTML = `${escapeHtml(pace.formatted)} <small>${escapeHtml(pace.unitLabel)}</small>`;
  if (cadenceEl) cadenceEl.innerHTML = `${escapeHtml(String(cadence))} <small>spm</small>`;
  if (gpsPillEl) {
    gpsPillEl.className = `gps-signal-pill ${sig.cls}`;
    gpsPillEl.textContent = sig.label;
  }
}

/**
 * Renders the Recorded Walks & Passive Walking Bouts strip for Day View.
 */
export function buildDayActivityStripHtml({
  dayWalks = [],
  walkingBouts = [],
  distanceUnit = DISTANCE_UNITS.KILOMETER,
  hasMinuteData = false,
  editedHoursCount = 0,
} = {}) {
  const walksCards = dayWalks.map((w) => {
    const meta = w.meta || {};
    const dist = formatWalkDistance(meta.gpsDistanceM || 0, distanceUnit);
    const pace = formatWalkPace(meta.gpsDistanceM || 0, meta.activeDurationMs || 0, distanceUnit);
    const thumb = renderMiniRouteSvgMarkup(meta.polyline || '', { width: 82, height: 60 });
    return `
      <a href="#/walks/${encodeURIComponent(w.id)}" class="walk-list-card day-walk-card">
        <div class="walk-thumb-wrap">${thumb}</div>
        <div class="walk-card-main">
          <div class="walk-card-title-row">
            <strong>${escapeHtml(meta.title || 'Recorded Walk')}</strong>
            <span class="walk-gps-tag">GPS</span>
          </div>
          <div class="walk-card-sub muted small">
            ${escapeHtml(formatWalkTimeRange(w.startedAt, w.endedAt))} • ${escapeHtml(formatDurationHMS(meta.activeDurationMs || 0))}
          </div>
          <div class="walk-card-metrics mono">
            <span><strong>${escapeHtml(dist.value)}</strong> ${escapeHtml(dist.unitLabel)}</span>
            <span><strong>${escapeHtml(formatInteger(meta.steps || 0))}</strong> steps</span>
            <span>${escapeHtml(pace.formatted)} ${escapeHtml(pace.unitLabel)}</span>
          </div>
        </div>
      </a>
    `;
  }).join('');

  const formatMin = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const boutRows = walkingBouts.slice(0, 8).map((b) => {
    const durMin = Math.max(1, Math.round((b.durationMs || ((b.endMinute - b.startMinute + 1) * 60_000)) / 60_000));
    return `
      <div class="bout-row">
        <div class="bout-time mono">${escapeHtml(formatMin(b.startMinute))}–${escapeHtml(formatMin(b.endMinute + 1))}</div>
        <div class="bout-stats">
          <strong>${escapeHtml(formatInteger(b.steps))} steps</strong>
          <span class="muted small">• ${durMin} min • ${Math.round(b.avgCadenceSpm || 0)} spm</span>
        </div>
        <span class="bout-tag">Passive</span>
      </div>
    `;
  }).join('');

  if (!walksCards && !boutRows) {
    return '';
  }

  return `
    <section class="card day-activity-strip" aria-label="Walks and walking bouts">
      ${walksCards ? `
        <div class="strip-section">
          <div class="row-between" style="margin-bottom:8px;">
            <h3 style="margin:0;">Recorded GPS Walks (${dayWalks.length})</h3>
            <a href="#/walks" class="small">All walks →</a>
          </div>
          <div class="walk-cards-list">${walksCards}</div>
        </div>
      ` : ''}
      ${boutRows ? `
        <div class="strip-section${walksCards ? ' has-top-divider' : ''}">
          <div class="row-between" style="margin-bottom:8px;">
            <h3 style="margin:0;">Walking Bouts (${walkingBouts.length})</h3>
            ${editedHoursCount > 0 ? `<span class="edited-hour-badge" title="One or more hours were manually edited">${editedHoursCount}h Edited</span>` : (hasMinuteData ? '<span class="muted small">1-min precision</span>' : '')}
          </div>
          <div class="bouts-list">${boutRows}</div>
        </div>
      ` : ''}
    </section>
  `;
}

/**
 * Renders the full Walks History Tab (`#/walks`).
 */
export function buildWalksTabHtml({
  walkSessions = [],
  distanceUnit = DISTANCE_UNITS.KILOMETER,
  hasActiveWalk = false,
} = {}) {
  const sorted = [...walkSessions]
    .filter((w) => w && !w.deletedAt)
    .sort((a, b) => String(b.startedAt || b.dateKey || '').localeCompare(String(a.startedAt || a.dateKey || '')));

  // Group by YYYY-MM
  const groups = new Map();
  for (const w of sorted) {
    const ym = (w.dateKey || (w.startedAt || '').slice(0, 10) || 'Unknown').slice(0, 7);
    if (!groups.has(ym)) groups.set(ym, []);
    groups.get(ym).push(w);
  }

  const groupHtml = [...groups.entries()].map(([ym, list]) => {
    const totalDistM = list.reduce((acc, w) => acc + (Number(w.meta?.gpsDistanceM) || 0), 0);
    const totalSteps = list.reduce((acc, w) => acc + (Number(w.meta?.steps) || 0), 0);
    const dist = formatWalkDistance(totalDistM, distanceUnit);

    const rows = list.map((w) => {
      const meta = w.meta || {};
      const wDist = formatWalkDistance(meta.gpsDistanceM || 0, distanceUnit);
      const wPace = formatWalkPace(meta.gpsDistanceM || 0, meta.activeDurationMs || 0, distanceUnit);
      const thumb = renderMiniRouteSvgMarkup(meta.polyline || '', { width: 84, height: 62 });
      const dateStr = w.dateKey
        ? fromDateKey(w.dateKey).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
        : '';

      return `
        <a href="#/walks/${encodeURIComponent(w.id)}" class="walk-list-card">
          <div class="walk-thumb-wrap">${thumb}</div>
          <div class="walk-card-main">
            <div class="walk-card-title-row">
              <strong>${escapeHtml(meta.title || 'Recorded Walk')}</strong>
              <span class="muted small">${escapeHtml(dateStr)}</span>
            </div>
            <div class="walk-card-sub muted small">
              ${escapeHtml(formatWalkTimeRange(w.startedAt, w.endedAt))} • ${escapeHtml(formatDurationHMS(meta.activeDurationMs || 0))}
            </div>
            <div class="walk-card-metrics mono">
              <span><strong>${escapeHtml(wDist.value)}</strong> ${escapeHtml(wDist.unitLabel)}</span>
              <span><strong>${escapeHtml(formatInteger(meta.steps || 0))}</strong> steps</span>
              <span>${escapeHtml(wPace.formatted)} ${escapeHtml(wPace.unitLabel)}</span>
            </div>
          </div>
        </a>
      `;
    }).join('');

    return `
      <section class="card walk-month-group">
        <div class="walk-month-head">
          <h3 style="margin:0;">${escapeHtml(formatMonthHeading(ym))}</h3>
          <span class="muted small mono">${list.length} walk${list.length === 1 ? '' : 's'} • ${escapeHtml(dist.value)} ${escapeHtml(dist.unitLabel)} • ${escapeHtml(formatInteger(totalSteps))} steps</span>
        </div>
        <div class="walk-cards-list">${rows}</div>
      </section>
    `;
  }).join('');

  const emptyState = sorted.length === 0
    ? `
      <section class="card center" style="padding:32px 20px;">
        <h3 style="margin-bottom:6px;">No recorded GPS walks yet</h3>
        <p class="muted small" style="max-width:380px;margin:0 auto 16px;">
          Tap <strong>Record Walk</strong> when heading out to capture an exact GPS route map, cadence colors, km/mi splits, and GPX export — with zero background GPS battery drain when idle.
        </p>
        ${hasActiveWalk ? '' : '<button type="button" class="btn primary" id="walks-empty-start-btn">Record Your First Walk</button>'}
      </section>
    `
    : '';

  return `
    <div class="walks-tab-header card">
      <div>
        <h2 style="margin:0;">GPS Walk Sessions</h2>
        <p class="muted small" style="margin:2px 0 0;">Opt-in high-precision routes synced with your daily steps.</p>
      </div>
      ${hasActiveWalk
        ? '<span class="gps-signal-pill gps-good">Recording Active</span>'
        : '<button type="button" class="btn primary" id="walks-tab-record-btn">Record Walk</button>'}
    </div>
    ${emptyState}
    ${groupHtml}
  `;
}

/**
 * Renders the Walk Detail View (`#/walks/:id`) and mounts interactive map,
 * step/time scrubber, stride calibration, splits table, GPX & share actions.
 */
export function renderWalkDetailView(container, {
  session,
  points = [],
  settings,
  theme,
  useSvg = false,
  nativeBridge,
  onToggleSvg,
  onEditMeta,
  onUpdateStepLength,
  onDeleteWalk,
  toast,
}) {
  if (!container || !session) return null;
  const meta = session.meta || {};
  const profile = settings.pedometerProfile;
  const distanceUnit = settings.pedometerDisplay.distanceUnit;
  const tileProvider = settings.pedometerDisplay.mapTileProvider;

  // Fallback to decoded summary polyline if track points haven't arrived yet
  const trackPoints = points.length > 0
    ? points
    : decodePolyline(meta.polyline || '', 5).map((p, idx) => ({
      ...p,
      tsMs: Date.parse(session.startedAt || '') + idx * 5000,
      cumSteps: Math.round(((meta.steps || 0) * idx) / Math.max(1, 20)),
    }));

  const gpsDistM = Number(meta.gpsDistanceM) || 0;
  const steps = Number(meta.steps) || 0;
  const stepEstDistM = computeDistanceMeters(steps, profile);
  const gpsDist = formatWalkDistance(gpsDistM, distanceUnit);
  const stepDist = formatWalkDistance(stepEstDistM, distanceUnit);
  const pace = formatWalkPace(gpsDistM, meta.activeDurationMs || 0, distanceUnit);
  const avgCadence = meta.activeDurationMs > 0
    ? Math.round(steps / (meta.activeDurationMs / 60_000))
    : 0;

  // Real-world stride calibration insight: actual stride = gpsDistanceM / steps
  let strideInsightHtml = '';
  if (gpsDistM >= 50 && steps >= 50) {
    const actualCm = Math.round((gpsDistM / steps) * 100);
    if (actualCm >= 35 && actualCm <= 160) {
      const useInches = profile.stepLengthUnit === STEP_LENGTH_UNITS.INCH;
      const suggestedVal = useInches ? Math.round(actualCm / 2.54) : actualCm;
      const unitStr = useInches ? 'in' : 'cm';
      const differs = Math.abs(suggestedVal - profile.stepLength) >= (useInches ? 1 : 2);
      strideInsightHtml = `
        <div class="stride-insight-row">
          <div>
            <strong>Actual Stride: ${suggestedVal} ${unitStr}</strong>
            <span class="muted small"> (profile currently ${profile.stepLength} ${unitStr})</span>
          </div>
          ${differs ? `<button type="button" class="btn btn-sm primary" id="walk-apply-stride-btn" data-stride-val="${suggestedVal}" data-stride-unit="${profile.stepLengthUnit}">Update my step length to ${suggestedVal} ${unitStr}</button>` : '<span class="perm-badge perm-ok">Well calibrated</span>'}
        </div>
      `;
    }
  }

  const splitUnitM = distanceUnit === DISTANCE_UNITS.MILE ? 1609.344 : 1000;
  const splitUnitLabel = distanceUnit === DISTANCE_UNITS.MILE ? 'mi' : 'km';
  const splits = points.length >= 2
    ? computeWalkSplits(points, splitUnitM, { includePartial: true })
    : (Array.isArray(meta.splits) ? meta.splits : []);

  const dateTitle = session.dateKey
    ? fromDateKey(session.dateKey).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' })
    : '';

  const splitsRows = splits.map((sp) => {
    const spPace = formatPaceFromSeconds(sp.paceSecPerUnit, distanceUnit);
    const label = sp.partial
      ? `${formatDecimal((sp.distanceM || 0) / splitUnitM, 2)} ${splitUnitLabel}`
      : `${sp.splitIndex} ${splitUnitLabel}`;
    return `
      <tr>
        <td class="mono"><strong>${escapeHtml(label)}</strong></td>
        <td class="mono">${escapeHtml(formatDurationHMS(sp.durationMs || 0))}</td>
        <td class="mono">${escapeHtml(spPace.formatted)} <span class="muted small">${escapeHtml(spPace.unitLabel)}</span></td>
        <td class="mono">${escapeHtml(formatInteger(sp.steps || 0))}</td>
        <td class="mono">${Math.round(sp.cadenceSpm || 0)} <span class="muted small">spm</span></td>
      </tr>
    `;
  }).join('');

  const maxScrub = Math.max(0, trackPoints.length - 1);

  container.innerHTML = `
    <div class="settings-page-head">
      <a href="#/walks" class="btn btn-sm">← Walks</a>
      <div class="row" style="gap:6px;">
        <button type="button" class="btn btn-sm" id="walk-detail-edit-btn">Edit</button>
        <button type="button" class="btn btn-sm" id="walk-detail-gpx-btn">Export GPX</button>
        <button type="button" class="btn btn-sm primary" id="walk-detail-share-btn">Share Card</button>
      </div>
    </div>

    <section class="card walk-detail-header-card">
      <h1 style="margin:0 0 4px;font-size:1.38rem;">${escapeHtml(meta.title || 'Recorded Walk')}</h1>
      <div class="muted small">
        ${escapeHtml(dateTitle)} • ${escapeHtml(formatWalkTimeRange(session.startedAt, session.endedAt))}
        ${meta.elevationGainM > 0 ? ` • ↗ ${formatDecimal(meta.elevationGainM, 0)} m gain` : ''}
      </div>
      ${meta.notes ? `<p class="walk-notes-text">${escapeHtml(meta.notes)}</p>` : ''}

      <div class="walk-hud-stats" style="margin-top:12px;">
        <div class="walk-stat-tile">
          <span class="walk-stat-label">GPS Distance</span>
          <span class="walk-stat-val mono">${escapeHtml(gpsDist.value)} <small>${escapeHtml(gpsDist.unitLabel)}</small></span>
        </div>
        <div class="walk-stat-tile">
          <span class="walk-stat-label">Walk Steps</span>
          <span class="walk-stat-val mono">${escapeHtml(formatInteger(steps))}</span>
        </div>
        <div class="walk-stat-tile">
          <span class="walk-stat-label">Active Time</span>
          <span class="walk-stat-val mono">${escapeHtml(formatDurationHMS(meta.activeDurationMs || 0))}</span>
        </div>
        <div class="walk-stat-tile">
          <span class="walk-stat-label">Avg Pace</span>
          <span class="walk-stat-val mono">${escapeHtml(pace.formatted)} <small>${escapeHtml(pace.unitLabel)}</small></span>
        </div>
      </div>
    </section>

    <section class="card walk-detail-map-card">
      <div class="row-between" style="margin-bottom:8px;">
        <h3 style="margin:0;">Route Map</h3>
        <div class="row" style="gap:6px;">
          <span class="muted small" id="walk-map-mode-badge">${useSvg ? 'Offline SVG' : 'Interactive Map'}</span>
          <button type="button" class="btn btn-sm" id="walk-detail-svg-toggle">
            ${useSvg ? 'Show Map Tiles' : 'Clean SVG'}
          </button>
        </div>
      </div>

      <div class="walk-map-shell">
        <div id="walk-detail-map" class="walk-map-canvas"></div>
      </div>

      ${cadenceLegendHtml()}

      ${trackPoints.length >= 2 ? `
        <div class="walk-scrubber-box">
          <div class="row-between">
            <label for="walk-scrubber-range" class="small"><strong>Step &amp; Time Scrubber</strong></label>
            <span class="small muted mono" id="walk-scrubber-readout">Drag slider to inspect route</span>
          </div>
          <input type="range" id="walk-scrubber-range" min="0" max="${maxScrub}" value="0" step="1">
        </div>
      ` : ''}
    </section>

    <section class="card">
      <h3 style="margin-bottom:10px;">GPS vs. Step Distance</h3>
      <div class="walk-compare-grid">
        <div class="walk-compare-box">
          <span class="muted small">Measured GPS Distance</span>
          <strong class="mono">${escapeHtml(gpsDist.value)} ${escapeHtml(gpsDist.unitLabel)}</strong>
        </div>
        <div class="walk-compare-box">
          <span class="muted small">Step-Estimated Distance (${formatInteger(steps)} × ${profile.stepLength} ${profile.stepLengthUnit === STEP_LENGTH_UNITS.INCH ? 'in' : 'cm'})</span>
          <strong class="mono">${escapeHtml(stepDist.value)} ${escapeHtml(stepDist.unitLabel)}</strong>
        </div>
      </div>
      ${strideInsightHtml}
    </section>

    ${splits.length > 0 ? `
      <section class="card">
        <div class="row-between" style="margin-bottom:8px;">
          <h3 style="margin:0;">Splits (${splitUnitLabel})</h3>
          <span class="muted small mono">Avg ${avgCadence} spm</span>
        </div>
        <div class="splits-table-wrap">
          <table class="splits-table">
            <thead>
              <tr>
                <th>Split</th>
                <th>Time</th>
                <th>Pace</th>
                <th>Steps</th>
                <th>Cadence</th>
              </tr>
            </thead>
            <tbody>${splitsRows}</tbody>
          </table>
        </div>
      </section>
    ` : ''}

    <section class="card">
      <div class="row-between">
        <div>
          <strong>Delete this walk session</strong>
          <p class="muted small" style="margin:2px 0 0;">Removes the GPS route &amp; splits. Your daily passive step totals stay intact.</p>
        </div>
        <button type="button" class="btn danger" id="walk-detail-delete-btn">Delete Walk</button>
      </div>
    </section>
  `;

  // Mount interactive map
  const mapEl = document.getElementById('walk-detail-map');
  const mapController = createWalkMapController(mapEl, {
    points: trackPoints,
    splits,
    distanceUnit,
    theme,
    tileProvider,
    preferSvg: useSvg,
    liveMode: false,
    height: 320,
    onModeChange(mode) {
      const badge = document.getElementById('walk-map-mode-badge');
      const btn = document.getElementById('walk-detail-svg-toggle');
      if (badge) badge.textContent = mode === 'svg' ? 'Offline SVG' : 'Map Tiles';
      if (btn) btn.textContent = mode === 'svg' ? 'Show Map Tiles' : 'Clean SVG';
    },
  });

  // Bind scrubber
  const scrubInput = document.getElementById('walk-scrubber-range');
  const scrubReadout = document.getElementById('walk-scrubber-readout');
  const startedAtMs = Date.parse(session.startedAt || '') || trackPoints[0]?.tsMs || 0;

  const updateScrubber = (idx) => {
    const info = computeScrubberReadout(trackPoints, idx, startedAtMs);
    if (!info) return;
    mapController.setScrubberIndex(info.index);
    const d = formatWalkDistance(info.cumDistanceM, distanceUnit);
    const sp = formatWalkSpeed(info.speedMps, distanceUnit);
    const mins = Math.floor(info.elapsedMs / 60_000);
    const secs = Math.floor((info.elapsedMs % 60_000) / 1000);
    const timeStr = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    if (scrubReadout) {
      scrubReadout.textContent = `Minute ${timeStr} • Step ${formatInteger(info.cumSteps)} • ${d.value} ${d.unitLabel} • ${sp.formatted} ${sp.unitLabel}${info.cadenceSpm > 0 ? ` (${info.cadenceSpm} spm)` : ''}`;
    }
  };

  if (scrubInput) {
    updateScrubber(0);
    scrubInput.addEventListener('input', () => {
      updateScrubber(Number(scrubInput.value));
    });
  }

  // Bind Clean SVG / Map Tiles toggle
  document.getElementById('walk-detail-svg-toggle')?.addEventListener('click', () => {
    const nextSvg = mapController.getMode() !== 'svg';
    mapController.setRenderMode(nextSvg);
    onToggleSvg?.(nextSvg);
  });

  // Bind Stride update
  document.getElementById('walk-apply-stride-btn')?.addEventListener('click', (ev) => {
    const val = Number(ev.currentTarget.dataset.strideVal);
    const unit = Number(ev.currentTarget.dataset.strideUnit);
    if (Number.isFinite(val) && val >= 10) {
      onUpdateStepLength?.(val, unit);
    }
  });

  // Bind Edit Meta
  document.getElementById('walk-detail-edit-btn')?.addEventListener('click', () => {
    onEditMeta?.(session);
  });

  // Bind GPX Export
  document.getElementById('walk-detail-gpx-btn')?.addEventListener('click', async () => {
    const gpxXml = buildWalkGpxXml(session, trackPoints);
    const filename = `walk-${session.dateKey || 'route'}-${session.id.slice(0, 8)}.gpx`;
    try {
      if (nativeBridge?.isNativeAndroid?.() && typeof nativeBridge.shareGpxFile === 'function') {
        await nativeBridge.shareGpxFile({ gpxXml, filename, sessionId: session.id });
        toast?.(`Shared ${filename}`);
        return;
      }
      const blob = new Blob([gpxXml], { type: 'application/gpx+xml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast?.(`Downloaded ${filename}`);
    } catch (err) {
      toast?.(`GPX export failed: ${err.message}`, 'error');
    }
  });

  // Bind Share Route Card
  document.getElementById('walk-detail-share-btn')?.addEventListener('click', async () => {
    try {
      const svgMarkup = buildOfflineSvgRouteMarkup(trackPoints, {
        width: 840,
        height: 440,
        splits,
        distanceUnit,
      });
      const res = await shareWalkRouteCard({
        slug: `${session.dateKey || 'walk'}-${session.id.slice(0, 6)}`,
        title: meta.title || 'Recorded Walk',
        dateLabel: dateTitle,
        distanceText: gpsDist.value,
        distanceUnit: gpsDist.unitLabel,
        stepsText: formatInteger(steps),
        durationText: formatDurationHMS(meta.activeDurationMs || 0),
        paceText: pace.formatted,
        paceUnit: pace.unitLabel,
        routeSvgMarkup: svgMarkup,
        nativeBridge,
      });
      if (res.method === 'download') toast?.(`Saved ${res.filename}`);
      else if (res.method === 'native' || res.method === 'web-share') toast?.('Shared walk route card');
    } catch (err) {
      toast?.(`Share failed: ${err.message}`, 'error');
    }
  });

  // Bind Delete Walk
  document.getElementById('walk-detail-delete-btn')?.addEventListener('click', () => {
    onDeleteWalk?.(session);
  });

  return mapController;
}
