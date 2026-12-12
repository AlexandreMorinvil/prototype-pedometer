/**
 * Screenshot & Summary Share renderer (SPEC §7.3).
 *
 * Renders a crisp summary card (date header + rasterized current SVG chart +
 * all 5 metric values, cleanly excluding top nav and START/STOP controls) to
 * an offscreen <canvas>, exports JPEG (quality 0.95), and delegates either to
 * Capacitor `shareNativeScreenshot` on Android or Web Share / file download in browser.
 */
import { formatInteger } from '../shared/pedometer-metrics.js';

function getThemeColors() {
  const cs = getComputedStyle(document.documentElement);
  const read = (v, fb) => (cs.getPropertyValue(v).trim() || fb);
  const isDark = document.documentElement.dataset.theme === 'dark';
  return {
    isDark,
    bg: read('--bg', isDark ? '#120f17' : '#f6f4f7'),
    card: read('--card', isDark ? '#1b1722' : '#ffffff'),
    text: read('--text', isDark ? '#ece7f2' : '#1f1726'),
    muted: read('--muted', isDark ? '#9c91a8' : '#6e6478'),
    border: read('--border', isDark ? '#2e2838' : '#e6e0eb'),
    accent: read('--accent', isDark ? '#f0525e' : '#c82333'),
    accentSoft: read('--accent-soft', isDark ? '#2e191d' : '#fdf0f1'),
  };
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function serializeStyledSvg(svgEl, colors) {
  const clone = svgEl.cloneNode(true);
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');

  const style = document.createElementNS('http://www.w3.org/2000/svg', 'style');
  style.textContent = `
    .ped-chart-grid { stroke: ${colors.border}; stroke-width: 1; stroke-dasharray: 3 3; }
    .ped-chart-axis-line { stroke: ${colors.border}; stroke-width: 1; }
    .ped-chart-axis-text { fill: ${colors.muted}; font-family: system-ui, -apple-system, sans-serif; font-size: 11px; font-weight: 500; }
    .ped-chart-line { fill: none; stroke: ${colors.accent}; stroke-width: 2.6; stroke-linecap: round; stroke-linejoin: round; }
    .ped-chart-guide { stroke: ${colors.accent}; stroke-width: 1.25; stroke-dasharray: 3 3; opacity: .7; }
    .ped-chart-dot { fill: ${colors.card}; stroke: ${colors.accent}; stroke-width: 2.2; }
    .ped-chart-dot.is-selected { fill: ${colors.accent}; stroke: ${colors.card}; stroke-width: 2.5; }
    .ped-chart-bar { fill: ${colors.accent}; opacity: 0.72; }
    .ped-chart-bar.is-selected { fill: ${colors.accent}; opacity: 1; }
    .ped-chart-bar.is-future { fill: ${colors.border}; opacity: 0.45; }
    .ped-chart-hit { fill: transparent; }
    .ped-chart-tt-bg { fill: ${colors.text}; }
    .ped-chart-tt-title { fill: ${colors.bg}; opacity: 0.78; font-family: system-ui, -apple-system, sans-serif; font-size: 10.5px; font-weight: 600; }
    .ped-chart-tt-val { fill: ${colors.bg}; font-family: system-ui, -apple-system, sans-serif; font-size: 12.5px; font-weight: 800; }
  `;
  clone.insertBefore(style, clone.firstChild);

  let raw = new XMLSerializer().serializeToString(clone);
  raw = raw.replaceAll('var(--accent)', colors.accent);
  raw = raw.replaceAll('var(--card)', colors.card);
  raw = raw.replaceAll('var(--border)', colors.border);
  raw = raw.replaceAll('var(--muted)', colors.muted);
  raw = raw.replaceAll('var(--text)', colors.text);
  return raw;
}

function rasterizeSvgToImage(svgEl, colors) {
  return new Promise((resolve) => {
    if (!svgEl) {
      resolve(null);
      return;
    }
    const rawSvg = serializeStyledSvg(svgEl, colors);
    const blob = new Blob([rawSvg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

/**
 * Generates a JPEG data URL (quality 0.95) for the summary share card.
 */
export async function renderShareCardJpeg({
  dateTitle,
  tabLabel,
  metricLabel,
  summary,
  chartSvg,
}) {
  const colors = getThemeColors();
  const W = 960;
  const H = 1080;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');

  // Background
  ctx.fillStyle = colors.bg;
  ctx.fillRect(0, 0, W, H);

  // Header strip
  const pad = 44;
  ctx.fillStyle = colors.accent;
  drawRoundedRect(ctx, pad, pad, 46, 46, 13);
  ctx.fill();

  ctx.fillStyle = '#ffffff';
  ctx.font = '800 24px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('P', pad + 23, pad + 24);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = colors.text;
  ctx.font = '800 30px system-ui, -apple-system, sans-serif';
  ctx.fillText('Pedometer', pad + 62, pad + 26);
  ctx.fillStyle = colors.muted;
  ctx.font = '600 20px system-ui, -apple-system, sans-serif';
  ctx.fillText(`${tabLabel} Summary • ${dateTitle}`, pad + 62, pad + 52);

  // Chart card
  const chartCardY = 128;
  const chartCardH = 380;
  ctx.fillStyle = colors.card;
  drawRoundedRect(ctx, pad, chartCardY, W - pad * 2, chartCardH, 22);
  ctx.fill();
  ctx.strokeStyle = colors.border;
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = colors.accent;
  ctx.font = '700 20px system-ui, -apple-system, sans-serif';
  ctx.fillText(`Chart: ${metricLabel}`, pad + 26, chartCardY + 38);

  const chartImg = await rasterizeSvgToImage(chartSvg, colors);
  if (chartImg) {
    ctx.drawImage(chartImg, pad + 18, chartCardY + 54, W - pad * 2 - 36, chartCardH - 72);
  }

  // Hero Steps card
  const heroY = chartCardY + chartCardH + 24;
  const heroH = 166;
  const grad = ctx.createLinearGradient(pad, heroY, W - pad, heroY + heroH);
  grad.addColorStop(0, colors.isDark ? '#63131b' : '#991b1b');
  grad.addColorStop(0.58, colors.isDark ? '#8a1c27' : '#bf1f2f');
  grad.addColorStop(1, colors.isDark ? '#ad2633' : '#dc3545');
  ctx.fillStyle = grad;
  drawRoundedRect(ctx, pad, heroY, W - pad * 2, heroH, 22);
  ctx.fill();

  ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
  ctx.font = '600 22px system-ui, -apple-system, sans-serif';
  ctx.fillText('STEPS', pad + 32, heroY + 48);

  ctx.fillStyle = '#ffffff';
  ctx.font = '800 66px system-ui, -apple-system, sans-serif';
  ctx.fillText(summary.steps.formatted, pad + 32, heroY + 122);
  const stepsWidth = ctx.measureText(summary.steps.formatted).width;
  ctx.fillStyle = 'rgba(255, 255, 255, 0.86)';
  ctx.font = '600 26px system-ui, -apple-system, sans-serif';
  ctx.fillText('steps', pad + 44 + stepsWidth, heroY + 120);

  // 2x2 Secondary Metric Cards
  const gridY = heroY + heroH + 22;
  const gap = 20;
  const cardW = (W - pad * 2 - gap) / 2;
  const cardH = 136;
  const secondary = [
    { label: 'Calories', value: summary.calories.formatted, unit: summary.calories.unitLabel },
    { label: 'Active Time', value: summary.duration.formatted, unit: '' },
    { label: 'Distance', value: summary.distance.formatted, unit: summary.distance.unitLabel },
    { label: 'Avg Speed', value: summary.speed.formatted, unit: summary.speed.unitLabel },
  ];

  secondary.forEach((item, idx) => {
    const col = idx % 2;
    const row = Math.floor(idx / 2);
    const x = pad + col * (cardW + gap);
    const y = gridY + row * (cardH + gap);

    ctx.fillStyle = colors.card;
    drawRoundedRect(ctx, x, y, cardW, cardH, 20);
    ctx.fill();
    ctx.strokeStyle = colors.border;
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.fillStyle = colors.muted;
    ctx.font = '600 20px system-ui, -apple-system, sans-serif';
    ctx.fillText(item.label, x + 26, y + 42);

    ctx.fillStyle = colors.text;
    ctx.font = '800 40px system-ui, -apple-system, sans-serif';
    ctx.fillText(item.value, x + 26, y + 98);
    if (item.unit) {
      const vw = ctx.measureText(item.value).width;
      ctx.fillStyle = colors.muted;
      ctx.font = '600 22px system-ui, -apple-system, sans-serif';
      ctx.fillText(item.unit, x + 34 + vw, y + 96);
    }
  });

  // Footer
  ctx.fillStyle = colors.muted;
  ctx.font = '500 18px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText(`I walked ${formatInteger(summary.steps.rawValue)} steps`, W / 2, H - 24);

  return canvas.toDataURL('image/jpeg', 0.95);
}

function dataUrlToBlob(dataUrl) {
  const [header, b64] = dataUrl.split(',');
  const mime = header.match(/data:([^;]+)/)?.[1] || 'image/jpeg';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

export async function shareSummarySnapshot({
  dateSlug,
  dateTitle,
  tabLabel,
  metricLabel,
  summary,
  chartSvg,
  nativeBridge,
}) {
  const caption = `I walked ${formatInteger(summary.steps.rawValue)} steps`;
  const dataUrl = await renderShareCardJpeg({
    dateTitle,
    tabLabel,
    metricLabel,
    summary,
    chartSvg,
  });

  if (nativeBridge?.isNativeAndroid?.()) {
    const base64 = dataUrl.replace(/^data:image\/jpeg;base64,/, '');
    await nativeBridge.shareNativeScreenshot(base64, caption);
    return { method: 'native', caption };
  }

  const filename = `pedometer-${dateSlug || 'summary'}.jpg`;
  const blob = dataUrlToBlob(dataUrl);

  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function' && typeof File === 'function') {
    const file = new File([blob], filename, { type: 'image/jpeg' });
    if (!navigator.canShare || navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], text: caption, title: 'Pedometer Summary' });
        return { method: 'web-share', filename, caption };
      } catch (err) {
        if (err?.name === 'AbortError') return { method: 'cancelled', filename, caption };
      }
    }
  }

  // Fallback: download JPEG + copy caption to clipboard
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);

  let copied = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(caption);
      copied = true;
    }
  } catch {
    copied = false;
  }

  return { method: 'download', filename, caption, copied };
}
