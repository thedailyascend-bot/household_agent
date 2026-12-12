// Dashboard: requests, their alert rounds, and unanswered demand. Opening a request is logged.
import { currentAdmin } from './auth.js';
import express, { type Router } from 'express';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { runDueJobs } from '../jobs/queue.js';


export function requestsAdminRouter(): Router {
  const r = express.Router();

  r.get('/admin/api/requests', async (req, res) => {
    const db = await getDb();
    const status = String(req.query.status ?? '');
    const module = String(req.query.module ?? '');
    const rows = await db.query(
      `select q.id, q.ref, q.module, c.name_en as category, q.location_name, q.urgency, q.status, q.round, q.closed_reason,
              q.created_at, q.first_response_at, q.assigned_at, q.auto_assigned,
              (select count(*)::int from alerts a where a.request_id = q.id) as alerts,
              (select count(*)::int from alerts a where a.request_id = q.id and a.response = 'available') as available,
              coalesce(m.business_name, m.full_name) as assigned_to, q.stock_feedback
       from requests q join categories c on c.id = q.category_id left join members m on m.id = q.assigned_member_id
       where ($1 = '' or q.status = $1) and ($2 = '' or q.module = $2) order by q.id desc limit 300`, [status, module]);
    res.json(rows.rows);
  });

  r.get('/admin/api/requests/:id', async (req, res) => {
    const db = await getDb();
    const q = (await db.query<any>(
      `select q.*, c.name_en as category, k.display_name as seeker_name, k.ref as seeker_ref, k.channel as seeker_channel,
              st_y(q.location::geometry) as lat, st_x(q.location::geometry) as lng
       from requests q join categories c on c.id = q.category_id left join contacts k on k.phone = q.seeker_phone where q.id = $1`,
      [req.params.id])).rows[0];
    if (!q) { res.status(404).json({ error: 'Not found' }); return; }
    const alerts = await db.query(
      `select a.id, a.round, a.slot, a.distance_m, a.rank_score, a.sent_at, a.delivery, a.response, a.responded_at,
              m.id as member_id, coalesce(m.business_name, m.full_name) as member, (a.id = $2) as chosen
       from alerts a join members m on m.id = a.member_id where a.request_id = $1 order by a.round, a.id`,
      [q.id, q.assigned_alert_id ?? 0]);
    await audit({ actor: currentAdmin(), action: 'admin.viewed_request', subjectRef: q.ref, reason: 'Opened in dashboard' });
    delete q.seeker_phone; // the dashboard shows the name; the number is on the person's chat page
    delete q.location;
    const pending = (await db.query("select 1 from jobs where key = $1 and status = 'pending'", [`req:${q.ref}:followup`])).rows.length > 0;
    res.json({ request: q, alerts: alerts.rows, followupPending: pending });
  });

  // Sends this request's 24-hour follow-up ("How did it go?" -> stars) right now, without moving the clock.
  // Works on the real and the demo database; the dashboard asks first when the customer is on real WhatsApp.
  r.post('/admin/api/requests/:id/followup-now', async (req, res) => {
    const db = await getDb();
    const q = (await db.query<{ id: number; ref: string; followup_sent_at: Date | null }>('select id, ref, followup_sent_at from requests where id = $1', [req.params.id])).rows[0];
    if (!q) { res.status(404).json({ error: 'Not found' }); return; }
    const job = (await db.query<{ id: number }>(
      "update jobs set run_at = $2 where key = $1 and status = 'pending' returning id", [`req:${q.ref}:followup`, clock.now()])).rows[0];
    if (!job) { res.status(409).json({ error: q.followup_sent_at ? 'The follow-up was already sent' : 'No follow-up is waiting for this request (it is not matched, or was already answered)' }); return; }
    await runDueJobs();
    const sent = (await db.query<{ followup_sent_at: Date | null }>('select followup_sent_at from requests where id = $1', [q.id])).rows[0]?.followup_sent_at;
    await audit({ actor: currentAdmin(), action: 'admin.followup_sent_now', subjectRef: q.ref, reason: 'Follow-up sent from the dashboard without the 24-hour wait', data: { jobId: job.id } });
    if (!sent) { res.status(409).json({ error: 'The follow-up could not be sent (the customer may have answered or reported already)' }); return; }
    res.json({ ok: true, sentAt: sent });
  });

  // Unanswered demand (PDF p3): what to recruit next, and where.
  r.get('/admin/api/demand', async (_req, res) => {
    const db = await getDb();
    const since = new Date(clock.now().getTime() - 90 * 86400_000);
    const rows = await db.query(
      `select coalesce(c.name_en, initcap(d.module) || coalesce(' · ' || (d.details->>'summary'), '')) as category,
              coalesce(d.area, 'Pin ' || d.grid_lat || ', ' || d.grid_lng) as area, d.reason,
              count(*)::int as times, max(d.created_at) as last_at
       from demand_log d left join categories c on c.id = d.category_id
       where d.created_at >= $1 group by 1, 2, 3 order by times desc, last_at desc limit 100`, [since]);
    res.json(rows.rows);
  });

  return r;
}
