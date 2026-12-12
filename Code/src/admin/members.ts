// Dashboard: verification queue and members. Every view of a person's details or photos is
// recorded in the legal log; decisions go there as reason CODES (free text stays on the member row).
import { currentAdmin } from './auth.js';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import express, { type Router } from 'express';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { filesDir, privateDir } from '../config.js';
import { profilePhotoOf, removeProfilePhoto } from '../members/profilePhoto.js';
import { getDb } from '../db/index.js';
import type { TextKey } from '../i18n.js';
import { t } from '../i18n.js';
import { getContact } from '../messaging/contacts.js';
import { send } from '../messaging/outbox.js';
import { approvalMessage, templateMessage } from '../messaging/templates.js';
import { getMember, nameMatch } from '../members/members.js';
import { RETENTION } from '../privacy/policy.js';
import { reversePenalty } from '../services/shops.js';
import { breakdownOf } from '../safety/score.js';

export const REJECT_REASONS = ['photo_unclear', 'name_mismatch', 'selfie_mismatch', 'under_18', 'unmasked_aadhaar', 'duplicate', 'company_docs_invalid', 'other'] as const;

const MEMBER_COLS = `m.id, m.ref, m.phone, m.role, m.status, m.profile_photo, m.full_name, m.birth_year, m.business_name, m.category_id,
  c.name_en as category, m.location_name, st_y(m.location::geometry) as lat, st_x(m.location::geometry) as lng,
  m.reference_name, m.reference_phone, m.id_method, m.id_doc_type, m.id_name, m.id_provider_ref, m.name_match,
  m.age_confirmed, m.liveness_code, m.decision_reason, m.reviewed_by, m.reviewed_at, m.submitted_at, m.verified_at,
  m.created_at, m.updated_at, m.suspension_reason, m.suspended_until, m.new_since, m.experience_years, m.about, m.open_to_work, k.display_name, k.channel`;
const FROM = 'from members m join contacts k on k.phone = m.phone left join categories c on c.id = m.category_id';

export function membersAdminRouter(): Router {
  const r = express.Router();
  r.use('/admin/api/members', express.json({ limit: '50kb' }));

  r.get('/admin/api/members', async (req, res) => {
    const db = await getDb();
    const status = String(req.query.status ?? '');
    const role = String(req.query.role ?? '');
    const q = String(req.query.q ?? '').trim().toLowerCase();
    const rows = await db.query(
      `select ${MEMBER_COLS} ${FROM}
       where ($1 = '' or m.status = $1) and ($2 = '' or m.role = $2)
         and ($3 = '' or strpos(lower(coalesce(m.full_name, '') || ' ' || coalesce(m.business_name, '')), $3) > 0 or strpos(m.phone, $3) > 0)
         and m.status <> 'draft'
       order by case when m.status = 'pending_review' then m.submitted_at end asc nulls last, m.updated_at desc
       limit 300`,
      [status, role, q],
    );
    res.json(rows.rows);
  });

  r.get('/admin/api/members/:id', async (req, res) => {
    const db = await getDb();
    const m = (await db.query<any>(`select ${MEMBER_COLS} ${FROM} where m.id = $1`, [req.params.id])).rows[0];
    if (!m) { res.status(404).json({ error: 'Not found' }); return; }
    const penalties = (await db.query(
      `select p.id, p.kind, p.points, p.status, p.created_at, p.reversed_at, p.reversed_by, q.description as item
       from member_penalties p left join requests q on q.id = p.request_id where p.member_id = $1 order by p.id desc`, [m.id])).rows;
    const [files, otherRoles, sameIdentity] = await Promise.all([
      db.query(`select id, kind, doc_type, (file ilike '%.pdf') as pdf, created_at, delete_after from member_files where member_id = $1 order by kind, doc_type`, [m.id]),
      db.query("select id, role, status, full_name from members where phone = $1 and id <> $2 and status <> 'draft'", [m.phone, m.id]),
      // Silent signal (PDF p4): the same name and birth year under a different number.
      db.query(
        `select id, role, status, phone from members where id <> $1 and phone <> $2 and lower(full_name) = lower($3) and birth_year = $4`,
        [m.id, m.phone, m.full_name ?? '', m.birth_year ?? 0]),
    ]);
    const jobRoles = m.role === 'job_seeker' ? (await db.query<{ name_en: string }>(
      'select r.name_en from member_job_roles x join job_roles r on r.id = x.role_id where x.member_id = $1 order by r.sort', [m.id])).rows.map((r) => r.name_en) : [];
    await audit({ actor: currentAdmin(), action: 'admin.viewed_member', subjectRef: m.ref, reason: 'Opened in dashboard' });
    const year = new Date(clock.now().getTime() + 5.5 * 3600_000).getUTCFullYear();
    res.json({
      member: m, jobRoles, files: files.rows, otherRoles: otherRoles.rows, sameIdentity: sameIdentity.rows, penalties,
      score: m.status === 'draft' || m.status === 'pending_review' || m.status === 'rejected' ? null : await breakdownOf(Number(m.id)),
      safety: {
        suspension: { reason: m.suspension_reason, until: m.suspended_until },
        strikes: (await db.query(
          `select s.id, s.status, s.created_at, s.expires_at, r.reason from strikes s left join reports r on r.id = s.report_id
           where s.member_id = $1 order by s.id desc`, [m.id])).rows,
        reports: (await db.query(
          'select id, level, reason, status, points, created_at, review_note from reports where member_id = $1 order by id desc limit 30', [m.id])).rows,
      },
      checks: { ageFromBirthYear: m.birth_year ? year - m.birth_year : null },
      reasons: REJECT_REASONS,
    });
  });

  r.get('/admin/api/members/:id/files/:fileId', async (req, res) => {
    const db = await getDb();
    const f = (await db.query<any>(
      'select f.kind, f.file, m.ref from member_files f join members m on m.id = f.member_id where f.id = $1 and f.member_id = $2',
      [req.params.fileId, req.params.id])).rows[0];
    const full = f && path.join(privateDir(), path.basename(f.file));
    if (!f || !existsSync(full)) { res.status(404).send('Photo not found (it may have been deleted on schedule)'); return; }
    await audit({ actor: currentAdmin(), action: 'admin.viewed_photo', subjectRef: f.ref, data: { kind: f.kind } });
    res.set('Cache-Control', 'no-store');
    res.sendFile(full);
  });

  // The member's own profile photo (customers see it): viewable, and removable if unsuitable. Both logged.
  r.get('/admin/api/members/:id/profile-photo', async (req, res) => {
    const file = await profilePhotoOf(Number(req.params.id));
    if (!file) { res.status(404).send('No profile photo'); return; }
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(filesDir(), file));
  });
  r.post('/admin/api/members/:id/profile-photo/remove', express.json(), async (req, res) => {
    if (!(await removeProfilePhoto(Number(req.params.id), currentAdmin()))) { res.status(404).json({ error: 'No profile photo to remove' }); return; }
    res.json({ ok: true });
  });

  r.post('/admin/api/penalties/:id/reverse', express.json(), async (req, res) => {
    const ok = await reversePenalty(Number(req.params.id), currentAdmin());
    if (!ok) { res.status(409).json({ error: 'Only an active point loss can be reversed' }); return; }
    res.json({ ok: true });
  });

  r.post('/admin/api/members/:id/decision', async (req, res) => {
    const b = req.body ?? {};
    const m = await getMember(Number(req.params.id));
    if (!m) { res.status(404).json({ error: 'Not found' }); return; }
    if (m.status !== 'pending_review') { res.status(409).json({ error: `This application is ${m.status}, not waiting for review` }); return; }
    const note = String(b.note ?? '').trim().slice(0, 500) || null;
    const db = await getDb();
    const now = clock.now();
    const photosGone = new Date(now.getTime() + RETENTION.idPhotosAfterDecisionDays * 86400_000);
    const contact = await getContact(m.phone);
    const lang = contact?.lang ?? 'en';
    // a company's approval names the company; everyone else's names their role
    const roleLabel = m.role === 'employer' ? (m.business_name ?? t(lang, 'role_employer')) : t(lang, `role_${m.role}` as TextKey);
    const firstName = (m.full_name ?? '').split(' ')[0];

    if (b.decision === 'approve') {
      if (b.ageConfirmed !== true) { res.status(400).json({ error: 'Tick "18 or older per the ID" to approve' }); return; }
      let idName = m.id_name;
      if (m.id_method === 'manual') {
        idName = String(b.idName ?? '').trim();
        if (!idName) { res.status(400).json({ error: 'Type the name exactly as it appears on the ID' }); return; }
      }
      if (m.role === 'employer') { // at least 2 company certificates, looked at by the reviewer
        const docs = Number((await db.query<{ n: number }>("select count(distinct doc_type)::int as n from member_files where member_id = $1 and kind = 'company_doc'", [m.id])).rows[0].n);
        if (docs < 2) { res.status(400).json({ error: 'A company needs at least 2 certificates before it can be approved' }); return; }
        if (b.docsChecked !== true) { res.status(400).json({ error: 'Tick "certificates checked: they are valid and match the company name"' }); return; }
      }
      const match = nameMatch(m.full_name ?? '', idName ?? '');
      if (match === 'mismatch' && !note) { res.status(400).json({ error: 'The names do not match. Add a note explaining why you still approve.' }); return; }
      await db.transaction(async (tx) => {
        await tx.query(
          `update members set status = 'verified', verified_at = $2, reviewed_at = $2, reviewed_by = $3, id_name = $4, name_match = $5,
             age_confirmed = true, decision_reason = $6, updated_at = $2 where id = $1`,
          [m.id, now, currentAdmin(), idName, match, note]);
        await tx.query("update member_files set delete_after = $2 where member_id = $1 and kind in ('id_photo', 'selfie')", [m.id, photosGone]);
        if (m.role === 'employer') await tx.query("update member_files set doc_checked_by = $2 where member_id = $1 and kind = 'company_doc'", [m.id, currentAdmin()]);
        await audit({ actor: currentAdmin(), action: 'member.verified', subjectRef: m.ref, reason: match === 'mismatch' ? 'approved_with_override' : 'approved',
          data: { role: m.role, idMethod: m.id_method, nameMatch: match } }, tx);
      });
      const delivery = await send(m.phone, approvalMessage(m.role, lang, firstName, roleLabel));
      await (await import('../services/waitlist.js')).waitlistFor(Number(m.id)); // anyone waiting for this kind of help nearby
      res.json({ ok: true, status: 'verified', nameMatch: match, delivery });
      return;
    }

    if (b.decision === 'reject') {
      const code = String(b.reasonCode ?? '');
      if (!(REJECT_REASONS as readonly string[]).includes(code)) { res.status(400).json({ error: 'Choose a reason' }); return; }
      let deletedNow: string[] = [];
      await db.transaction(async (tx) => {
        await tx.query(
          `update members set status = 'rejected', reviewed_at = $2, reviewed_by = $3, decision_reason = $4, updated_at = $2 where id = $1`,
          [m.id, now, currentAdmin(), note]);
        await tx.query("update member_files set delete_after = $2 where member_id = $1 and kind in ('id_photo', 'selfie')", [m.id, photosGone]);
        if (code === 'unmasked_aadhaar') { // a full Aadhaar number must not stay with us even for a week
          deletedNow = (await tx.query<{ file: string }>("delete from member_files where member_id = $1 and kind = 'id_photo' returning file", [m.id])).rows.map((x) => x.file);
        }
        await audit({ actor: currentAdmin(), action: 'member.rejected', subjectRef: m.ref, reason: code, data: { role: m.role } }, tx);
      });
      deletedNow.forEach((f) => rmSync(path.join(privateDir(), path.basename(f)), { force: true }));
      const delivery = await send(m.phone, templateMessage('verification_rejected', lang, [firstName, roleLabel, t(lang, `rej_${code}` as TextKey)], ['menu:register', 'nav:menu']));
      res.json({ ok: true, status: 'rejected', delivery });
      return;
    }
    res.status(400).json({ error: 'decision must be approve or reject' });
  });

  return r;
}
