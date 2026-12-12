// Dashboard: per-member counts for a month (PDF p3 "tracked for every member"), the monthly reports
// sent, and the full demand log (every search nobody answered).
import express, { type Router } from 'express';
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { monthOf, monthStats } from '../reports/monthly.js';

export function reportsAdminRouter(): Router {
  const r = express.Router();

  r.get('/admin/api/reports/members', async (req, res) => {
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : monthOf(clock.now());
    const db = await getDb();
    const members = (await db.query<any>(
      `select id, role, status, coalesce(business_name, full_name) as name from members
       where status in ('verified', 'suspended') order by role, name`)).rows;
    const stats = new Map((await monthStats(db, members.map((m) => Number(m.id)), month)).map((s) => [s.memberId, s]));
    const sent = new Map((await db.query<any>('select member_id, delivery from monthly_reports where month = $1', [month])).rows.map((x) => [Number(x.member_id), x.delivery]));
    res.json({ month, rows: members.map((m) => ({ ...m, stats: stats.get(Number(m.id)), report: sent.get(Number(m.id)) ?? null })) });
  });

  r.get('/admin/api/reports/demand', async (req, res) => {
    const days = [30, 90, 365].includes(Number(req.query.days)) ? Number(req.query.days) : 90;
    const db = await getDb();
    const since = new Date(clock.now().getTime() - days * 86400_000);
    const rows = await db.query(
      `select d.module, coalesce(c.name_en, initcap(d.module) || coalesce(' · ' || (d.details->>'summary'), '')) as what,
              coalesce(d.area, 'Pin ' || d.grid_lat || ', ' || d.grid_lng) as area, d.reason,
              count(*)::int as times, max(d.created_at) as last_at
       from demand_log d left join categories c on c.id = d.category_id
       where d.created_at >= $1 group by 1, 2, 3, 4 order by times desc, last_at desc limit 300`, [since]);
    res.json({ days, rows: rows.rows });
  });

  return r;
}
