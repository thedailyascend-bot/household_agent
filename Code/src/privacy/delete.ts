// Real deletion of one person's data (DELETE MY DATA, consent declined, retention).
// The database cascade removes rows; this also removes files on disk and lets later phases
// cancel their jobs. The audit log keeps only the pseudonymous ref and a reason CODE.
import { rmSync } from 'node:fs';
import path from 'node:path';
import { audit } from '../audit.js';
import { filesDir, privateDir, uploadsDir } from '../config.js';
import { getDb } from '../db/index.js';

export interface DeletedPerson { phone: string; contactRef: string; memberRefs: string[]; memberIds: number[] }
type DeletionHook = (p: DeletedPerson) => Promise<void>;

const hooks: DeletionHook[] = [];
/** Later phases (requests, listings, wallet...) register clean-up here, e.g. cancelJobs(`...:${memberRef}`). */
export function registerDeletionHook(h: DeletionHook): void { hooks.push(h); }

const safeName = (f: unknown) => (typeof f === 'string' && f ? path.basename(f) : undefined);

function unlink(dir: string, file: string | undefined): void {
  if (!file) return;
  try { rmSync(path.join(dir, file), { force: true }); } catch (e: any) { console.error(`Could not delete file ${file}: ${e.message}`); }
}

/** Deletes a person completely. Returns false if there was nothing to delete. */
export async function deleteContactData(phone: string, opts: { actor: string; reasonCode: string }): Promise<boolean> {
  const db = await getDb();
  const contact = (await db.query<{ ref: string }>('select ref from contacts where phone = $1', [phone])).rows[0];
  if (!contact) return false;
  const members = (await db.query<{ id: number; ref: string }>('select id, ref from members where phone = $1', [phone])).rows;
  const files = (await db.query<{ file: string }>(
    'select f.file from member_files f join members m on m.id = f.member_id where m.phone = $1', [phone])).rows.map((r) => r.file);
  const chatImages = (await db.query<{ file: string }>(
    "select body->>'file' as file from messages where phone = $1 and kind in ('image', 'document', 'audio')", [phone])).rows.map((r) => r.file);
  const person: DeletedPerson = { phone, contactRef: contact.ref, memberRefs: members.map((m) => m.ref), memberIds: members.map((m) => Number(m.id)) };

  for (const h of hooks) await h(person);
  await db.transaction(async (tx) => {
    await tx.query('delete from contacts where phone = $1', [phone]); // cascades: messages, state, members, member_files
    await audit({ actor: opts.actor, action: 'data.deleted', subjectRef: contact.ref, reason: opts.reasonCode,
      data: { memberRefs: person.memberRefs, files: files.length + chatImages.length } }, tx);
  });
  files.forEach((f) => unlink(privateDir(), safeName(f)));
  chatImages.forEach((f) => unlink(uploadsDir(), safeName(f)));
  return true;
}

/** Deletes one member application (not the whole person), e.g. a stale draft or old rejection. */
export async function deleteMember(memberId: number, opts: { actor: string; reasonCode: string }): Promise<void> {
  const db = await getDb();
  const m = (await db.query<{ ref: string }>('select ref from members where id = $1', [memberId])).rows[0];
  if (!m) return;
  const files = (await db.query<{ file: string }>('select file from member_files where member_id = $1', [memberId])).rows.map((r) => r.file);
  const photo = (await db.query<{ p: string | null }>('select profile_photo as p from members where id = $1', [memberId])).rows[0]?.p;
  await db.transaction(async (tx) => {
    await tx.query('delete from members where id = $1', [memberId]);
    await audit({ actor: opts.actor, action: 'member.deleted', subjectRef: m.ref, reason: opts.reasonCode }, tx);
  });
  files.forEach((f) => unlink(privateDir(), safeName(f)));
  // the profile photo, unless another role of the same number still shows it
  if (photo && !(await db.query('select 1 from members where profile_photo = $1 limit 1', [photo])).rows.length) unlink(filesDir(), safeName(photo));
}
