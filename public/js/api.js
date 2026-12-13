/**
 * HTTP + fetch-based SSE client for /api/v1/* endpoints.
 * Supports configurable base URL and optional Bearer token authentication.
 */
import { getConnectionConfig, resolveBaseUrl } from './config.js';

export class ApiError extends Error {
  constructor(message, { status = 0, code = 'API_ERROR' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

function buildHeaders(cfg, extra = {}) {
  const headers = {
    'X-Client-Id': cfg.clientId,
    ...extra,
  };
  if (cfg.apiToken) {
    headers.Authorization = `Bearer ${cfg.apiToken}`;
  }
  return headers;
}

export async function apiRequest(path, {
  method = 'GET',
  body,
  rawBody,
  contentType,
  responseType = 'json',
  config = null,
  signal,
} = {}) {
  const cfg = config ? { ...getConnectionConfig(), ...config } : getConnectionConfig();
  const baseUrl = resolveBaseUrl(cfg);
  if (baseUrl === null) {
    throw new ApiError('Server URL not configured', { status: 0, code: 'UNCONFIGURED' });
  }

  const extraHeaders = {};
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
    if (contentType) extraHeaders['Content-Type'] = contentType;
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    extraHeaders['Content-Type'] = contentType || 'application/json';
  }

  let res;
  try {
    res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: buildHeaders(cfg, extraHeaders),
      body: payload,
      cache: 'no-store',
      signal,
    });
  } catch (err) {
    throw new ApiError(err?.message || 'Network unreachable', { status: 0, code: 'NETWORK' });
  }

  if (responseType === 'text') {
    const text = await res.text();
    if (!res.ok) {
      throw new ApiError(text || `Server returned ${res.status}`, {
        status: res.status,
        code: res.status === 401 ? 'AUTH' : 'HTTP',
      });
    }
    return text;
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(data.error || `Server returned ${res.status}`, {
      status: res.status,
      code: res.status === 401 ? 'AUTH' : 'HTTP',
    });
  }
  return data;
}

export function checkHealth(overrideConfig = null) {
  return apiRequest('/api/v1/health', { config: overrideConfig });
}

export function postSync({ clientId, lastSyncedRev, mutations }, overrideConfig = null) {
  return apiRequest('/api/v1/sync', {
    method: 'POST',
    body: { clientId, lastSyncedRev, mutations },
    config: overrideConfig,
  });
}

export function exportDocument(overrideConfig = null) {
  return apiRequest('/api/v1/export', { config: overrideConfig });
}

export function importDocument(document, { mode = 'merge', importSettings = true, config = null } = {}) {
  return apiRequest('/api/v1/import', {
    method: 'POST',
    body: { document, mode, importSettings },
    config,
  });
}

export function exportCsv(overrideConfig = null) {
  return apiRequest('/api/v1/export.csv', { responseType: 'text', config: overrideConfig });
}

export function importCsv(csvText, overrideConfig = null) {
  return apiRequest('/api/v1/import-csv', {
    method: 'POST',
    rawBody: csvText,
    contentType: 'text/csv; charset=utf-8',
    config: overrideConfig,
  });
}

export function getPrecisionDay(dateKey, overrideConfig = null) {
  return apiRequest(`/api/v1/precision/${encodeURIComponent(dateKey)}`, {
    config: overrideConfig,
  });
}

export function putPrecisionDay(dateKey, buckets, { merge = true, clientUpdatedAt, config = null } = {}) {
  return apiRequest(`/api/v1/precision/${encodeURIComponent(dateKey)}`, {
    method: 'PUT',
    body: { buckets, merge, ...(clientUpdatedAt ? { clientUpdatedAt } : {}) },
    config,
  });
}

export function getWalks({ sinceRev, from, to, includeDeleted, config = null } = {}) {
  const qs = new URLSearchParams();
  if (sinceRev != null) qs.set('sinceRev', String(sinceRev));
  if (from) qs.set('from', from);
  if (to) qs.set('to', to);
  if (includeDeleted) qs.set('includeDeleted', 'true');
  const query = qs.toString();
  return apiRequest(`/api/v1/walks${query ? `?${query}` : ''}`, { config });
}

export function getWalk(walkId, overrideConfig = null) {
  return apiRequest(`/api/v1/walks/${encodeURIComponent(walkId)}`, { config: overrideConfig });
}

export function getWalkTrack(walkId, overrideConfig = null) {
  return apiRequest(`/api/v1/walks/${encodeURIComponent(walkId)}/track`, { config: overrideConfig });
}

export function getWalkGpx(walkId, overrideConfig = null) {
  return apiRequest(`/api/v1/walks/${encodeURIComponent(walkId)}.gpx`, {
    responseType: 'text',
    config: overrideConfig,
  });
}

export function postWalk(payload, overrideConfig = null) {
  return apiRequest('/api/v1/walks', {
    method: 'POST',
    body: payload,
    config: overrideConfig,
  });
}

export function patchWalkMeta(walkId, patch, overrideConfig = null) {
  return apiRequest(`/api/v1/walks/${encodeURIComponent(walkId)}`, {
    method: 'PATCH',
    body: patch,
    config: overrideConfig,
  });
}

export function deleteWalk(walkId, { clientUpdatedAt, config = null } = {}) {
  const qs = clientUpdatedAt ? `?clientUpdatedAt=${encodeURIComponent(clientUpdatedAt)}` : '';
  return apiRequest(`/api/v1/walks/${encodeURIComponent(walkId)}${qs}`, {
    method: 'DELETE',
    config,
  });
}

/**
 * Opens an authenticated Server-Sent Events stream using fetch() + ReadableStream
 * so Authorization: Bearer headers work cleanly in browsers and Capacitor WebView.
 */
export async function openEventStream({
  onEvent,
  onSync,
  onOpen,
  onError,
  signal,
  config = null,
} = {}) {
  const cfg = config ? { ...getConnectionConfig(), ...config } : getConnectionConfig();
  const baseUrl = resolveBaseUrl(cfg);
  if (baseUrl === null) {
    const err = new ApiError('Server URL not configured', { status: 0, code: 'UNCONFIGURED' });
    onError?.(err);
    throw err;
  }

  let res;
  try {
    res = await fetch(`${baseUrl}/api/v1/events?clientId=${encodeURIComponent(cfg.clientId)}`, {
      method: 'GET',
      headers: buildHeaders(cfg, { Accept: 'text/event-stream' }),
      cache: 'no-store',
      signal,
    });
  } catch (err) {
    const wrapped = new ApiError(err?.message || 'Event stream unreachable', { status: 0, code: 'NETWORK' });
    onError?.(wrapped);
    throw wrapped;
  }

  if (!res.ok) {
    const err = new ApiError(`Events stream returned ${res.status}`, {
      status: res.status,
      code: res.status === 401 ? 'AUTH' : 'HTTP',
    });
    onError?.(err);
    throw err;
  }
  if (!res.body) {
    const err = new ApiError('Streaming not supported', { status: 0, code: 'STREAM' });
    onError?.(err);
    throw err;
  }

  onOpen?.();

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() || '';

      for (const block of blocks) {
        if (!block.trim() || block.startsWith(':')) continue;
        let eventName = 'message';
        const dataLines = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (!dataLines.length) continue;
        try {
          const parsed = JSON.parse(dataLines.join('\n'));
          onEvent?.(eventName, parsed);
          if (eventName === 'sync' || eventName === 'ready') {
            onSync?.(eventName, parsed);
          }
        } catch {
          // Ignore malformed event payloads
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}
