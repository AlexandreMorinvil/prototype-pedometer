import fs from 'node:fs';
import path from 'node:path';

export function backupOncePerDay(repo, { backupDir, keepBackups = 30, now = new Date() } = {}) {
  if (!backupDir) return null;
  fs.mkdirSync(backupDir, { recursive: true });
  const day = now.toISOString().slice(0, 10);
  const target = path.join(backupDir, `pedometer-${day}.json`);
  let created = false;

  if (!fs.existsSync(target)) {
    const doc = repo.getFullDocument();
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2));
    fs.renameSync(tmp, target);
    created = true;
  }

  const files = fs.readdirSync(backupDir)
    .filter((f) => /^pedometer-\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .sort();
  for (const f of files.slice(0, Math.max(0, files.length - keepBackups))) {
    fs.unlinkSync(path.join(backupDir, f));
  }

  return created ? target : null;
}
