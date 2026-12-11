import {
  exportEntriesToCsv,
  mergeRestoredCsv,
  parseCsvWalkData,
} from '../../public/shared/pedometer-calendar.js';
import { DATE_KEY_RE } from './storage/repository.js';
import { backupOncePerDay } from './storage/backup.js';
import { processSync } from './sync.js';
import {
  readJsonBody,
  readTextBody,
  sendJson,
  sendText,
  verifyBearerToken,
} from './middleware.js';

export function isValidDocument(doc) {
  return Boolean(doc) && typeof doc === 'object' && !Array.isArray(doc)
    && Boolean(doc.entries) && typeof doc.entries === 'object' && !Array.isArray(doc.entries)
    && Object.keys(doc.entries).every((k) => DATE_KEY_RE.test(k));
}

function serializeEntry(entry) {
  if (!entry) return null;
  return {
    dateKey: entry.dateKey,
    data: entry.data,
    rev: entry.rev,
    updatedAt: entry.updatedAt,
    deletedAt: entry.deletedAt,
  };
}

export function createApiRouter({ repo, events, config }) {
  function afterWrite(rev, req) {
    try {
      backupOncePerDay(repo, { backupDir: config.backupDir, keepBackups: config.keepBackups });
    } catch {
      // Backup failure must never fail a committed SQLite write
    }
    const sourceClientId = typeof req.headers['x-client-id'] === 'string' ? req.headers['x-client-id'] : null;
    events.broadcastSync(rev, sourceClientId);
  }

  return async function handleApiRequest(req, res, url) {
    const pathname = url.pathname;
    const method = req.method;

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Health endpoint is always reachable so clients can detect auth requirements
    if (pathname === '/api/v1/health' && method === 'GET') {
      const authenticated = verifyBearerToken(req, config.apiToken);
      return sendJson(res, 200, {
        ok: true,
        version: config.appVersion,
        authRequired: Boolean(config.apiToken),
        authenticated,
        ...(authenticated ? { serverRev: repo.getCurrentRev() } : {}),
      });
    }

    if (!verifyBearerToken(req, config.apiToken)) {
      return sendJson(res, 401, { error: 'Unauthorized: valid Bearer token required' });
    }

    // --- Live SSE Events ---
    if (pathname === '/api/v1/events' && method === 'GET') {
      const clientId = url.searchParams.get('clientId') || req.headers['x-client-id'] || null;
      events.subscribe(req, res, { clientId, currentRev: repo.getCurrentRev() });
      return;
    }

    // --- Atomic Multi-Device Sync ---
    if (pathname === '/api/v1/sync' && method === 'POST') {
      const body = await readJsonBody(req, config.maxBodyBytes);
      const result = processSync(repo, body);
      if (result.anyChange) {
        afterWrite(result.serverRev, req);
      }
      return sendJson(res, 200, {
        serverRev: result.serverRev,
        appliedMutationIds: result.appliedMutationIds,
        rejectedMutations: result.rejectedMutations,
        changes: result.changes,
      });
    }

    // --- Entries collection ---
    if (pathname === '/api/v1/entries' && method === 'GET') {
      const sinceParam = url.searchParams.get('sinceRev');
      const sinceRev = sinceParam != null && sinceParam !== '' ? Number(sinceParam) : null;
      if (sinceRev != null && (!Number.isFinite(sinceRev) || sinceRev < 0)) {
        return sendJson(res, 400, { error: 'Invalid sinceRev parameter' });
      }
      const from = url.searchParams.get('from');
      const to = url.searchParams.get('to');
      const includeDeleted = url.searchParams.get('includeDeleted') === 'true' || sinceRev != null;
      const entries = repo.listEntries({ sinceRev, from, to, includeDeleted }).map(serializeEntry);
      return sendJson(res, 200, { serverRev: repo.getCurrentRev(), entries });
    }

    // --- Single entry ---
    const entryMatch = pathname.match(/^\/api\/v1\/entries\/(\d{4}-\d{2}-\d{2})$/);
    if (entryMatch) {
      const dateKey = entryMatch[1];
      if (method === 'GET') {
        const entry = repo.getEntry(dateKey);
        if (!entry || entry.deletedAt) return sendJson(res, 404, { error: 'Entry not found' });
        return sendJson(res, 200, serializeEntry(entry));
      }
      if (method === 'PATCH') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const fields = body.fields && typeof body.fields === 'object' && !Array.isArray(body.fields)
          ? body.fields
          : body;
        const result = repo.patchEntryFields(dateKey, fields, body.clientUpdatedAt);
        if (result.changed) afterWrite(result.entry.rev, req);
        return sendJson(res, 200, {
          ok: true,
          changed: result.changed,
          serverRev: repo.getCurrentRev(),
          entry: serializeEntry(result.entry),
        });
      }
      if (method === 'DELETE') {
        const clientUpdatedAt = url.searchParams.get('clientUpdatedAt') || undefined;
        const result = repo.deleteEntry(dateKey, clientUpdatedAt);
        if (result.changed) afterWrite(result.entry.rev, req);
        return sendJson(res, 200, {
          ok: true,
          changed: result.changed,
          serverRev: repo.getCurrentRev(),
          entry: serializeEntry(result.entry),
        });
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    // --- Settings ---
    if (pathname === '/api/v1/settings') {
      if (method === 'GET') {
        return sendJson(res, 200, {
          serverRev: repo.getCurrentRev(),
          settings: repo.getFullSettingsObject(),
        });
      }
      if (method === 'PATCH') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const sections = body.sections && typeof body.sections === 'object' && !Array.isArray(body.sections)
          ? body.sections
          : body;
        const result = repo.patchSettings(sections, body.clientUpdatedAt);
        if (result.changed) afterWrite(result.rev, req);
        return sendJson(res, 200, {
          ok: true,
          changed: result.changed,
          serverRev: repo.getCurrentRev(),
          settings: repo.getFullSettingsObject(),
        });
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    // --- Full JSON Export / Import ---
    if (pathname === '/api/v1/export' && method === 'GET') {
      return sendJson(res, 200, repo.getFullDocument());
    }

    if (pathname === '/api/v1/import' && method === 'POST') {
      const body = await readJsonBody(req, config.maxBodyBytes);
      const doc = body.document && typeof body.document === 'object' ? body.document : body;
      const mode = body.mode === 'replace' ? 'replace' : 'merge';
      const importSettings = body.importSettings !== false;
      if (!isValidDocument(doc)) {
        return sendJson(res, 400, { error: 'Invalid data document' });
      }
      const result = repo.importDocument(doc, { mode, importSettings });
      afterWrite(result.rev, req);
      return sendJson(res, 200, {
        ok: true,
        serverRev: result.rev,
        updatedAt: result.updatedAt,
        importedEntries: result.importedEntries,
      });
    }

    // --- CSV Walk History Export / Additive Restore (SPEC §5.3) ---
    if (pathname === '/api/v1/export.csv' && method === 'GET') {
      const doc = repo.getFullDocument();
      const csv = exportEntriesToCsv(doc.entries);
      return sendText(res, 200, csv, 'text/csv; charset=utf-8', {
        'Content-Disposition': 'attachment; filename="walk_data.csv"',
      });
    }

    if (pathname === '/api/v1/import-csv' && method === 'POST') {
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      let csvText = '';
      if (contentType.includes('application/json')) {
        const body = await readJsonBody(req, config.maxBodyBytes);
        csvText = typeof body.csv === 'string' ? body.csv : '';
      } else {
        csvText = await readTextBody(req, config.maxBodyBytes);
      }

      const parsedRows = parseCsvWalkData(csvText);
      const mergeOutcome = repo.transaction(() => {
        const existingMap = {};
        for (const row of repo.listEntries({ includeDeleted: false })) {
          if (Object.keys(row.data).length > 0) {
            existingMap[row.dateKey] = row.data;
          }
        }
        const merged = mergeRestoredCsv(existingMap, parsedRows);
        let rev = repo.getCurrentRev();
        if (merged.addedDates.length > 0) {
          rev = repo.bumpRev();
          const ts = new Date().toISOString();
          for (const dateKey of merged.addedDates) {
            repo.patchEntryFields(dateKey, merged.mergedEntries[dateKey], ts, { force: true, rev });
          }
        }
        return {
          rev,
          addedDates: merged.addedDates,
          skippedDates: merged.skippedDates,
        };
      });

      if (mergeOutcome.addedDates.length > 0) {
        afterWrite(mergeOutcome.rev, req);
      }
      return sendJson(res, 200, {
        ok: true,
        serverRev: mergeOutcome.rev,
        addedDates: mergeOutcome.addedDates,
        skippedDates: mergeOutcome.skippedDates,
      });
    }

    return sendJson(res, 404, { error: 'API endpoint not found' });
  };
}
