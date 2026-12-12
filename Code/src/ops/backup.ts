// Daily backup of the local database (PGlite): one compressed file a day in <data>/backups, the last 14 kept.
// Restore with `npm run restore -- <file>` while the server is stopped. With DATABASE_URL (Supabase) the
// provider's own backups apply and this does nothing.
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { enqueue, registerJobHandler } from '../jobs/queue.js';
import { raiseTeamAlert, istDay } from './teamAlerts.js';

const KEEP = 14;
const JOB = 'ops.backup';
export const backupDir = () => path.resolve(config.dataDir, 'backups');

export interface BackupInfo { at: string; file: string; bytes: number }

/** Makes a backup now. Returns undefined where backups do not apply (in-memory tests, Supabase). */
export async function backupNow(actor = 'system'): Promise<BackupInfo | undefined> {
  const db = await getDb();
  if (!db.dump || config.dataDir === 'memory') return undefined;
  try {
    const blob = await db.dump();
    mkdirSync(backupDir(), { recursive: true });
    const stamp = new Date(clock.now().getTime() + 5.5 * 3600_000).toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const file = `pgdata-${stamp}.tar.gz`;
    const buf = Buffer.from(await blob.arrayBuffer());
    writeFileSync(path.join(backupDir(), file), buf);
    const old = readdirSync(backupDir()).filter((f) => /^pgdata-.*\.tar\.gz$/.test(f)).sort().reverse().slice(KEEP);
    for (const f of old) rmSync(path.join(backupDir(), f), { force: true });
    const info: BackupInfo = { at: clock.now().toISOString(), file, bytes: buf.length };
    await db.query(`insert into settings (key, value) values ('last_backup', $1) on conflict (key) do update set value = excluded.value`, [JSON.stringify(info)]);
    await audit({ actor, action: 'ops.backup', data: { file, bytes: buf.length } });
    return info;
  } catch (e) {
    await raiseTeamAlert('backup_failed', `backup_failed:${istDay()}`, 'The daily database backup failed', String((e as Error).message).slice(0, 300));
    throw e;
  }
}

export async function backupStatus(): Promise<{ applies: boolean; last?: BackupInfo; files: { file: string; bytes: number }[] }> {
  const db = await getDb();
  const raw = (await db.query<{ value: any }>("select value from settings where key = 'last_backup'")).rows[0]?.value;
  const last = typeof raw === 'string' ? JSON.parse(raw) : raw ?? undefined;
  const files = existsSync(backupDir())
    ? readdirSync(backupDir()).filter((f) => f.endsWith('.tar.gz')).sort().reverse().map((f) => ({ file: f, bytes: statSync(path.join(backupDir(), f)).size }))
    : [];
  return { applies: !!db.dump && config.dataDir !== 'memory', last, files };
}

/** 2:30 am India time, next day. */
function next230(after: Date): Date {
  const ist = new Date(after.getTime() + 5.5 * 3600_000);
  const d = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), 2, 30) - 5.5 * 3600_000);
  return d.getTime() > after.getTime() ? d : new Date(d.getTime() + 86400_000);
}

/** Exactly one pending backup run (safe at every start-up). */
export async function ensureBackupScheduled(after = clock.now()): Promise<void> {
  const db = await getDb();
  if (!(await db.query("select 1 from jobs where key = $1 and status = 'pending'", [JOB])).rows.length) {
    await enqueue({ type: JOB, key: JOB, runAt: next230(after) });
  }
}

registerJobHandler(JOB, async (_p, job) => {
  await ensureBackupScheduled(new Date(job.run_at));
  await backupNow();
});
