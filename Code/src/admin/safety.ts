// Dashboard: safety queue (critical reviews in 24 h, appeals in 48 h), reports, silent signals,
// and the actions only a person may take. Free text from the reviewer is kept on the row and sent to
// the member; the legal log gets codes only.
import { currentAdmin } from './auth.js';
import express, { type Router } from 'express';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { adminLift, adminSuspend, askAppeal, decideAppeal, dismissReport, upholdReport, type AppealDecision } from '../safety/reports.js';

const oneLine = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);

export function safetyAdminRouter(): Router {
  const r = express.Router();
  r.use('/admin/api/safety', express.json({ limit: '20kb' }));

  r.get('/admin/api/safety', async (_req, res) => {
    const db = await getDb();
    const now = clock.now();
    const reportCols = `r.id, r.ref, r.level, r.reason, r.status, r.points, r.source, r.created_at, r.review_due_at, r.reviewed_at, r.reviewed_by, r.review_note,
      (r.review_due_at is not null and r.review_due_at < $1 and r.status = 'open') as overdue,
      m.id as member_id, coalesce(m.business_name, m.full_name) as member, m.role, m.status as member_status, q.ref as request_ref, ld.ref as lead_ref`;
    const from = 'from reports r join members m on m.id = r.member_id left join requests q on q.id = r.request_id left join leads ld on ld.id = r.lead_id';
    const [open, recent, appeals, signals] = await Promise.all([
      db.query(`select ${reportCols} ${from} where r.status = 'open' order by r.review_due_at nulls last`, [now]),
      db.query(`select ${reportCols} ${from} order by r.id desc limit 100`, [now]),
      db.query(
        `select a.id, a.ref, a.kind, a.note, a.status, a.created_at, a.due_at, a.decided_at, a.decision_reason, a.waiting_member, a.with_warning,
                (a.status = 'open' and a.due_at < $1) as overdue,
                coalesce((select json_agg(json_build_object('sender', x.sender, 'body', x.body, 'at', x.created_at, 'by', x.created_by) order by x.id)
                          from appeal_messages x where x.appeal_id = a.id), '[]'::json) as messages,
                m.id as member_id, coalesce(m.business_name, m.full_name) as member, m.status as member_status, m.suspension_reason, rp.reason as report_reason
         from appeals a join members m on m.id = a.member_id left join reports rp on rp.id = a.report_id
         order by (a.status = 'open') desc, a.due_at limit 100`, [now]),
      db.query(
        `select s.id, s.kind, s.detail, s.created_at, s.member_id, coalesce(m.business_name, m.full_name) as member, q.ref as request_ref
         from signals s left join members m on m.id = s.member_id left join requests q on q.id = s.request_id
         where s.status = 'open' order by s.id desc limit 100`),
    ]);
    res.json({ open: open.rows, recent: recent.rows, appeals: appeals.rows, signals: signals.rows });
  });

  r.post('/admin/api/safety/reports/:id/:action', async (req, res) => {
    const note = oneLine(req.body?.note);
    const id = Number(req.params.id);
    const ok = req.params.action === 'dismiss' ? await dismissReport(id, currentAdmin(), note)
      : req.params.action === 'uphold' ? await upholdReport(id, currentAdmin(), note) : false;
    if (!ok) { res.status(409).json({ error: 'This report cannot be changed that way (already decided?)' }); return; }
    res.json({ ok: true });
  });

  r.post('/admin/api/safety/appeals/:id', async (req, res) => {
    const reason = oneLine(req.body?.reason);
    if (!reason) { res.status(400).json({ error: 'Write the reason the member will see' }); return; }
    const d = req.body?.decision as AppealDecision | undefined;
    const decision: AppealDecision = d === 'grant' || d === 'grant_warning' || d === 'deny' ? d : req.body?.grant === true ? 'grant' : 'deny';
    const ok = await decideAppeal(Number(req.params.id), decision, currentAdmin(), reason);
    if (!ok) { res.status(409).json({ error: 'This appeal was already answered' }); return; }
    res.json({ ok: true });
  });

  // Ask the member for more before deciding: sent to them on WhatsApp, their answer comes back here.
  r.post('/admin/api/safety/appeals/:id/ask', async (req, res) => {
    const question = String(req.body?.question ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!question) { res.status(400).json({ error: 'Write the question the member will see' }); return; }
    const ok = await askAppeal(Number(req.params.id), currentAdmin(), question);
    if (!ok) { res.status(409).json({ error: 'This appeal was already answered' }); return; }
    res.json({ ok: true });
  });

  r.post('/admin/api/safety/signals/:id/dismiss', async (req, res) => {
    const db = await getDb();
    const s = (await db.query<{ kind: string }>("update signals set status = 'dismissed' where id = $1 and status = 'open' returning kind", [req.params.id])).rows[0];
    if (!s) { res.status(409).json({ error: 'Already dismissed' }); return; }
    await audit({ actor: currentAdmin(), action: 'signal.dismissed', reason: s.kind, data: { signalId: Number(req.params.id) } });
    res.json({ ok: true });
  });

  r.post('/admin/api/safety/members/:id/:action', async (req, res) => {
    const id = Number(req.params.id);
    const ok = req.params.action === 'suspend' ? await adminSuspend(id, currentAdmin()) : req.params.action === 'lift' ? await adminLift(id, currentAdmin()) : false;
    if (!ok) { res.status(409).json({ error: 'Not possible in the member\'s current state' }); return; }
    res.json({ ok: true });
  });

  return r;
}
