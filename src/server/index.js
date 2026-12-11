import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createConfig } from './config.js';
import { openDatabase } from './storage/db.js';
import { createRepository } from './storage/repository.js';
import { createEventHub } from './events.js';
import { applyCorsHeaders, sendJson, sendText } from './middleware.js';
import { createApiRouter, isValidDocument } from './router.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function serveStatic(req, res, url, publicDir) {
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return sendText(res, 400, 'Bad request');
  }

  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const resolvedPublic = path.resolve(publicDir);
  const file = path.resolve(resolvedPublic, relative);
  if (file !== resolvedPublic && !file.startsWith(resolvedPublic + path.sep)) {
    return sendText(res, 403, 'Forbidden');
  }

  fs.readFile(file, (err, buf) => {
    if (err) return sendText(res, 404, 'Not found');
    const ext = path.extname(file).toLowerCase();
    const cache = relative === 'sw.js' ? 'no-cache' : 'no-store';
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': cache,
    });
    res.end(buf);
  });
}

export function createApp(overrides = {}) {
  const config = createConfig(overrides);
  const db = openDatabase(config.dbFile);
  const repo = createRepository(db);
  const events = createEventHub({ heartbeatMs: overrides.heartbeatMs });
  const handleApi = createApiRouter({ repo, events, config });

  const server = http.createServer(async (req, res) => {
    applyCorsHeaders(req, res, config);

    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      return sendJson(res, 400, { error: 'Malformed URL' });
    }

    if (url.pathname.startsWith('/api/')) {
      try {
        await handleApi(req, res, url);
      } catch (err) {
        if (!res.writableEnded) {
          const status = err.statusCode || 500;
          sendJson(res, status, { error: err.message || 'Internal server error' });
        }
      }
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendText(res, 405, 'Method not allowed');
    }

    serveStatic(req, res, url, config.publicDir);
  });

  function close() {
    events.closeAll();
    return new Promise((resolve) => {
      server.close(() => {
        try {
          db.close();
        } catch {
          // Ignore already closed
        }
        resolve();
      });
    });
  }

  return { server, db, repo, config, events, close };
}

export { isValidDocument };
