import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

function isFileBackedDb(db) {
  try {
    const rows = db.prepare('PRAGMA database_list').all();
    const main = rows.find((r) => r.name === 'main');
    return Boolean(main && typeof main.file === 'string' && main.file.trim().length > 0);
  } catch {
    return false;
  }
}

function createCompressedSqliteSnapshot(db, targetGzPath) {
  const tmpDb = `${targetGzPath}.vacuum.tmp`;
  const tmpGz = `${targetGzPath}.tmp`;
  try {
    if (fs.existsSync(tmpDb)) fs.rmSync(tmpDb, { force: true });
    const escapedPath = tmpDb.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escapedPath}'`);
    const rawBytes = fs.readFileSync(tmpDb);
    const compressed = zlib.gzipSync(rawBytes, { level: zlib.constants.Z_BEST_SPEED });
    fs.writeFileSync(tmpGz, compressed);
    fs.renameSync(tmpGz, targetGzPath);
  } finally {
    if (fs.existsSync(tmpDb)) {
      try { fs.rmSync(tmpDb, { force: true }); } catch { /* ignore */ }
    }
    if (fs.existsSync(tmpGz)) {
      try { fs.rmSync(tmpGz, { force: true }); } catch { /* ignore */ }
    }
  }
}

function pruneFilesMatching(backupDir, regex, keepBackups) {
  const files = fs.readdirSync(backupDir)
    .filter((f) => regex.test(f))
    .sort();
  for (const f of files.slice(0, Math.max(0, files.length - keepBackups))) {
    fs.unlinkSync(path.join(backupDir, f));
  }
}

/**
 * Creates once-per-day backups:
 * 1. Lean JSON backup (`pedometer-YYYY-MM-DD.json`) containing strictly `entries` + `settings`
 *    (remains tiny, human-readable, and compatible with POST /api/v1/import).
 * 2. Companion full-fidelity compressed SQLite snapshot (`pedometer-YYYY-MM-DD.db.gz`) via
 *    WAL-safe `VACUUM INTO` + gzip (for file-backed databases, or when `includeSqliteSnapshot: true`),
 *    capturing `entries`, `settings`, `minute_buckets`, `walk_sessions`, and `walk_tracks`.
 */
export function backupOncePerDay(
  repo,
  { backupDir, keepBackups = 30, now = new Date(), includeSqliteSnapshot } = {},
) {
  if (!backupDir) return null;
  fs.mkdirSync(backupDir, { recursive: true });
  const day = now.toISOString().slice(0, 10);
  const jsonTarget = path.join(backupDir, `pedometer-${day}.json`);
  const dbGzTarget = path.join(backupDir, `pedometer-${day}.db.gz`);
  let createdJson = false;

  if (!fs.existsSync(jsonTarget)) {
    const doc = repo.getFullDocument();
    const tmp = `${jsonTarget}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2));
    fs.renameSync(tmp, jsonTarget);
    createdJson = true;
  }

  const shouldSnapshotDb = includeSqliteSnapshot !== undefined
    ? Boolean(includeSqliteSnapshot)
    : isFileBackedDb(repo.db);

  if (shouldSnapshotDb && !fs.existsSync(dbGzTarget)) {
    createCompressedSqliteSnapshot(repo.db, dbGzTarget);
  }

  pruneFilesMatching(backupDir, /^pedometer-\d{4}-\d{2}-\d{2}\.json$/, keepBackups);
  if (shouldSnapshotDb) {
    pruneFilesMatching(backupDir, /^pedometer-\d{4}-\d{2}-\d{2}\.db\.gz$/, keepBackups);
  }

  return createdJson ? jsonTarget : null;
}
