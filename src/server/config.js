import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(SERVER_DIR, '..', '..');

const DEFAULT_CORS_ORIGINS = [
  'https://localhost',
  'http://localhost',
  'capacitor://localhost',
  'ionic://localhost',
];

export function createConfig(overrides = {}) {
  const env = overrides.env || process.env;
  const dataDir = overrides.dataDir ?? env.DATA_DIR ?? path.join(ROOT, 'data');
  const corsRaw = overrides.corsOrigins ?? env.CORS_ORIGINS;
  const extraOrigins = Array.isArray(corsRaw)
    ? corsRaw
    : typeof corsRaw === 'string' && corsRaw.trim()
      ? corsRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : [];

  const rawPort = overrides.port ?? env.PORT;
  const port = rawPort !== undefined && rawPort !== '' && Number.isFinite(Number(rawPort))
    ? Number(rawPort)
    : 4322;

  const dbFile = overrides.dbFile ?? env.DB_FILE ?? path.join(dataDir, 'pedometer.db');
  const backupDir = overrides.backupDir !== undefined
    ? overrides.backupDir
    : (dbFile === ':memory:' ? null : path.join(dataDir, 'backups'));

  return {
    appVersion: '1.0.0',
    port,
    host: overrides.host ?? env.HOST ?? '0.0.0.0',
    rootDir: ROOT,
    publicDir: overrides.publicDir ?? path.join(ROOT, 'public'),
    dataDir,
    dbFile,
    backupDir,
    keepBackups: Number(overrides.keepBackups ?? env.KEEP_BACKUPS) || 30,
    maxBodyBytes: Number(overrides.maxBodyBytes ?? env.MAX_BODY) || 10 * 1024 * 1024,
    apiToken: (overrides.apiToken ?? env.API_TOKEN ?? '').trim() || null,
    corsOrigins: [...new Set([...DEFAULT_CORS_ORIGINS, ...extraOrigins])],
  };
}
