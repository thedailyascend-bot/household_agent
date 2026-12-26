// Dashboard: the bell in the top bar. New members waiting for approval, and customer reports: every one
// waiting for a person, plus the last 7 days. Short lines only; the details open behind a click.
import express, { type Router } from 'express';
import { clock } from '../clock.js';
import { MEMBER_SQL, WAITING_SQL } from '../members/support.js';
import { getDb } from '../db/index.js';

const RECENT_DAYS = 7;
const MAX = 30;

export function notificationsAdminRouter(): Router {
  const r = express.Router();
  r.get('/admin/api/notifications', async (_req, res) => {
    const db = await getDb();
    const since = new Date(clock.now().getTime() - RECENT_DAYS * 86400_000);
    const [approvals, reports, totals] = await Promise.all([
      db.query(
        `select m.id, m.role, coalesce(m.business_name, m.full_name) as name, c.name_en as category, coalesce(m.submitted_at, m.updated_at) as at
         from members m left join categories c on c.id = m.category_id
         where m.status = 'pending_review' order by coalesce(m.submitted_at, m.updated_at) desc, m.id desc limit ${MAX}`),
      db.query(
        `select r.id, r.level, r.reason, r.status, r.created_at as at, m.role, coalesce(m.business_name, m.full_name) as name
         from reports r join members m on m.id = r.member_id
         where r.status = 'open' or (r.status = 'confirmed' and r.created_at >= $1)
         order by (r.status = 'open') desc, r.created_at desc, r.id desc limit ${MAX}`, [since]),
      db.query<{ approvals: number; reports: number; support: number; customers: number }>(
        `select (select count(*)::int from members where status = 'pending_review') as approvals,
                (select count(*)::int from reports where status = 'open') as reports,
                (select count(*)::int from support_chats s where ${WAITING_SQL('s')} and ${MEMBER_SQL('s.phone')}) as support,
                (select count(*)::int from support_chats s where ${WAITING_SQL('s')} and not ${MEMBER_SQL('s.phone')}) as customers`),
    ]);
    const support = await db.query(
      `select s.id, s.phone, s.last_at as at, (select coalesce(m.business_name, m.full_name) from members m where m.phone = s.phone order by m.id limit 1) as name, not s.waiting_team as new_work
       from support_chats s where ${WAITING_SQL('s')} and ${MEMBER_SQL('s.phone')} order by s.last_at desc limit ${MAX}`);
    const customers = await db.query(
      `select s.id, s.phone, s.last_at as at, c.display_name as name from support_chats s join contacts c on c.phone = s.phone
       where ${WAITING_SQL('s')} and not ${MEMBER_SQL('s.phone')} order by s.last_at desc limit ${MAX}`);
    res.json({ approvals: approvals.rows, reports: reports.rows, support: support.rows, customers: customers.rows, waiting: totals.rows[0] });
  });
  return r;
}
