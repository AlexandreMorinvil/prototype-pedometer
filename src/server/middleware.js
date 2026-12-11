import crypto from 'node:crypto';

const LOCALHOST_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;
const TAILSCALE_ORIGIN_RE = /^https?:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net(:\d+)?$/i;

export function isAllowedOrigin(origin, allowedOrigins = []) {
  if (!origin) return false;
  if (allowedOrigins.includes('*') || allowedOrigins.includes(origin)) return true;
  if (LOCALHOST_ORIGIN_RE.test(origin) || TAILSCALE_ORIGIN_RE.test(origin)) return true;
  return false;
}

export function applyCorsHeaders(req, res, config) {
  const origin = req.headers.origin;
  if (!origin || !isAllowedOrigin(origin, config.corsOrigins)) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Client-Id');
  res.setHeader('Access-Control-Max-Age', '86400');
}

export function verifyBearerToken(req, apiToken) {
  if (!apiToken) return true;
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const candidate = header.slice(7).trim();
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(apiToken, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function sendJson(res, status, payload, extraHeaders = {}) {
  const body = typeof payload === 'string' || Buffer.isBuffer(payload) ? payload : JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

export function sendText(res, status, text, type = 'text/plain; charset=utf-8', extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(text);
}

export function readTextBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > maxBytes) {
        aborted = true;
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });

    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

export async function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  const raw = (await readTextBody(req, maxBytes)).trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('Invalid JSON');
    err.statusCode = 400;
    throw err;
  }
}
