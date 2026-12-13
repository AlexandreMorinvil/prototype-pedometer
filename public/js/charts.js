/**
 * Dependency-free interactive SVG chart renderer for Pedometer Day/Week/Month views.
 * Pure geometry & formatting functions (`prepareChartGeometry`, `getMetricMeta`, etc.)
 * contain zero DOM access so they can be unit-tested directly under Node.js.
 * Matches SPEC §7.2.
 */
import {
  DISTANCE_UNITS,
} from '../shared/pedometer-settings.js';
import {
  computeCaloriesKcal,
  computeDistance,
  computeSpeed,
  formatDecimal,
  formatDurationHMS,
  formatInteger,
} from '../shared/pedometer-metrics.js';
import {
  METRIC_INDEX,
  fromDateKey,
} from '../shared/pedometer-calendar.js';
import {
  aggregateMinuteBins,
  formatMinuteOfDay,
} from '../shared/pedometer-precision.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const DAY_X_TICKS = Object.freeze([0, 6, 12, 18, 24]);
const SHORT_WEEKDAYS = Object.freeze(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);

export function getMetricMeta(metricIndex = METRIC_INDEX.STEPS, distanceUnit = DISTANCE_UNITS.KILOMETER) {
  const unit = Number(distanceUnit);
  switch (Number(metricIndex)) {
    case METRIC_INDEX.CALORIES:
      return {
        index: METRIC_INDEX.CALORIES,
        key: 'calories',
        label: 'Calories',
        unitLabel: 'kcal',
        formatAxis: (v) => (v >= 1000 ? `${formatDecimal(v / 1000, 1)}k` : formatDecimal(v, v < 10 && v > 0 ? 1 : 0)),
        formatTooltip: (pt) => `${pt.formatted ?? formatDecimal(pt.value, 1)} kcal`,
      };
    case METRIC_INDEX.DURATION:
      return {
        index: METRIC_INDEX.DURATION,
        key: 'duration',
        label: 'Active Time',
        unitLabel: 'min',
        formatAxis: (v) => `${formatInteger(Math.round(v))}m`,
        formatTooltip: (pt) => pt.formatted || `${formatDecimal(pt.value, 1)} min`,
      };
    case METRIC_INDEX.DISTANCE: {
      if (unit === DISTANCE_UNITS.METER) {
        return {
          index: METRIC_INDEX.DISTANCE,
          key: 'distance',
          label: 'Distance',
          unitLabel: 'm',
          formatAxis: (v) => (v >= 1000 ? `${formatDecimal(v / 1000, 1)}k` : formatInteger(Math.round(v))),
          formatTooltip: (pt) => `${pt.formatted ?? formatInteger(pt.value)} m`,
        };
      }
      const unitLabel = unit === DISTANCE_UNITS.MILE ? 'mi' : 'km';
      return {
        index: METRIC_INDEX.DISTANCE,
        key: 'distance',
        label: 'Distance',
        unitLabel,
        formatAxis: (v) => formatDecimal(v, v < 10 ? 1 : 0),
        formatTooltip: (pt) => `${pt.formatted ?? formatDecimal(pt.value, 2)} ${unitLabel}`,
      };
    }
    case METRIC_INDEX.SPEED: {
      const unitLabel = unit === DISTANCE_UNITS.MILE ? 'mph' : 'km/h';
      return {
        index: METRIC_INDEX.SPEED,
        key: 'speed',
        label: 'Avg Speed',
        unitLabel,
        formatAxis: (v) => formatDecimal(v, 1),
        formatTooltip: (pt) => `${pt.formatted ?? formatDecimal(pt.value, 1)} ${unitLabel}`,
      };
    }
    case METRIC_INDEX.STEPS:
    default:
      return {
        index: METRIC_INDEX.STEPS,
        key: 'steps',
        label: 'Steps',
        unitLabel: 'steps',
        formatAxis: (v) => (v >= 1000 ? `${formatDecimal(v / 1000, v % 1000 === 0 ? 0 : 1)}k` : formatInteger(Math.round(v))),
        formatTooltip: (pt) => `${pt.formatted ?? formatInteger(pt.value)} steps`,
      };
  }
}

export function niceYAxis(maxValue, tickCount = 4) {
  const safeMax = Number.isFinite(maxValue) && maxValue > 0 ? maxValue : 10;
  const roughStep = safeMax / Math.max(1, tickCount);
  const mag = 10 ** Math.floor(Math.log10(roughStep));
  const norm = roughStep / mag;
  let niceNorm = 10;
  if (norm <= 1) niceNorm = 1;
  else if (norm <= 2) niceNorm = 2;
  else if (norm <= 2.5) niceNorm = 2.5;
  else if (norm <= 5) niceNorm = 5;
  const step = niceNorm * mag;
  const yMax = Math.max(step, Math.ceil(safeMax / step) * step);
  const ticks = [];
  for (let v = 0; v <= yMax + step * 1e-6; v += step) {
    ticks.push(Number(v.toFixed(6)));
  }
  return { yMin: 0, yMax, step, ticks };
}

function clampTooltip({ anchorX, anchorY, titleText, valueText, plotLeft, plotRight, plotTop }) {
  const charLen = Math.max(String(titleText).length, String(valueText).length);
  const boxWidth = Math.max(92, Math.min(200, charLen * 7.6 + 24));
  const boxHeight = 40;
  const desiredLeft = anchorX - boxWidth / 2;
  const minLeft = plotLeft;
  const maxLeft = Math.max(plotLeft, plotRight - boxWidth);
  const left = Math.max(minLeft, Math.min(maxLeft, desiredLeft));

  let align = 'center';
  if (left <= minLeft + 0.5 && desiredLeft < minLeft) align = 'left';
  else if (left >= maxLeft - 0.5 && desiredLeft > maxLeft) align = 'right';

  const top = Math.max(4, Math.min(plotTop + 120, anchorY - boxHeight - 10));
  return {
    x: left,
    y: top,
    width: boxWidth,
    height: boxHeight,
    textX: left + boxWidth / 2,
    align,
    titleText,
    valueText,
  };
}

function formatShortBarTitle(dateKey) {
  try {
    const dt = fromDateKey(dateKey);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return `${SHORT_WEEKDAYS[dt.getDay()]}, ${months[dt.getMonth()]} ${dt.getDate()}`;
  } catch {
    return String(dateKey || '');
  }
}

function formatWeekTickLabel(dateKey, compact = false) {
  try {
    const dt = fromDateKey(dateKey);
    const wd = SHORT_WEEKDAYS[dt.getDay()];
    return compact ? wd.slice(0, 2) : `${wd} ${dt.getDate()}`;
  } catch {
    return String(dateKey || '');
  }
}

function formatMonthDayNumber(dateKey) {
  try {
    return String(fromDateKey(dateKey).getDate());
  } catch {
    return '';
  }
}

/**
 * Pure geometry builder for Day (cumulative line) and Week/Month (bar) charts.
 */
export function prepareChartGeometry({
  mode = 'day',
  points = [],
  bars = [],
  metricIndex = METRIC_INDEX.STEPS,
  distanceUnit = DISTANCE_UNITS.KILOMETER,
  metricMeta = null,
  width = 640,
  height = 230,
  selectedIndex = null,
} = {}) {
  const safeWidth = Math.max(280, Math.round(Number(width) || 640));
  const safeHeight = Math.max(180, Math.round(Number(height) || 230));
  const meta = metricMeta || getMetricMeta(metricIndex, distanceUnit);
  const pad = { l: 50, r: 16, t: 48, b: 30 };
  const plotW = Math.max(100, safeWidth - pad.l - pad.r);
  const plotH = Math.max(80, safeHeight - pad.t - pad.b);

  if (mode === 'day') {
    const list = Array.isArray(points) ? points : [];
    const n = Math.max(2, list.length);
    const visibleValues = list.filter((p) => !p.isFuture).map((p) => Number(p.value) || 0);
    const maxVal = visibleValues.length ? Math.max(...visibleValues) : 0;
    const scale = niceYAxis(maxVal > 0 ? maxVal : (meta.index === METRIC_INDEX.STEPS ? 1000 : 10), 4);

    const xAt = (idx) => pad.l + (idx / (n - 1)) * plotW;
    const yAt = (val) => pad.t + (1 - Math.max(0, Math.min(scale.yMax, val)) / scale.yMax) * plotH;

    const mappedPoints = list.map((pt, idx) => {
      const value = Number(pt.value) || 0;
      const selectable = !pt.isFuture;
      return {
        index: idx,
        hour: pt.hour ?? idx,
        label: pt.label ?? `${String(idx).padStart(2, '0')}:00`,
        value,
        formatted: pt.formatted ?? String(value),
        isFuture: Boolean(pt.isFuture),
        selectable,
        x: xAt(idx),
        y: yAt(value),
      };
    });

    const plotted = mappedPoints.filter((p) => !p.isFuture);
    const linePath = plotted.length
      ? plotted.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ')
      : '';

    const baselineY = pad.t + plotH;
    const areaPath = plotted.length >= 2
      ? `${linePath} L${plotted[plotted.length - 1].x.toFixed(2)},${baselineY.toFixed(2)} L${plotted[0].x.toFixed(2)},${baselineY.toFixed(2)} Z`
      : '';

    const xTicks = DAY_X_TICKS
      .filter((h) => h < list.length)
      .map((h) => ({
        hour: h,
        x: xAt(h),
        label: `${String(h).padStart(2, '0')}:00`,
      }));

    const yTicks = scale.ticks.map((v) => ({
      value: v,
      y: yAt(v),
      label: meta.formatAxis(v),
    }));

    let tooltip = null;
    if (
      selectedIndex != null
      && Number.isInteger(selectedIndex)
      && selectedIndex >= 0
      && selectedIndex < mappedPoints.length
      && mappedPoints[selectedIndex].selectable
    ) {
      const sel = mappedPoints[selectedIndex];
      tooltip = clampTooltip({
        anchorX: sel.x,
        anchorY: sel.y,
        titleText: sel.label,
        valueText: meta.formatTooltip(sel),
        plotLeft: pad.l,
        plotRight: safeWidth - pad.r,
        plotTop: pad.t,
      });
    }

    return {
      mode: 'day',
      width: safeWidth,
      height: safeHeight,
      pad,
      plotW,
      plotH,
      baselineY,
      metricMeta: meta,
      yScale: scale,
      yTicks,
      xTicks,
      points: mappedPoints,
      plottedCount: plotted.length,
      linePath,
      areaPath,
      selectedIndex: tooltip ? selectedIndex : null,
      tooltip,
    };
  }

  // Week or Month vertical bar chart
  const list = Array.isArray(bars) ? bars : [];
  const n = Math.max(1, list.length);
  const maxVal = list.reduce((acc, b) => Math.max(acc, Number(b.value) || 0), 0);
  const scale = niceYAxis(maxVal > 0 ? maxVal : (meta.index === METRIC_INDEX.STEPS ? 1000 : 10), 4);

  // SPEC §7.2: horizontal gap between adjacent bars = 0.2 * barWidth
  // Total width occupied by N bars and (N - 1) gaps: N * b + (N - 1) * 0.2 * b = (1.2 * N - 0.2) * b
  const outerInset = mode === 'week' ? Math.min(18, plotW * 0.04) : Math.min(8, plotW * 0.02);
  const usableW = Math.max(40, plotW - outerInset * 2);
  const denom = 1.2 * n - 0.2;
  const barWidth = usableW / denom;
  const barGap = 0.2 * barWidth;
  const startX = pad.l + outerInset;
  const baselineY = pad.t + plotH;

  const yAt = (val) => pad.t + (1 - Math.max(0, Math.min(scale.yMax, val)) / scale.yMax) * plotH;

  // Smart X-axis label stride for narrow viewports in Month mode
  const minLabelPx = mode === 'week' ? 38 : 22;
  const labelStride = mode === 'week'
    ? 1
    : Math.max(1, Math.ceil(minLabelPx / Math.max(1, barWidth + barGap)));
  const compactWeek = mode === 'week' && (barWidth + barGap) < 52;

  const mappedBars = list.map((bar, idx) => {
    const value = Number(bar.value) || 0;
    const steps = Number(bar.steps) || 0;
    const isFuture = Boolean(bar.isFuture);
    // SPEC §7.2: disable selection on future dates beyond today (unless future rows contain data)
    const selectable = !isFuture || value > 0 || steps > 0;
    const x = startX + idx * (barWidth + barGap);
    const y = yAt(value);
    const h = value > 0 ? Math.max(2, baselineY - y) : 0;
    const topY = baselineY - h;

    let xLabel = '';
    if (mode === 'week') {
      xLabel = formatWeekTickLabel(bar.dateKey, compactWeek);
    } else {
      const dayNum = formatMonthDayNumber(bar.dateKey);
      const isLast = idx === list.length - 1;
      if (idx % labelStride === 0 || (isLast && (list.length - 1) % labelStride >= Math.ceil(labelStride / 2))) {
        xLabel = dayNum;
      }
    }

    return {
      index: idx,
      dateKey: bar.dateKey,
      value,
      formatted: bar.formatted ?? String(value),
      steps,
      isFuture,
      selectable,
      x,
      centerX: x + barWidth / 2,
      y: topY,
      width: barWidth,
      height: h,
      xLabel,
      tooltipTitle: formatShortBarTitle(bar.dateKey),
    };
  });

  const yTicks = scale.ticks.map((v) => ({
    value: v,
    y: yAt(v),
    label: meta.formatAxis(v),
  }));

  let tooltip = null;
  if (
    selectedIndex != null
    && Number.isInteger(selectedIndex)
    && selectedIndex >= 0
    && selectedIndex < mappedBars.length
    && mappedBars[selectedIndex].selectable
  ) {
    const sel = mappedBars[selectedIndex];
    tooltip = clampTooltip({
      anchorX: sel.centerX,
      anchorY: sel.y,
      titleText: sel.tooltipTitle,
      valueText: meta.formatTooltip(sel),
      plotLeft: pad.l,
      plotRight: safeWidth - pad.r,
      plotTop: pad.t,
    });
  }

  return {
    mode,
    width: safeWidth,
    height: safeHeight,
    pad,
    plotW,
    plotH,
    baselineY,
    barWidth,
    barGap,
    labelStride,
    metricMeta: meta,
    yScale: scale,
    yTicks,
    bars: mappedBars,
    selectedIndex: tooltip ? selectedIndex : null,
    tooltip,
  };
}

function svgEl(tag, attrs = {}, parent = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v != null) node.setAttribute(k, String(v));
  }
  if (parent) parent.appendChild(node);
  return node;
}

function renderTooltipSvg(svg, tooltip) {
  if (!tooltip) return;
  const g = svgEl('g', { class: 'ped-chart-tooltip', 'pointer-events': 'none' }, svg);
  svgEl('rect', {
    x: tooltip.x.toFixed(1),
    y: tooltip.y.toFixed(1),
    width: tooltip.width.toFixed(1),
    height: tooltip.height.toFixed(1),
    rx: 8,
    class: 'ped-chart-tt-bg',
  }, g);
  const title = svgEl('text', {
    x: tooltip.textX.toFixed(1),
    y: (tooltip.y + 15).toFixed(1),
    'text-anchor': 'middle',
    class: 'ped-chart-tt-title',
  }, g);
  title.textContent = tooltip.titleText;

  const val = svgEl('text', {
    x: tooltip.textX.toFixed(1),
    y: (tooltip.y + 31).toFixed(1),
    'text-anchor': 'middle',
    class: 'ped-chart-tt-val',
  }, g);
  val.textContent = tooltip.valueText;
}

export function renderDayCumulativeChart(container, {
  points = [],
  metricMeta,
  metricIndex = METRIC_INDEX.STEPS,
  distanceUnit = DISTANCE_UNITS.KILOMETER,
  selectedIndex = null,
  onSelect = null,
  height = 230,
} = {}) {
  if (!container) return null;
  container.innerHTML = '';
  const width = Math.max(300, Math.round(container.clientWidth || 640));
  const geom = prepareChartGeometry({
    mode: 'day',
    points,
    metricMeta,
    metricIndex,
    distanceUnit,
    width,
    height,
    selectedIndex,
  });

  const gradId = `pedAreaGrad-${Math.random().toString(36).slice(2, 8)}`;
  const svg = svgEl('svg', {
    viewBox: `0 0 ${geom.width} ${geom.height}`,
    width: '100%',
    height: geom.height,
    class: 'ped-chart-svg',
    role: 'img',
    'aria-label': `Daily cumulative ${geom.metricMeta.label} chart`,
  }, container);

  const defs = svgEl('defs', {}, svg);
  const lg = svgEl('linearGradient', { id: gradId, x1: '0', y1: '0', x2: '0', y2: '1' }, defs);
  svgEl('stop', { offset: '0%', 'stop-color': 'var(--accent)', 'stop-opacity': '0.28' }, lg);
  svgEl('stop', { offset: '100%', 'stop-color': 'var(--accent)', 'stop-opacity': '0.02' }, lg);

  // Horizontal gridlines & Y-axis labels
  for (const tick of geom.yTicks) {
    svgEl('line', {
      x1: geom.pad.l,
      x2: geom.width - geom.pad.r,
      y1: tick.y.toFixed(1),
      y2: tick.y.toFixed(1),
      class: tick.value === 0 ? 'ped-chart-axis-line' : 'ped-chart-grid',
    }, svg);
    const lbl = svgEl('text', {
      x: geom.pad.l - 8,
      y: (tick.y + 4).toFixed(1),
      'text-anchor': 'end',
      class: 'ped-chart-axis-text',
    }, svg);
    lbl.textContent = tick.label;
  }

  // Vertical gridlines & X-axis labels at 0, 6, 12, 18, 24
  for (const tick of geom.xTicks) {
    svgEl('line', {
      x1: tick.x.toFixed(1),
      x2: tick.x.toFixed(1),
      y1: geom.pad.t,
      y2: geom.baselineY,
      class: 'ped-chart-grid',
      opacity: '0.55',
    }, svg);
    const anchor = tick.hour === 0 ? 'start' : tick.hour === 24 ? 'end' : 'middle';
    const lbl = svgEl('text', {
      x: tick.x.toFixed(1),
      y: geom.height - 8,
      'text-anchor': anchor,
      class: 'ped-chart-axis-text',
    }, svg);
    lbl.textContent = tick.label;
  }

  // Filled area + polyline
  if (geom.areaPath) {
    svgEl('path', { d: geom.areaPath, fill: `url(#${gradId})` }, svg);
  }
  if (geom.linePath) {
    svgEl('path', { d: geom.linePath, class: 'ped-chart-line' }, svg);
  }

  // Selected vertical guide
  if (geom.selectedIndex != null) {
    const sel = geom.points[geom.selectedIndex];
    svgEl('line', {
      x1: sel.x.toFixed(1),
      x2: sel.x.toFixed(1),
      y1: geom.pad.t,
      y2: geom.baselineY,
      class: 'ped-chart-guide',
    }, svg);
  }

  // Points & touch hit columns
  const hitW = geom.plotW / Math.max(1, geom.points.length - 1);
  for (const pt of geom.points) {
    if (!pt.isFuture) {
      const isSelected = pt.index === geom.selectedIndex;
      svgEl('circle', {
        cx: pt.x.toFixed(1),
        cy: pt.y.toFixed(1),
        r: isSelected ? 5.5 : 2.6,
        class: `ped-chart-dot${isSelected ? ' is-selected' : ''}`,
      }, svg);
    }

    const hit = svgEl('rect', {
      x: Math.max(geom.pad.l - hitW / 2, pt.x - hitW / 2).toFixed(1),
      y: geom.pad.t,
      width: Math.max(10, hitW).toFixed(1),
      height: geom.plotH,
      class: `ped-chart-hit${pt.selectable ? '' : ' is-disabled'}`,
      'data-index': pt.index,
    }, svg);

    if (pt.selectable && typeof onSelect === 'function') {
      hit.addEventListener('click', () => {
        onSelect(geom.selectedIndex === pt.index ? null : pt.index);
      });
    }
  }

  renderTooltipSvg(svg, geom.tooltip);
  return geom;
}


export function renderBarChart(container, {
  bars = [],
  metricMeta,
  metricIndex = METRIC_INDEX.STEPS,
  distanceUnit = DISTANCE_UNITS.KILOMETER,
  selectedIndex = null,
  onSelect = null,
  mode = 'week',
  height = 230,
} = {}) {
  if (!container) return null;
  container.innerHTML = '';
  const width = Math.max(300, Math.round(container.clientWidth || 640));
  const geom = prepareChartGeometry({
    mode,
    bars,
    metricMeta,
    metricIndex,
    distanceUnit,
    width,
    height,
    selectedIndex,
  });

  const svg = svgEl('svg', {
    viewBox: `0 0 ${geom.width} ${geom.height}`,
    width: '100%',
    height: geom.height,
    class: 'ped-chart-svg',
    role: 'img',
    'aria-label': `${mode === 'month' ? 'Monthly' : 'Weekly'} ${geom.metricMeta.label} bar chart`,
  }, container);

  for (const tick of geom.yTicks) {
    svgEl('line', {
      x1: geom.pad.l,
      x2: geom.width - geom.pad.r,
      y1: tick.y.toFixed(1),
      y2: tick.y.toFixed(1),
      class: tick.value === 0 ? 'ped-chart-axis-line' : 'ped-chart-grid',
    }, svg);
    const lbl = svgEl('text', {
      x: geom.pad.l - 8,
      y: (tick.y + 4).toFixed(1),
      'text-anchor': 'end',
      class: 'ped-chart-axis-text',
    }, svg);
    lbl.textContent = tick.label;
  }

  const rx = Math.min(5, Math.max(1.5, geom.barWidth * 0.2));

  for (const bar of geom.bars) {
    const isSelected = bar.index === geom.selectedIndex;
    const barHeight = bar.height > 0 ? bar.height : (bar.isFuture ? 2 : 1.5);
    const barY = geom.baselineY - barHeight;

    svgEl('rect', {
      x: bar.x.toFixed(2),
      y: barY.toFixed(2),
      width: Math.max(1, bar.width).toFixed(2),
      height: barHeight.toFixed(2),
      rx: rx.toFixed(1),
      class: `ped-chart-bar${isSelected ? ' is-selected' : ''}${bar.isFuture && !bar.selectable ? ' is-future' : ''}`,
      'data-index': bar.index,
      'data-date': bar.dateKey,
    }, svg);

    if (bar.xLabel) {
      const lbl = svgEl('text', {
        x: bar.centerX.toFixed(1),
        y: geom.height - 8,
        'text-anchor': 'middle',
        class: 'ped-chart-axis-text',
      }, svg);
      lbl.textContent = bar.xLabel;
    }

    const hit = svgEl('rect', {
      x: (bar.x - geom.barGap / 2).toFixed(2),
      y: geom.pad.t,
      width: (bar.width + geom.barGap).toFixed(2),
      height: geom.plotH,
      class: `ped-chart-hit${bar.selectable ? '' : ' is-disabled'}`,
      'data-index': bar.index,
    }, svg);

    if (bar.selectable && typeof onSelect === 'function') {
      hit.addEventListener('click', () => {
        onSelect(geom.selectedIndex === bar.index ? null : bar.index);
      });
    }
  }

  renderTooltipSvg(svg, geom.tooltip);
  return geom;
}

/**
 * Computes value & formatted string for a single precision bin (15m or 1m)
 * across any of the 5 pedometer metrics.
 */
function evaluatePrecisionBinMetric(bin, metricIndex, profile, distanceUnit) {
  const steps = Number(bin.steps) || 0;
  const durMs = Number(bin.activeDurationMs) || 0;
  switch (Number(metricIndex)) {
    case METRIC_INDEX.CALORIES: {
      const kcal = profile ? computeCaloriesKcal(steps, durMs, profile) : 0;
      return { value: kcal, formatted: formatDecimal(kcal, 1) };
    }
    case METRIC_INDEX.DURATION: {
      const mins = durMs / 60_000;
      return { value: mins, formatted: formatDurationHMS(durMs) };
    }
    case METRIC_INDEX.DISTANCE: {
      const d = profile ? computeDistance(steps, profile, distanceUnit) : { rawValue: 0, formatted: '0.00' };
      return { value: d.rawValue, formatted: d.formatted };
    }
    case METRIC_INDEX.SPEED: {
      const sp = profile ? computeSpeed(steps, durMs, profile, distanceUnit) : { rawValue: 0, formatted: '0.0' };
      return { value: sp.rawValue, formatted: sp.formatted };
    }
    case METRIC_INDEX.STEPS:
    default:
      return { value: steps, formatted: formatInteger(steps) };
  }
}

/**
 * Pure geometry builder for high-resolution Day precision charts (`binSizeMin`: 15 or 1).
 * Renders 96 bars for 15-minute resolution or 1440 slim sparkline bars for 1-minute resolution,
 * with future-time masking, edge-clamped tooltips, and manually-edited hour bands.
 */
export function preparePrecisionChartGeometry({
  buckets = [],
  binSizeMin = 15,
  profile = null,
  metricIndex = METRIC_INDEX.STEPS,
  distanceUnit = DISTANCE_UNITS.KILOMETER,
  metricMeta = null,
  maxMinute = 1440,
  manuallyAdjustedHours = null,
  width = 640,
  height = 230,
  selectedIndex = null,
} = {}) {
  const safeBinSize = Number(binSizeMin) === 1 ? 1 : 15;
  const safeWidth = Math.max(280, Math.round(Number(width) || 640));
  const safeHeight = Math.max(180, Math.round(Number(height) || 230));
  const meta = metricMeta || getMetricMeta(metricIndex, distanceUnit);
  const pad = { l: 50, r: 16, t: 48, b: 30 };
  const plotW = Math.max(100, safeWidth - pad.l - pad.r);
  const plotH = Math.max(80, safeHeight - pad.t - pad.b);
  const baselineY = pad.t + plotH;

  const rawBins = aggregateMinuteBins(buckets, safeBinSize, { cumulative: false });
  const n = rawBins.length; // 96 for 15m, 1440 for 1m
  const safeMaxMin = Math.max(0, Math.min(1440, Number(maxMinute) ?? 1440));
  const editedSet = manuallyAdjustedHours instanceof Set
    ? manuallyAdjustedHours
    : new Set(Array.isArray(manuallyAdjustedHours) ? manuallyAdjustedHours : []);

  const evaluated = rawBins.map((b) => {
    const isFuture = b.startMinute >= safeMaxMin && b.steps === 0;
    const m = evaluatePrecisionBinMetric(b, metricIndex, profile, distanceUnit);
    const hour = Math.floor(b.startMinute / 60);
    return {
      ...b,
      hour,
      value: m.value,
      formatted: m.formatted,
      isFuture,
      isManuallyAdjusted: editedSet.has(hour),
      selectable: !isFuture,
    };
  });

  const maxVal = evaluated.reduce((acc, b) => Math.max(acc, b.isFuture ? 0 : b.value), 0);
  const defaultMax = meta.index === METRIC_INDEX.STEPS
    ? (safeBinSize === 1 ? 100 : 500)
    : 10;
  const scale = niceYAxis(maxVal > 0 ? maxVal : defaultMax, 4);
  const yAt = (val) => pad.t + (1 - Math.max(0, Math.min(scale.yMax, val)) / scale.yMax) * plotH;

  const slotW = plotW / n;
  const barGap = safeBinSize === 1 ? 0 : Math.min(2, slotW * 0.18);
  const barWidth = Math.max(0.8, slotW - barGap);

  const mappedBins = evaluated.map((b, idx) => {
    const x = pad.l + idx * slotW + barGap / 2;
    const y = yAt(b.value);
    const h = b.value > 0 ? Math.max(2, baselineY - y) : 0;
    const rangeLabel = safeBinSize === 1
      ? formatMinuteOfDay(b.startMinute)
      : `${formatMinuteOfDay(b.startMinute)}–${formatMinuteOfDay(b.endMinute)}`;
    return {
      index: idx,
      startMinute: b.startMinute,
      endMinute: b.endMinute,
      hour: b.hour,
      steps: b.steps,
      activeDurationMs: b.activeDurationMs,
      value: b.value,
      formatted: b.formatted,
      isFuture: b.isFuture,
      isManuallyAdjusted: b.isManuallyAdjusted,
      selectable: b.selectable,
      x,
      centerX: pad.l + (idx + 0.5) * slotW,
      y: baselineY - h,
      width: barWidth,
      height: h,
      tooltipTitle: rangeLabel,
    };
  });

  const xTicks = DAY_X_TICKS.map((h) => ({
    hour: h,
    x: pad.l + (h / 24) * plotW,
    label: `${String(h).padStart(2, '0')}:00`,
  }));

  const yTicks = scale.ticks.map((v) => ({
    value: v,
    y: yAt(v),
    label: meta.formatAxis(v),
  }));

  // Edited hour highlight bands
  const editedBands = [];
  for (const hr of editedSet) {
    if (Number.isInteger(hr) && hr >= 0 && hr < 24) {
      editedBands.push({
        hour: hr,
        x: pad.l + (hr / 24) * plotW,
        width: plotW / 24,
      });
    }
  }

  let tooltip = null;
  if (
    selectedIndex != null
    && Number.isInteger(selectedIndex)
    && selectedIndex >= 0
    && selectedIndex < mappedBins.length
    && mappedBins[selectedIndex].selectable
  ) {
    const sel = mappedBins[selectedIndex];
    tooltip = clampTooltip({
      anchorX: sel.centerX,
      anchorY: sel.height > 0 ? sel.y : baselineY - 12,
      titleText: sel.tooltipTitle + (sel.isManuallyAdjusted ? ' • Edited' : ''),
      valueText: meta.formatTooltip(sel),
      plotLeft: pad.l,
      plotRight: safeWidth - pad.r,
      plotTop: pad.t,
    });
  }

  return {
    mode: safeBinSize === 1 ? 'day-1m' : 'day-15m',
    binSizeMin: safeBinSize,
    width: safeWidth,
    height: safeHeight,
    pad,
    plotW,
    plotH,
    baselineY,
    slotW,
    barWidth,
    metricMeta: meta,
    yScale: scale,
    yTicks,
    xTicks,
    editedBands,
    bins: mappedBins,
    activeBinCount: mappedBins.filter((b) => b.value > 0).length,
    selectedIndex: tooltip ? selectedIndex : null,
    tooltip,
  };
}

export function renderDayPrecisionChart(container, {
  buckets = [],
  binSizeMin = 15,
  profile = null,
  metricMeta = null,
  metricIndex = METRIC_INDEX.STEPS,
  distanceUnit = DISTANCE_UNITS.KILOMETER,
  maxMinute = 1440,
  manuallyAdjustedHours = null,
  selectedIndex = null,
  onSelect = null,
  height = 230,
} = {}) {
  if (!container) return null;
  container.innerHTML = '';
  const width = Math.max(300, Math.round(container.clientWidth || 640));
  const geom = preparePrecisionChartGeometry({
    buckets,
    binSizeMin,
    profile,
    metricMeta,
    metricIndex,
    distanceUnit,
    maxMinute,
    manuallyAdjustedHours,
    width,
    height,
    selectedIndex,
  });

  const svg = svgEl('svg', {
    viewBox: `0 0 ${geom.width} ${geom.height}`,
    width: '100%',
    height: geom.height,
    class: 'ped-chart-svg',
    role: 'img',
    'aria-label': `Daily ${geom.binSizeMin}-minute ${geom.metricMeta.label} chart`,
  }, container);

  // Subtle shaded vertical bands for manually edited hours
  for (const band of geom.editedBands) {
    svgEl('rect', {
      x: band.x.toFixed(1),
      y: geom.pad.t,
      width: band.width.toFixed(1),
      height: geom.plotH,
      class: 'ped-chart-edited-band',
    }, svg);
  }

  // Horizontal gridlines & Y-axis labels
  for (const tick of geom.yTicks) {
    svgEl('line', {
      x1: geom.pad.l,
      x2: geom.width - geom.pad.r,
      y1: tick.y.toFixed(1),
      y2: tick.y.toFixed(1),
      class: tick.value === 0 ? 'ped-chart-axis-line' : 'ped-chart-grid',
    }, svg);
    const lbl = svgEl('text', {
      x: geom.pad.l - 8,
      y: (tick.y + 4).toFixed(1),
      'text-anchor': 'end',
      class: 'ped-chart-axis-text',
    }, svg);
    lbl.textContent = tick.label;
  }

  // Vertical gridlines & X-axis labels at 0, 6, 12, 18, 24
  for (const tick of geom.xTicks) {
    svgEl('line', {
      x1: tick.x.toFixed(1),
      x2: tick.x.toFixed(1),
      y1: geom.pad.t,
      y2: geom.baselineY,
      class: 'ped-chart-grid',
      opacity: '0.55',
    }, svg);
    const anchor = tick.hour === 0 ? 'start' : tick.hour === 24 ? 'end' : 'middle';
    const lbl = svgEl('text', {
      x: tick.x.toFixed(1),
      y: geom.height - 8,
      'text-anchor': anchor,
      class: 'ped-chart-axis-text',
    }, svg);
    lbl.textContent = tick.label;
  }

  // Draw bars (for 1m mode, only emit SVG rects for non-zero bins + selected bin to stay blazingly fast)
  const rx = geom.binSizeMin === 1 ? 0.5 : Math.min(3, geom.barWidth * 0.25);
  for (const bin of geom.bins) {
    const isSelected = bin.index === geom.selectedIndex;
    if (geom.binSizeMin === 1 && bin.height <= 0 && !isSelected) continue;
    const barH = bin.height > 0 ? bin.height : (isSelected ? 4 : (bin.isFuture ? 0 : 1));
    if (barH <= 0) continue;
    svgEl('rect', {
      x: bin.x.toFixed(2),
      y: (geom.baselineY - barH).toFixed(2),
      width: Math.max(geom.binSizeMin === 1 ? 1.4 : 1.5, bin.width).toFixed(2),
      height: barH.toFixed(2),
      rx: rx.toFixed(1),
      class: `ped-chart-bar${isSelected ? ' is-selected' : ''}${bin.isFuture ? ' is-future' : ''}`,
      'data-index': bin.index,
    }, svg);
  }

  if (geom.selectedIndex != null) {
    const sel = geom.bins[geom.selectedIndex];
    svgEl('line', {
      x1: sel.centerX.toFixed(1),
      x2: sel.centerX.toFixed(1),
      y1: geom.pad.t,
      y2: geom.baselineY,
      class: 'ped-chart-guide',
    }, svg);
  }

  // Pointer overlay for crisp tap/click inspection (works cleanly for both 96 and 1440 bins)
  const overlay = svgEl('rect', {
    x: geom.pad.l,
    y: geom.pad.t,
    width: geom.plotW,
    height: geom.plotH,
    class: 'ped-chart-hit',
  }, svg);

  if (typeof onSelect === 'function') {
    overlay.addEventListener('click', (ev) => {
      const rect = svg.getBoundingClientRect();
      if (!rect.width) return;
      const svgX = ((ev.clientX - rect.left) / rect.width) * geom.width;
      const rel = Math.max(0, Math.min(geom.plotW - 0.01, svgX - geom.pad.l));
      let idx = Math.floor(rel / geom.slotW);
      idx = Math.max(0, Math.min(geom.bins.length - 1, idx));

      // In 1-minute mode, snap to nearest active minute within ±4 minutes if user tapped near a spike
      if (geom.binSizeMin === 1 && geom.bins[idx].value === 0) {
        let bestIdx = idx;
        let bestDist = 5;
        for (let d = 1; d <= 4; d += 1) {
          if (idx - d >= 0 && geom.bins[idx - d].value > 0 && d < bestDist) {
            bestIdx = idx - d;
            bestDist = d;
          }
          if (idx + d < geom.bins.length && geom.bins[idx + d].value > 0 && d < bestDist) {
            bestIdx = idx + d;
            bestDist = d;
          }
        }
        idx = bestIdx;
      }

      if (geom.bins[idx]?.selectable) {
        onSelect(geom.selectedIndex === idx ? null : idx);
      }
    });
  }

  renderTooltipSvg(svg, geom.tooltip);
  return geom;
}
