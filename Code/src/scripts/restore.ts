// Restores the local database from a daily backup. Stop the server first (it holds the database).
//   npm run restore -- list                 the backups in <data>/backups, newest first
//   npm run restore -- <file.tar.gz>        restore that backup
// The current database folder is kept as pgdata.before-restore-<time>, so a restore can itself be undone.
import { existsSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { restorePglite } from '../db/index.js';

const dir = path.resolve(config.dataDir, 'backups');
const arg = process.argv[2];
if (config.dataDir === 'memory' || config.supabase.databaseUrl) {
  console.error('Restore is for the local database only (DATA_DIR folder, no DATABASE_URL).');
  process.exit(1);
}
if (!arg || arg === 'list') {
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.tar.gz')).sort().reverse() : [];
  console.log(files.length ? files.join('\n') : `No backups in ${dir}`);
  process.exit(0);
}
const file = existsSync(arg) ? path.resolve(arg) : path.join(dir, path.basename(arg));
if (!existsSync(file)) { console.error(`Backup not found: ${arg}`); process.exit(1); }

const pgdata = path.resolve(config.dataDir, 'pgdata');
const lock = `${pgdata}.lock`;
if (existsSync(lock)) {
  const pid = Number(readFileSync(lock, 'utf8'));
  let alive = false;
  try { if (pid && pid !== process.pid) { process.kill(pid, 0); alive = true; } } catch { /* not running */ }
  if (alive) { console.error(`The database is in use (pid ${pid}). Stop the server first.`); process.exit(1); }
}
const kept = `${pgdata}.before-restore-${new Date().toISOString().replace(/[:.]/g, '-')}`;
if (existsSync(pgdata)) renameSync(pgdata, kept);
try {
  await restorePglite(new Blob([readFileSync(file)]), pgdata);
  console.log(`Restored ${path.basename(file)}. The previous database is kept at ${kept}.`);
} catch (e) {
  if (existsSync(kept) && !existsSync(path.join(pgdata, 'PG_VERSION'))) renameSync(kept, pgdata);
  console.error(`Restore failed, nothing changed: ${(e as Error).message}`);
  process.exit(1);
}
