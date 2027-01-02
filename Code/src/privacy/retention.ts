// Automatic deletion (DPDP retention limits, PDF p4). Runs daily at 02:00 India time on the app clock,
// so a "+60 days" time-skip really deletes what is due, testers' data included. Each sweep that
// removes anything writes the counts to the legal log.
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { privateDir, uploadsDir } from '../config.js';
import { getDb } from '../db/index.js';
import { enqueue, registerJobHandler } from '../jobs/queue.js';
import { deleteContactData, deleteMember } from './delete.js';
import { RETENTION } from './policy.js';
import { sweepListings } from '../property/listings.js';

const JOB = 'privacy.retention';
const DAY = 86400_000;
const IST = 5.5 * 3600_000;

/** Next 02:00 India time strictly after t. */
function next2am(t: Date): Date {
  const local = t.getTime() + IST;
  let run = Math.floor(local / DAY) * DAY + 2 * 3600_000;
  if (run <= local) run += DAY;
  return new Date(run - IST);
}

/** Exactly one pending sweep at any time (safe to call at every start-up). */
export async function ensureRetentionScheduled(after = clock.now()): Promise<void> {
  const db = await getDb();
  const pending = await db.query("select 1 from jobs where key = $1 and status = 'pending' limit 1", [JOB]);
  if (!pending.rows.length) await enqueue({ type: JOB, key: JOB, runAt: next2am(after) });
}

const unlinkAll = (dir: string, files: Array<string | null>) => {
  for (const f of files) if (f) { try { rmSync(path.join(dir, path.basename(f)), { force: true }); } catch { /* ignore */ } }
};

export async function retentionSweep(now = clock.now()): Promise<Record<string, number>> {
  const db = await getDb();
  const ago = (days: number) => new Date(now.getTime() - days * DAY);
  const counts: Record<string, number> = {};

  // 1. Verification photos past their delete date (only the check result stays).
  const due = (await db.query<{ id: number; file: string }>('select id, file from member_files where delete_after <= $1', [now])).rows;
  if (due.length) {
    await db.query('delete from member_files where id = any($1::bigint[])', [due.map((r) => r.id)]);
    unlinkAll(privateDir(), due.map((r) => r.file));
  }
  counts.verificationPhotos = due.length;

  // 1b. Safety net: private photos with no row (e.g. a crash between moving the file and saving the row).
  // Only files older than an hour of REAL time, so a photo being saved right now is never touched.
  let orphans = 0;
  if (existsSync(privateDir())) {
    const known = new Set((await db.query<{ file: string }>('select file from member_files')).rows.map((r) => r.file));
    for (const f of readdirSync(privateDir())) {
      const full = path.join(privateDir(), f);
      if (!known.has(f) && Date.now() - statSync(full).mtimeMs > 3600_000) { rmSync(full, { force: true }); orphans++; }
    }
  }
  counts.orphanPhotos = orphans;

  // 2. People who never answered the consent notice.
  const unconsented = (await db.query<{ phone: string }>(
    'select phone from contacts where consent_version is null and created_at < $1', [ago(RETENTION.unconsentedDays)])).rows;
  for (const c of unconsented) await deleteContactData(c.phone, { actor: 'system', reasonCode: 'retention_unconsented' });
  counts.unconsentedPeople = unconsented.length;

  // 3. Registrations started but never submitted, and old rejections.
  const stale = (await db.query<{ id: number; status: string }>(
    `select id, status from members where (status = 'draft' and updated_at < $1) or (status = 'rejected' and reviewed_at < $2)`,
    [ago(RETENTION.draftRegistrationDays), ago(RETENTION.rejectedApplicationDays)])).rows;
  for (const m of stale) await deleteMember(Number(m.id), { actor: 'system', reasonCode: m.status === 'draft' ? 'retention_draft' : 'retention_rejected' });
  counts.staleApplications = stale.length;

  // 4. Old chat messages (and photos and voice notes sent in them).
  const oldImages = (await db.query<{ file: string | null }>(
    "select body->>'file' as file from messages where created_at < $1 and kind in ('image', 'audio')", [ago(RETENTION.messagesDays)])).rows;
  counts.oldMessages = (await db.query('delete from messages where created_at < $1 returning id', [ago(RETENTION.messagesDays)])).rows.length;
  unlinkAll(uploadsDir(), oldImages.map((r) => r.file));

  // 4b. Support chats with no message for that long.
  counts.oldSupportChats = (await db.query('delete from support_chats where last_at < $1 returning id', [ago(RETENTION.messagesDays)])).rows.length;

  // 5. People inactive for a year: deleted entirely.
  const inactive = (await db.query<{ phone: string }>(
    // Not a member with money in their wallet ("the balance never expires", PDF p8): a person decides those.
    `select c.phone from contacts c where coalesce(c.last_inbound_app_at, c.created_at) < $1
       and not exists (select 1 from members m where m.phone = c.phone
         and coalesce((select w.balance_after from wallet_ledger w where w.member_ref = m.ref order by w.id desc limit 1), 0) > 0)`,
    [ago(RETENTION.inactiveContactDays)])).rows;
  for (const c of inactive) await deleteContactData(c.phone, { actor: 'system', reasonCode: 'retention_inactive' });
  counts.inactivePeople = inactive.length;

  // 6. Ended property listings, and stray listing files.
  const l = await sweepListings(now, RETENTION.endedListingsDays);
  counts.endedListings = l.listings;
  counts.strayListingFiles = l.strayFiles;

  if (Object.values(counts).some((n) => n > 0)) {
    await audit({ actor: 'system', action: 'privacy.retention_sweep', reason: 'Automatic deletion', data: counts });
  }
  return counts;
}

registerJobHandler(JOB, async (_payload, job) => {
  // Schedule tomorrow's run FIRST, so a failure today never ends the chain (and a retry adds no duplicate).
  await ensureRetentionScheduled(new Date(job.run_at));
  await retentionSweep();
});
