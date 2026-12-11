import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { createApp } from '../src/server/index.js';

async function startTestApp(overrides = {}) {
  const app = createApp({ dbFile: ':memory:', port: 0, host: '127.0.0.1', ...overrides });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return { app, baseUrl };
}

function makeHourly(hour, value) {
  const arr = new Array(24).fill(0);
  arr[hour] = value;
  return arr;
}

describe('HTTP API, Bearer Auth, Sync & SSE', () => {
  it('serves /api/v1/health, static index.html, and enforces Bearer token auth', async () => {
    const { app, baseUrl } = await startTestApp({ apiToken: 'secret-token-123' });
    try {
      // Static root serves placeholder index.html
      const rootRes = await fetch(`${baseUrl}/`);
      assert.equal(rootRes.status, 200);
      const html = await rootRes.text();
      assert.match(html, /Pedometer Prototype/);

      // Health is accessible without token, reporting authRequired + authenticated: false
      const h1 = await fetch(`${baseUrl}/api/v1/health`);
      assert.equal(h1.status, 200);
      const h1Json = await h1.json();
      assert.equal(h1Json.ok, true);
      assert.equal(h1Json.authRequired, true);
      assert.equal(h1Json.authenticated, false);
      assert.equal(h1Json.serverRev, undefined);

      // Protected endpoint returns 401 without token or with wrong token
      const unauth = await fetch(`${baseUrl}/api/v1/entries`);
      assert.equal(unauth.status, 401);

      const wrong = await fetch(`${baseUrl}/api/v1/entries`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      assert.equal(wrong.status, 401);

      // Valid Bearer token succeeds
      const h2 = await fetch(`${baseUrl}/api/v1/health`, {
        headers: { Authorization: 'Bearer secret-token-123' },
      });
      const h2Json = await h2.json();
      assert.equal(h2Json.authenticated, true);
      assert.equal(h2Json.serverRev, 0);

      const okEntries = await fetch(`${baseUrl}/api/v1/entries`, {
        headers: { Authorization: 'Bearer secret-token-123' },
      });
      assert.equal(okEntries.status, 200);
    } finally {
      await app.close();
    }
  });

  it('performs idempotent POST /api/v1/sync and multi-client sinceRev delta sync', async () => {
    const { app, baseUrl } = await startTestApp();
    try {
      const mutationBatch = {
        clientId: 'phone-a',
        lastSyncedRev: 0,
        mutations: [
          {
            id: 'mut-1',
            type: 'entry.patch',
            dateKey: '2026-12-11',
            fields: {
              hourlySteps: makeHourly(8, 3200),
              hourlyDurationMs: makeHourly(8, 1_920_000),
              pedometerSource: 'hardware',
            },
            clientUpdatedAt: '2026-12-11T09:00:00.000Z',
          },
          {
            id: 'mut-2',
            type: 'settings.patch',
            sections: {
              pedometerProfile: { age: 32, weight: 74 },
              pedometerDisplay: { theme: 'dark' },
            },
            clientUpdatedAt: '2026-12-11T09:01:00.000Z',
          },
          {
            id: 'mut-bad',
            type: 'entry.patch',
            dateKey: 'not-a-date',
            fields: { steps: 10 },
          },
        ],
      };

      // Client A pushes mutations
      const r1 = await fetch(`${baseUrl}/api/v1/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Client-Id': 'phone-a' },
        body: JSON.stringify(mutationBatch),
      });
      assert.equal(r1.status, 200);
      const s1 = await r1.json();
      assert.deepEqual(s1.appliedMutationIds, ['mut-1', 'mut-2']);
      assert.equal(s1.rejectedMutations.length, 1);
      assert.equal(s1.rejectedMutations[0].id, 'mut-bad');
      assert.ok(s1.serverRev > 0);
      assert.equal(s1.changes.entries.length, 1);
      assert.equal(s1.changes.entries[0].data.steps, 3200);

      // Replaying the exact same batch is idempotent and does not bump rev
      const rReplay = await fetch(`${baseUrl}/api/v1/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Client-Id': 'phone-a' },
        body: JSON.stringify({ ...mutationBatch, lastSyncedRev: s1.serverRev }),
      });
      const sReplay = await rReplay.json();
      assert.equal(sReplay.serverRev, s1.serverRev);
      assert.deepEqual(sReplay.appliedMutationIds, ['mut-1', 'mut-2']);
      assert.equal(sReplay.changes.entries.length, 0);

      // Client B pulls from rev 0 -> gets all changes
      const rB1 = await fetch(`${baseUrl}/api/v1/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Client-Id': 'tablet-b' },
        body: JSON.stringify({ clientId: 'tablet-b', lastSyncedRev: 0, mutations: [] }),
      });
      const sB1 = await rB1.json();
      assert.equal(sB1.changes.entries.length, 1);
      assert.equal(sB1.changes.settings.length, 2);

      // Client A deletes 2026-12-11 via entry.delete mutation
      const rDel = await fetch(`${baseUrl}/api/v1/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Client-Id': 'phone-a' },
        body: JSON.stringify({
          clientId: 'phone-a',
          lastSyncedRev: s1.serverRev,
          mutations: [
            {
              id: 'mut-3',
              type: 'entry.delete',
              dateKey: '2026-12-11',
              clientUpdatedAt: '2026-12-11T10:00:00.000Z',
            },
          ],
        }),
      });
      const sDel = await rDel.json();
      assert.ok(sDel.serverRev > s1.serverRev);

      // Client B pulls delta since sB1.serverRev -> receives tombstone for 2026-12-11
      const rB2 = await fetch(`${baseUrl}/api/v1/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Client-Id': 'tablet-b' },
        body: JSON.stringify({ clientId: 'tablet-b', lastSyncedRev: sB1.serverRev, mutations: [] }),
      });
      const sB2 = await rB2.json();
      assert.equal(sB2.changes.entries.length, 1);
      assert.equal(sB2.changes.entries[0].dateKey, '2026-12-11');
      assert.ok(sB2.changes.entries[0].deletedAt);
    } finally {
      await app.close();
    }
  });

  it('supports REST entry/settings endpoints and CSV export/additive import', async () => {
    const { app, baseUrl } = await startTestApp();
    try {
      // PATCH single entry
      const patchRes = await fetch(`${baseUrl}/api/v1/entries/2026-12-12`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            hourlySteps: makeHourly(10, 4500),
            hourlyDurationMs: makeHourly(10, 2_700_000),
          },
          clientUpdatedAt: '2026-12-12T11:00:00.000Z',
        }),
      });
      assert.equal(patchRes.status, 200);
      const patched = await patchRes.json();
      assert.equal(patched.entry.data.steps, 4500);

      // Export CSV
      const csvRes = await fetch(`${baseUrl}/api/v1/export.csv`);
      assert.equal(csvRes.status, 200);
      assert.match(csvRes.headers.get('content-type') || '', /text\/csv/);
      const csvText = await csvRes.text();
      assert.ok(csvText.startsWith('20261212,'));

      // Additive CSV import containing existing 2026-12-12 (different steps) + new 2026-12-09
      const backupCsv = [
        [20261212, ...makeHourly(10, 111), ...makeHourly(10, 66_000)].join(','),
        [20261209, ...makeHourly(7, 2200), ...makeHourly(7, 1_320_000)].join(','),
      ].join('\n');

      const importCsvRes = await fetch(`${baseUrl}/api/v1/import-csv`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/csv' },
        body: backupCsv,
      });
      assert.equal(importCsvRes.status, 200);
      const imported = await importCsvRes.json();
      assert.deepEqual(imported.addedDates, ['2026-12-09']);
      assert.deepEqual(imported.skippedDates, ['2026-12-12']);

      // Verify existing 2026-12-12 was preserved and 2026-12-09 was added
      const d12 = await (await fetch(`${baseUrl}/api/v1/entries/2026-12-12`)).json();
      const d09 = await (await fetch(`${baseUrl}/api/v1/entries/2026-12-09`)).json();
      assert.equal(d12.data.steps, 4500);
      assert.equal(d09.data.steps, 2200);
    } finally {
      await app.close();
    }
  });

  it('delivers live SSE ready and sync events on /api/v1/events', async () => {
    const { app, baseUrl } = await startTestApp({ heartbeatMs: 60_000 });
    try {
      const receivedEvents = [];

      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for SSE sync event')), 5000);
        const sseReq = http.get(`${baseUrl}/api/v1/events?clientId=listener-1`, (res) => {
          assert.equal(res.statusCode, 200);
          assert.match(res.headers['content-type'] || '', /text\/event-stream/);

          let buffer = '';
          let triggeredSync = false;

          res.on('data', (chunk) => {
            buffer += chunk.toString('utf8');
            const blocks = buffer.split('\n\n');
            buffer = blocks.pop() || '';

            for (const block of blocks) {
              const lines = block.split('\n');
              const eventLine = lines.find((l) => l.startsWith('event: '));
              const dataLine = lines.find((l) => l.startsWith('data: '));
              if (!eventLine || !dataLine) continue;
              const eventName = eventLine.slice(7).trim();
              const data = JSON.parse(dataLine.slice(6));
              receivedEvents.push({ eventName, data });

              if (eventName === 'ready' && !triggeredSync) {
                triggeredSync = true;
                fetch(`${baseUrl}/api/v1/sync`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', 'X-Client-Id': 'writer-2' },
                  body: JSON.stringify({
                    clientId: 'writer-2',
                    lastSyncedRev: 0,
                    mutations: [
                      {
                        id: 'sse-mut-1',
                        type: 'entry.patch',
                        dateKey: '2026-12-12',
                        fields: { hourlySteps: makeHourly(14, 1500) },
                        clientUpdatedAt: '2026-12-12T14:30:00.000Z',
                      },
                    ],
                  }),
                }).catch((err) => {
                  clearTimeout(timer);
                  sseReq.destroy();
                  reject(err);
                });
              }

              if (eventName === 'sync') {
                clearTimeout(timer);
                sseReq.destroy();
                resolve();
              }
            }
          });
        });

        sseReq.on('error', (err) => {
          if (err.code !== 'ECONNRESET') {
            clearTimeout(timer);
            reject(err);
          }
        });
      });

      assert.equal(receivedEvents.length, 2);
      assert.equal(receivedEvents[0].eventName, 'ready');
      assert.equal(receivedEvents[0].data.rev, 0);
      assert.equal(receivedEvents[1].eventName, 'sync');
      assert.equal(receivedEvents[1].data.rev, 1);
      assert.equal(receivedEvents[1].data.sourceClientId, 'writer-2');
    } finally {
      await app.close();
    }
  });
});
