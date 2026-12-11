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
`;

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
  ensureMeta.run('schema_version', '1');
  ensureMeta.run('current_rev', '0');

  return db;
}
