import crypto from 'node:crypto';
import {
  exportEntriesToCsv,
  mergeRestoredCsv,
  parseCsvWalkData,
} from '../../public/shared/pedometer-calendar.js';
import { buildWalkGpxXml } from '../../public/shared/pedometer-geo.js';
import { DATE_KEY_RE, WALK_ID_RE } from './storage/repository.js';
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

function serializeMinuteRecord(record) {
  if (!record) return null;
  return {
    dateKey: record.dateKey,
    buckets: record.buckets,
    rev: record.rev,
    updatedAt: record.updatedAt,
    deletedAt: record.deletedAt,
  };
}

function serializeWalkSession(session) {
  if (!session) return null;
  return {
    id: session.id,
    dateKey: session.dateKey,
    startedAt: session.startedAt,
    endedAt: session.endedAt,
    meta: session.meta,
    rev: session.rev,
    updatedAt: session.updatedAt,
    deletedAt: session.deletedAt,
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
        changedMinuteDates: result.changedMinuteDates,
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

    // --- Sparse 1-Minute Precision Steps ---
    const precisionMatch = pathname.match(/^\/api\/v1\/precision\/(\d{4}-\d{2}-\d{2})$/);
    if (precisionMatch) {
      const dateKey = precisionMatch[1];
      if (method === 'GET') {
        const record = repo.getMinuteBuckets(dateKey);
        if (!record || record.deletedAt) {
          return sendJson(res, 200, {
            dateKey,
            buckets: [],
            rev: 0,
            updatedAt: null,
            deletedAt: null,
            serverRev: repo.getCurrentRev(),
          });
        }
        return sendJson(res, 200, {
          ...serializeMinuteRecord(record),
          serverRev: repo.getCurrentRev(),
        });
      }
      if (method === 'PUT') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const buckets = Array.isArray(body) ? body : body.buckets;
        if (!Array.isArray(buckets)) {
          return sendJson(res, 400, { error: 'Minute buckets array is required' });
        }
        const merge = Boolean(body?.merge) || url.searchParams.get('merge') === 'true';
        const result = repo.upsertMinuteBuckets(dateKey, buckets, body?.clientUpdatedAt, { merge });
        if (result.changed) afterWrite(result.record.rev, req);
        return sendJson(res, 200, {
          ok: true,
          changed: result.changed,
          serverRev: repo.getCurrentRev(),
          record: serializeMinuteRecord(result.record),
        });
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    // --- Walk Sessions Collection ---
    if (pathname === '/api/v1/walks') {
      if (method === 'GET') {
        const sinceParam = url.searchParams.get('sinceRev');
        const sinceRev = sinceParam != null && sinceParam !== '' ? Number(sinceParam) : null;
        if (sinceRev != null && (!Number.isFinite(sinceRev) || sinceRev < 0)) {
          return sendJson(res, 400, { error: 'Invalid sinceRev parameter' });
        }
        const from = url.searchParams.get('from');
        const to = url.searchParams.get('to');
        const includeDeleted = url.searchParams.get('includeDeleted') === 'true' || sinceRev != null;
        const walks = repo.listWalkSessions({ sinceRev, from, to, includeDeleted }).map(serializeWalkSession);
        return sendJson(res, 200, { serverRev: repo.getCurrentRev(), walks });
      }
      if (method === 'POST') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const walkId = typeof body.id === 'string' && body.id.trim() ? body.id.trim() : crypto.randomUUID();
        if (!WALK_ID_RE.test(walkId)) {
          return sendJson(res, 400, { error: `Invalid walk session id: ${walkId}` });
        }
        const existed = Boolean(repo.getWalkSession(walkId));
        let result;
        try {
          result = repo.upsertWalkSession(
            walkId,
            {
              dateKey: body.dateKey,
              startedAt: body.startedAt,
              endedAt: body.endedAt ?? null,
              meta: body.meta || {},
            },
            body.clientUpdatedAt,
            {
              trackPoints: body.trackPoints ?? null,
              compactTrack: body.compactTrack ?? null,
            },
          );
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
        if (result.changed) afterWrite(result.session.rev, req);
        return sendJson(res, existed ? 200 : 201, {
          ok: true,
          changed: result.changed,
          serverRev: repo.getCurrentRev(),
          walk: serializeWalkSession(result.session),
        });
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    // --- Walk GPX 1.1 Download ---
    const walkGpxMatch = pathname.match(/^\/api\/v1\/walks\/([a-zA-Z0-9_-]{1,128})\.gpx$/);
    if (walkGpxMatch) {
      if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });
      const walkId = walkGpxMatch[1];
      const session = repo.getWalkSession(walkId);
      if (!session || session.deletedAt) return sendJson(res, 404, { error: 'Walk session not found' });
      const track = repo.getWalkTrack(walkId);
      const gpxXml = buildWalkGpxXml(session, track ? track.points : []);
      return sendText(res, 200, gpxXml, 'application/gpx+xml; charset=utf-8', {
        'Content-Disposition': `attachment; filename="walk-${session.dateKey}-${walkId}.gpx"`,
      });
    }

    // --- Walk Lazy-Loaded Track ---
    const walkTrackMatch = pathname.match(/^\/api\/v1\/walks\/([a-zA-Z0-9_-]{1,128})\/track$/);
    if (walkTrackMatch) {
      if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });
      const walkId = walkTrackMatch[1];
      const track = repo.getWalkTrack(walkId);
      if (!track) return sendJson(res, 404, { error: 'Walk track not found' });
      return sendJson(res, 200, track);
    }

    // --- Single Walk Session ---
    const walkMatch = pathname.match(/^\/api\/v1\/walks\/([a-zA-Z0-9_-]{1,128})$/);
    if (walkMatch) {
      const walkId = walkMatch[1];
      if (method === 'GET') {
        const session = repo.getWalkSession(walkId);
        if (!session || session.deletedAt) return sendJson(res, 404, { error: 'Walk session not found' });
        return sendJson(res, 200, serializeWalkSession(session));
      }
      if (method === 'PATCH') {
        const body = await readJsonBody(req, config.maxBodyBytes);
        const result = repo.patchWalkSessionMeta(
          walkId,
          { title: body.title, notes: body.notes },
          body.clientUpdatedAt,
        );
        if (!result.session) return sendJson(res, 404, { error: 'Walk session not found' });
        if (result.changed) afterWrite(result.session.rev, req);
        return sendJson(res, 200, {
          ok: true,
          changed: result.changed,
          serverRev: repo.getCurrentRev(),
          walk: serializeWalkSession(result.session),
        });
      }
      if (method === 'DELETE') {
        const clientUpdatedAt = url.searchParams.get('clientUpdatedAt') || undefined;
        const result = repo.deleteWalkSession(walkId, clientUpdatedAt);
        if (!result.session) return sendJson(res, 404, { error: 'Walk session not found' });
        if (result.changed) afterWrite(result.session.rev, req);
        return sendJson(res, 200, {
          ok: true,
          changed: result.changed,
          serverRev: repo.getCurrentRev(),
          walk: serializeWalkSession(result.session),
        });
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    return sendJson(res, 404, { error: 'API endpoint not found' });
  };
}
