// Dashboard: Stats. A leaderboard per kind of member (workers, shops, brokers), with a category
// filter, and the ranking weights the team can change (previewed first, every change logged).
import express, { type Router } from 'express';
import { clock } from '../clock.js';
import { doesSql } from '../members/members.js';
import { getDb } from '../db/index.js';
import { categories } from '../members/members.js';
import { scoreDetails } from '../safety/score.js';
import { checkWeights, DEFAULT_WEIGHTS, getWeights, PART_LABELS, saveWeights, SCORE_ROLES, type ScoreRole, type Weights } from '../safety/weights.js';
import { currentAdmin } from './auth.js';

const isRole = (r: unknown): r is ScoreRole => (SCORE_ROLES as readonly string[]).includes(String(r));

/** Every verified member of this kind (and category), best first, with the numbers behind each score. */
async function leaderboard(role: ScoreRole, categoryId: number | null, override?: Weights) {
  const db = await getDb();
  const now = clock.now();
  const members = (await db.query<any>(
    `select m.id, m.ref, m.full_name, m.business_name, m.location_name, m.category_id, m.verified_at,
            c.name_en as category,
            (select count(*)::int from reports r where r.member_id = m.id and r.status = 'confirmed') as reports,
            (select count(*)::int from strikes s where s.member_id = m.id and s.status = 'active' and s.expires_at > $3) as strikes,
            (select count(*)::int from listings g where g.member_id = m.id and g.status = 'active') as listings
     from members m left join categories c on c.id = m.category_id
     where m.role = $1 and m.status = 'verified' and ($2::int is null or ${doesSql('m', '$2')})`, [role, categoryId, now])).rows;
  const details = await scoreDetails(db, members.map((m) => Number(m.id)), now, override ? { [role]: override } : undefined);
  const rows = members.map((m) => {
    const d = details.get(Number(m.id))!;
    const s = d.stats;
    const stars = s.ratings.length ? +(s.ratings.reduce((a, x) => a + x.r, 0) / s.ratings.length).toFixed(1) : null;
    return {
      id: Number(m.id), ref: m.ref, name: m.business_name || m.full_name, person: m.full_name, area: m.location_name, category: m.category,
      score: d.score.total, isNew: d.score.isNew, parts: d.score.parts, minus: d.score.minus, categoryAverage: d.score.categoryAverage,
      stars, ratings: s.ratings.length, jobs: s.matchedJobs, completed: s.completed, noShow: s.noShow, problem: s.problem,
      alerts: s.delivered, accepted: s.available, medianResponseSec: s.medianResponseSec,
      leads: s.leads ?? 0, answered: s.answered ?? 0, noContact: s.noContact ?? 0, helped: s.helped ?? 0,
      reports: Number(m.reports), strikes: Number(m.strikes), listings: Number(m.listings), lastActivity: s.lastActivity,
    };
  });
  // Best first; on a tie, more jobs (or leads), then the earlier verified.
  rows.sort((a, b) => b.score - a.score || b.jobs - a.jobs || a.id - b.id);
  return rows.map((r, i) => ({ ...r, rank: i + 1 }));
}

export function statsAdminRouter(): Router {
  const r = express.Router();
  r.use('/admin/api/stats', express.json({ limit: '20kb' }));

  r.get('/admin/api/stats', async (req, res) => {
    const role = req.query.role ?? 'worker';
    if (!isRole(role)) { res.status(400).json({ error: 'role must be worker, shop or broker' }); return; }
    const category = req.query.category ? Number(req.query.category) : null;
    if (category !== null && !Number.isInteger(category)) { res.status(400).json({ error: 'Unknown category' }); return; }
    const rows = await leaderboard(role, category);
    const cats = role === 'broker' ? [] : await categories(role === 'shop' ? 'shop' : 'service');
    const weights = await getWeights();
    res.json({ role, rows, categories: cats.map((c) => ({ id: c.id, name: c.name_en })), weights: weights[role], defaults: DEFAULT_WEIGHTS[role], labels: PART_LABELS[role] });
  });

  // How the leaderboard would look with these weights (nothing is saved).
  r.post('/admin/api/stats/preview', async (req, res) => {
    const { role, weights } = req.body ?? {};
    const category = req.body?.category ? Number(req.body.category) : null;
    if (!isRole(role)) { res.status(400).json({ error: 'role must be worker, shop or broker' }); return; }
    const bad = checkWeights(weights);
    if (bad) { res.status(400).json({ error: bad }); return; }
    const [now, next] = await Promise.all([leaderboard(role, category), leaderboard(role, category, weights)]);
    const before = new Map(now.map((x) => [x.id, x]));
    res.json({ rows: next.map((x) => ({ ...x, oldRank: before.get(x.id)?.rank ?? null, oldScore: before.get(x.id)?.score ?? null })) });
  });

  r.post('/admin/api/stats/weights', async (req, res) => {
    const { role, weights } = req.body ?? {};
    if (!isRole(role)) { res.status(400).json({ error: 'role must be worker, shop or broker' }); return; }
    const bad = checkWeights(weights);
    if (bad) { res.status(400).json({ error: bad }); return; }
    const all = await saveWeights(role, weights, currentAdmin());
    res.json({ ok: true, weights: all[role] });
  });

  return r;
}
