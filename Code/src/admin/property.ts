// Dashboard: property listings, enquiries and broker leads. Opening a listing is logged.
import { currentAdmin } from './auth.js';
import express, { type Router } from 'express';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { runDueJobs } from '../jobs/queue.js';


export function propertyAdminRouter(): Router {
  const r = express.Router();

  r.get('/admin/api/listings', async (req, res) => {
    const db = await getDb();
    const status = String(req.query.status ?? '');
    const rows = await db.query(
      `select l.id, l.property_id, l.purpose, l.ptype, l.bhk, l.price, l.area, l.status, l.published_at, l.expires_at,
              coalesce(m.business_name, m.full_name) as lister, m.role, m.status as lister_status,
              (select count(*)::int from enquiries e where e.listing_id = l.id) as enquiries,
              (select count(*)::int from listing_files f where f.listing_id = l.id and f.kind = 'photo') as photos
       from listings l join members m on m.id = l.member_id where ($1 = '' or l.status = $1) order by l.id desc limit 300`, [status]);
    res.json(rows.rows);
  });

  r.get('/admin/api/listings/:id', async (req, res) => {
    const db = await getDb();
    const l = (await db.query<any>(
      `select l.*, st_y(l.location::geometry) as lat, st_x(l.location::geometry) as lng,
              coalesce(m.business_name, m.full_name) as lister, m.role, m.id as member_id
       from listings l join members m on m.id = l.member_id where l.id = $1`, [req.params.id])).rows[0];
    if (!l) { res.status(404).json({ error: 'Not found' }); return; }
    delete l.location;
    const [files, enq] = await Promise.all([
      db.query('select id, kind, file, created_at from listing_files where listing_id = $1 order by kind, id', [l.id]),
      db.query(`select e.created_at, e.delivery, k.display_name as seeker from enquiries e left join contacts k on k.phone = e.seeker_phone
                where e.listing_id = $1 order by e.id desc`, [l.id]),
    ]);
    await audit({ actor: currentAdmin(), action: 'admin.viewed_listing', subjectRef: l.ref, reason: 'Opened in dashboard' });
    res.json({ listing: l, files: files.rows, enquiries: enq.rows });
  });

  r.get('/admin/api/leads', async (_req, res) => {
    const db = await getDb();
    const rows = await db.query(
      `select d.id, d.purpose, d.ptype, d.bhk, d.budget, d.area, d.created_at, (d.seeker_phone is null) as seeker_deleted,
              k.display_name as seeker_name, k.channel as seeker_channel,
              d.followup_sent_at, d.outcome, d.outcome_at, coalesce(h.business_name, h.full_name) as helped_by,
              (select count(*)::int from lead_recipients x where x.lead_id = d.id) as brokers,
              (select count(*)::int from lead_recipients x where x.lead_id = d.id and x.delivery = 'sent') as delivered,
              (select count(*)::int from lead_recipients x where x.lead_id = d.id and x.no_contact_at is not null) as no_contact,
              (select count(*)::int from reports r where r.lead_id = d.id) as reports,
              exists (select 1 from jobs j where j.key = 'lead:' || d.ref || ':followup' and j.status = 'pending') as followup_pending
       from leads d left join contacts k on k.phone = d.seeker_phone left join members h on h.id = d.helped_member_id
       order by d.id desc limit 200`);
    res.json(rows.rows);
  });

  // For demos: ask the customer "How is it going?" now instead of 24 hours after the lead.
  r.post('/admin/api/leads/:id/followup-now', async (req, res) => {
    const db = await getDb();
    const l = (await db.query<{ id: number; ref: string; followup_sent_at: Date | null }>('select id, ref, followup_sent_at from leads where id = $1', [req.params.id])).rows[0];
    if (!l) { res.status(404).json({ error: 'Not found' }); return; }
    const job = (await db.query<{ id: number }>(
      "update jobs set run_at = $2 where key = $1 and status = 'pending' returning id", [`lead:${l.ref}:followup`, clock.now()])).rows[0];
    if (!job) { res.status(409).json({ error: l.followup_sent_at ? 'The follow-up was already sent' : 'No follow-up is waiting for this lead (no broker got it, or it was already answered)' }); return; }
    await runDueJobs();
    const sent = (await db.query<{ followup_sent_at: Date | null }>('select followup_sent_at from leads where id = $1', [l.id])).rows[0]?.followup_sent_at;
    await audit({ actor: currentAdmin(), action: 'admin.followup_sent_now', subjectRef: l.ref, reason: 'Lead follow-up sent from the dashboard without the 24-hour wait', data: { jobId: job.id } });
    if (!sent) { res.status(409).json({ error: 'The follow-up could not be sent (the customer may have answered or reported already)' }); return; }
    res.json({ ok: true, sentAt: sent });
  });

  return r;
}
