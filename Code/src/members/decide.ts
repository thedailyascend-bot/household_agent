// The one place where an application is approved or rejected: by a person on the dashboard, or by the automatic
// check (members/autoApprove.ts). Only an application that is still waiting is decided, and only once.
import { rmSync } from 'node:fs';
import path from 'node:path';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { privateDir } from '../config.js';
import { getDb } from '../db/index.js';
import { t, type TextKey } from '../i18n.js';
import { getContact } from '../messaging/contacts.js';
import { send, type SendStatus } from '../messaging/outbox.js';
import { approvalMessage, templateMessage } from '../messaging/templates.js';
import { RETENTION } from '../privacy/policy.js';
import { nameMatch, type Member } from './members.js';

export interface Decided { nameMatch: ReturnType<typeof nameMatch>; delivery: SendStatus }

const photosGone = () => new Date(clock.now().getTime() + RETENTION.idPhotosAfterDecisionDays * 86400_000);
async function wording(m: Member) {
  const lang = (await getContact(m.phone))?.lang ?? 'en';
  // a company's approval names the company; everyone else's names their role
  const role = m.role === 'employer' ? (m.business_name ?? t(lang, 'role_employer')) : t(lang, `role_${m.role}` as TextKey);
  return { lang, role, first: (m.full_name ?? '').split(' ')[0] };
}

/** undefined: it was no longer waiting (someone else decided, or they sent it again). */
export async function approveMember(m: Member, x: { by: string; idName: string | null; note?: string | null; auto?: boolean }): Promise<Decided | undefined> {
  const db = await getDb(), now = clock.now(), match = nameMatch(m.full_name ?? '', x.idName ?? '');
  const done = await db.transaction(async (tx) => {
    const r = await tx.query(
      `update members set status = 'verified', verified_at = $2, reviewed_at = $2, reviewed_by = $3, id_name = $4, name_match = $5,
         age_confirmed = true, decision_reason = $6, updated_at = $2 where id = $1 and status = 'pending_review' and submitted_at is not distinct from $7 returning id`,
      [m.id, now, x.by, x.idName, match, x.note ?? null, m.submitted_at]);
    if (!r.rows.length) return false;
    await tx.query("update member_files set delete_after = $2 where member_id = $1 and kind in ('id_photo', 'selfie')", [m.id, photosGone()]);
    if (m.role === 'employer') await tx.query("update member_files set doc_checked_by = $2 where member_id = $1 and kind = 'company_doc'", [m.id, x.by]);
    await tx.query('update member_auto_checks set id_name = null where member_id = $1', [m.id]);
    await audit({ actor: x.auto ? 'system' : x.by, action: 'member.verified', subjectRef: m.ref, reason: x.auto ? 'approved_by_automatic_check' : match === 'mismatch' ? 'approved_with_override' : 'approved',
      data: { role: m.role, idMethod: m.id_method, nameMatch: match } }, tx);
    return true;
  });
  if (!done) return undefined;
  const w = await wording(m);
  const delivery = await send(m.phone, approvalMessage(m.role, w.lang, w.first, w.role));
  await (await import('../services/waitlist.js')).waitlistFor(Number(m.id)); // anyone waiting for this kind of help nearby
  return { nameMatch: match, delivery };
}

export async function rejectMember(m: Member, x: { by: string; code: string; note?: string | null }): Promise<{ delivery: SendStatus } | undefined> {
  const db = await getDb(), now = clock.now();
  let deletedNow: string[] = [];
  const done = await db.transaction(async (tx) => {
    const r = await tx.query(
      `update members set status = 'rejected', reviewed_at = $2, reviewed_by = $3, decision_reason = $4, updated_at = $2
       where id = $1 and status = 'pending_review' returning id`, [m.id, now, x.by, x.note ?? null]);
    if (!r.rows.length) return false;
    await tx.query("update member_files set delete_after = $2 where member_id = $1 and kind in ('id_photo', 'selfie')", [m.id, photosGone()]);
    await tx.query('update member_auto_checks set id_name = null where member_id = $1', [m.id]);
    if (x.code === 'unmasked_aadhaar') { // a full Aadhaar number must not stay with us even for a week
      deletedNow = (await tx.query<{ file: string }>("delete from member_files where member_id = $1 and kind = 'id_photo' returning file", [m.id])).rows.map((f) => f.file);
    }
    await audit({ actor: x.by, action: 'member.rejected', subjectRef: m.ref, reason: x.code, data: { role: m.role } }, tx);
    return true;
  });
  if (!done) return undefined;
  deletedNow.forEach((f) => rmSync(path.join(privateDir(), path.basename(f)), { force: true }));
  const w = await wording(m);
  return { delivery: await send(m.phone, templateMessage('verification_rejected', w.lang, [w.first, w.role, t(w.lang, `rej_${x.code}` as TextKey)], ['menu:register', 'nav:menu'])) };
}
