import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sync_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS entries (
  date_key TEXT PRIMARY KEY,
  data_json TEXT NOT NULL,
  field_ts_json TEXT NOT NULL,
  rev INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_entries_rev ON entries(rev);

CREATE TABLE IF NOT EXISTS settings (
  section TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  field_ts_json TEXT NOT NULL,
  rev INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_settings_rev ON settings(rev);

CREATE TABLE IF NOT EXISTS applied_mutations (
  mutation_id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mutations_applied_at ON applied_mutations(applied_at);

-- Sparse 1-minute passive step buckets (one compact row per active day)
CREATE TABLE IF NOT EXISTS minute_buckets (
  date_key TEXT PRIMARY KEY,
  buckets_json TEXT NOT NULL,
  rev INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_minute_buckets_rev ON minute_buckets(rev);

-- Explicit GPS walk session summaries (lightweight; safe to list/sync eagerly)
CREATE TABLE IF NOT EXISTS walk_sessions (
  id TEXT PRIMARY KEY,
  date_key TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  meta_json TEXT NOT NULL,
  rev INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_walk_sessions_date ON walk_sessions(date_key);
CREATE INDEX IF NOT EXISTS idx_walk_sessions_rev ON walk_sessions(rev);

-- Full step-correlated GPS tracks (lazy-loaded on detail open / GPX export)
CREATE TABLE IF NOT EXISTS walk_tracks (
  session_id TEXT PRIMARY KEY REFERENCES walk_sessions(id) ON DELETE CASCADE,
  encoding TEXT NOT NULL DEFAULT 'delta-v1-gzip',
  track_blob BLOB NOT NULL,
  point_count INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export const CURRENT_SCHEMA_VERSION = 2;

export function openDatabase(dbFile) {
  if (dbFile !== ':memory:') {
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  }
  const db = new DatabaseSync(dbFile);
  if (dbFile !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA_SQL);

  const ensureMeta = db.prepare('INSERT OR IGNORE INTO sync_meta (key, value) VALUES (?, ?)');
  ensureMeta.run('schema_version', String(CURRENT_SCHEMA_VERSION));
  ensureMeta.run('current_rev', '0');

  // Idempotent migration from schema v1 -> v2
  const versionRow = db.prepare('SELECT value FROM sync_meta WHERE key = ?').get('schema_version');
  if (!versionRow || Number(versionRow.value) < CURRENT_SCHEMA_VERSION) {
    db.prepare(
      'INSERT INTO sync_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run('schema_version', String(CURRENT_SCHEMA_VERSION));
  }

  return db;
}
