import { DATE_KEY_RE, WALK_ID_RE } from './storage/repository.js';

/**
 * Atomically applies a batch of client outbox mutations (idempotently via mutation.id)
 * and returns all entry, settings, and walk-session summary changes strictly newer
 * than `lastSyncedRev`, plus `changedMinuteDates` so clients lazy-fetch precision days.
 */
export function processSync(repo, payload = {}) {
  const clientId = typeof payload.clientId === 'string' && payload.clientId.trim()
    ? payload.clientId.trim().slice(0, 128)
    : 'anonymous';
  const lastSyncedRev = Number.isFinite(Number(payload.lastSyncedRev)) && Number(payload.lastSyncedRev) >= 0
    ? Math.floor(Number(payload.lastSyncedRev))
    : 0;
  const mutations = Array.isArray(payload.mutations) ? payload.mutations : [];

  return repo.transaction(() => {
    const appliedMutationIds = [];
    const rejectedMutations = [];
    let anyChange = false;

    for (const m of mutations) {
      if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !m.id.trim()) {
        rejectedMutations.push({ id: m?.id ?? null, error: 'Missing mutation id' });
        continue;
      }

      if (repo.hasMutation(m.id)) {
        appliedMutationIds.push(m.id);
        continue;
      }

      try {
        let result;
        if (m.type === 'entry.patch') {
          if (!DATE_KEY_RE.test(m.dateKey || '')) {
            throw new Error(`Invalid dateKey: ${m.dateKey}`);
          }
          result = repo.patchEntryFields(m.dateKey, m.fields || {}, m.clientUpdatedAt);
        } else if (m.type === 'entry.delete') {
          if (!DATE_KEY_RE.test(m.dateKey || '')) {
            throw new Error(`Invalid dateKey: ${m.dateKey}`);
          }
          result = repo.deleteEntry(m.dateKey, m.clientUpdatedAt);
        } else if (m.type === 'settings.patch') {
          result = repo.patchSettings(m.sections || {}, m.clientUpdatedAt);
        } else if (m.type === 'minuteBuckets.put') {
          if (!DATE_KEY_RE.test(m.dateKey || '')) {
            throw new Error(`Invalid dateKey: ${m.dateKey}`);
          }
          result = repo.upsertMinuteBuckets(m.dateKey, m.buckets, m.clientUpdatedAt, {
            merge: Boolean(m.merge),
          });
        } else if (m.type === 'walk.upsert') {
          if (typeof m.id !== 'string' || !WALK_ID_RE.test(m.walkId || m.sessionId || m.walk?.id || m.id)) {
            throw new Error('Invalid walk session id');
          }
          const walkId = m.walkId || m.sessionId || m.walk?.id || m.id;
          result = repo.upsertWalkSession(
            walkId,
            {
              dateKey: m.dateKey,
              startedAt: m.startedAt,
              endedAt: m.endedAt ?? null,
              meta: m.meta || {},
            },
            m.clientUpdatedAt,
            {
              compactTrack: m.compactTrack ?? null,
              trackPoints: m.trackPoints ?? null,
            },
          );
        } else if (m.type === 'walk.patchMeta') {
          const walkId = m.walkId || m.sessionId || m.id;
          result = repo.patchWalkSessionMeta(
            walkId,
            { title: m.title, notes: m.notes },
            m.clientUpdatedAt,
          );
        } else if (m.type === 'walk.delete') {
          const walkId = m.walkId || m.sessionId || m.id;
          result = repo.deleteWalkSession(walkId, m.clientUpdatedAt);
        } else {
          throw new Error(`Unknown mutation type: ${m.type}`);
        }

        if (result?.changed) anyChange = true;
        repo.recordMutation(m.id, clientId);
        appliedMutationIds.push(m.id);
      } catch (err) {
        rejectedMutations.push({ id: m.id, error: err.message });
      }
    }

    const serverRev = repo.getCurrentRev();
    const entries = repo.listEntries({ sinceRev: lastSyncedRev }).map((e) => ({
      dateKey: e.dateKey,
      data: e.data,
      rev: e.rev,
      updatedAt: e.updatedAt,
      deletedAt: e.deletedAt,
    }));
    const settings = repo.listSettings({ sinceRev: lastSyncedRev }).map((s) => ({
      section: s.section,
      value: s.value,
      rev: s.rev,
      updatedAt: s.updatedAt,
    }));
    const walkSessions = repo.listWalkSessions({ sinceRev: lastSyncedRev }).map((w) => ({
      id: w.id,
      dateKey: w.dateKey,
      startedAt: w.startedAt,
      endedAt: w.endedAt,
      meta: w.meta,
      rev: w.rev,
      updatedAt: w.updatedAt,
      deletedAt: w.deletedAt,
    }));
    const changedMinuteDates = repo.listChangedMinuteDates(lastSyncedRev);

    return {
      serverRev,
      anyChange,
      appliedMutationIds,
      rejectedMutations,
      changes: { entries, settings, walkSessions },
      changedMinuteDates,
    };
  });
}
