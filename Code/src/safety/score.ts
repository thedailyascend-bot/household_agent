// The 100-point score (PDF p5): customer rating 35 + reliability 30 + recency 20 + response 15,
// minus confirmed reports. New members start at the category average and blend into their own score
// over their first 10 jobs. Stats are gathered with SQL (inside the caller's transaction); the maths
// is a pure function so the PDF's rules can be tested directly.
import { clock } from '../clock.js';
import { getDb, type Tx } from '../db/index.js';
import { setScoreProvider } from '../services/engine.js';
import { SCORE } from './rules.js';
import { DEFAULT_WEIGHTS, getWeights, type ScoreRole, type Weights } from './weights.js';

export interface Stats {
  id: number;
  role: string;
  categoryId: number | null;
  matchedJobs: number;                          // since new_since, minus reported no-shows (for the NEW badge)
  ratings: Array<{ r: number; at: Date }>;      // oldest first
  completed: number; noShow: number; problem: number;
  delivered: number; available: number; medianResponseSec: number | null;
  lastActivity: Date | null;
  minus: number;                                // confirmed report points + active point losses
  // Brokers (from broker leads): leads received, leads the customer answered about, "never contacted me", "this broker helped".
  leads?: number; answered?: number; noContact?: number; helped?: number;
}

export interface Breakdown {
  total: number;
  isNew: boolean;
  matchedJobs: number;
  parts: { rating: number; reliability: number; recency: number; response: number };
  minus: number;
  own: number;                                  // the member's own score before the new-member blend
  categoryAverage: number;
  averageStars: number | null;                  // shown only for established members
  weights: Weights;                             // the most each part can give
}

const clamp = (n: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, n));
const DAY = 86400_000;

/** Pure: one member's score. prior = the category's average rating and score. */
export function computeScore(s: Stats, now: Date, prior: { rating: number; score: number }, partWeights?: Weights): Breakdown {
  const W = partWeights ?? DEFAULT_WEIGHTS[(s.role as ScoreRole)] ?? SCORE.weights;
  // Rating: recent ratings count more; the first two low ratings count half; lean on the category until 10.
  let lowSeen = 0, sum = 0, weights = 0;
  for (const x of s.ratings) {
    let w = now.getTime() - new Date(x.at).getTime() <= SCORE.recentDays * DAY ? 1 : SCORE.olderRatingWeight;
    if (x.r <= SCORE.lowRating && lowSeen++ < SCORE.halfWeightLowRatings) w *= 0.5;
    sum += x.r * w;
    weights += w;
  }
  const k = Math.max(0, SCORE.ratingPriorJobs - s.ratings.length);
  const avg = (sum + prior.rating * k) / (weights + k || 1);
  const rating = W.rating * clamp((avg - 1) / 4);

  // Reliability: finished out of accepted; a no-show hurts twice as much.
  const outcomes = s.completed + s.noShow + s.problem;
  const kr = Math.max(0, SCORE.reliabilityPriorJobs - outcomes);
  const rel = (s.completed + SCORE.reliabilityPrior * kr) / (s.completed + SCORE.noShowWeight * s.noShow + s.problem + kr || 1);
  let reliability = W.reliability * clamp(rel);

  // Recency: full while active; after 60 days without activity it falls slowly, and recovers on return.
  const idle = s.lastActivity ? (now.getTime() - new Date(s.lastActivity).getTime()) / DAY : 0;
  const rec = idle <= SCORE.inactiveDays ? 1 : clamp(1 - (idle - SCORE.inactiveDays) / (SCORE.zeroAtDays - SCORE.inactiveDays));
  const recency = W.recency * rec;

  // Response: how often (accepts / alerts delivered) and how quickly (median time to "Available").
  const rate = s.delivered ? s.available / s.delivered : 0;
  const speed = s.medianResponseSec == null ? 0 : clamp(1 - (s.medianResponseSec - SCORE.fastSeconds) / (SCORE.slowSeconds - SCORE.fastSeconds));
  const own = SCORE.responseRateShare * rate + (1 - SCORE.responseRateShare) * speed;
  const ka = Math.max(0, SCORE.responsePriorAlerts - s.delivered);
  const resp = (own * s.delivered + SCORE.responsePrior * ka) / (s.delivered + ka || 1);
  let response = W.response * clamp(resp);

  if (s.role === 'broker') {
    // Brokers have no jobs or alerts: "called the customer" and "customers helped" come from the lead check-in.
    const ans = s.answered ?? 0;
    const kb = Math.max(0, SCORE.reliabilityPriorJobs - ans);
    reliability = W.reliability * clamp((ans - (s.noContact ?? 0) + SCORE.reliabilityPrior * kb) / (ans + kb || 1));
    const helpedShare = ans ? clamp((s.helped ?? 0) / ans / SCORE.helpedFullShare) : 0;
    response = W.response * clamp((helpedShare * ans + SCORE.helpedPrior * kb) / (ans + kb || 1));
  }

  const gross = rating + reliability + recency + response;
  const ownTotal = clamp(gross - s.minus, 0, 100);
  const isNew = s.matchedJobs < SCORE.newMemberJobs;
  // New members start at the category average and move to their own score job by job.
  // Confirmed reports are subtracted in full either way.
  const share = Math.min(1, s.matchedJobs / SCORE.newMemberJobs);
  const total = isNew ? clamp(prior.score * (1 - share) + gross * share - s.minus, 0, 100) : ownTotal;
  return {
    total: Math.round(total * 10) / 10, isNew, matchedJobs: s.matchedJobs,
    parts: { rating: +rating.toFixed(1), reliability: +reliability.toFixed(1), recency: +recency.toFixed(1), response: +response.toFixed(1) },
    minus: s.minus, own: +ownTotal.toFixed(1), categoryAverage: +prior.score.toFixed(1),
    averageStars: s.ratings.length && !isNew ? +(s.ratings.reduce((a, x) => a + x.r, 0) / s.ratings.length).toFixed(1) : null,
    weights: W,
  };
}

/** Gathers stats for these members (use tx inside a transaction). Brokers come from their leads. */
export async function gatherStats(db: Tx, ids: number[], now: Date): Promise<Stats[]> {
  if (!ids.length) return [];
  const brokers = (await db.query<{ id: number }>("select id from members where id = any($1::bigint[]) and role = 'broker'", [ids])).rows.map((r) => Number(r.id));
  const others = ids.filter((id) => !brokers.includes(id));
  return [...(await gatherJobStats(db, others, now)), ...(await gatherBrokerStats(db, brokers, now))];
}

async function gatherBrokerStats(db: Tx, ids: number[], now: Date): Promise<Stats[]> {
  if (!ids.length) return [];
  const since = `(m.new_since is null or l.created_at >= m.new_since)`;
  const rows = (await db.query<any>(
    `select m.id, m.role, m.category_id,
       (select count(*)::int from lead_recipients x join leads l on l.id = x.lead_id where x.member_id = m.id and x.delivery = 'sent' and ${since}) as leads,
       (select coalesce(json_agg(json_build_object('r', x.rating, 'at', x.rated_at) order by x.rated_at), '[]'::json)
          from lead_recipients x join leads l on l.id = x.lead_id where x.member_id = m.id and x.rating is not null and ${since}) as ratings,
       (select count(*)::int from lead_recipients x join leads l on l.id = x.lead_id
          where x.member_id = m.id and x.delivery = 'sent' and (l.outcome is not null or x.no_contact_at is not null) and ${since}) as answered,
       (select count(*)::int from lead_recipients x join leads l on l.id = x.lead_id where x.member_id = m.id and x.no_contact_at is not null and ${since}) as no_contact,
       (select count(*)::int from leads l where l.helped_member_id = m.id and ${since}) as helped,
       greatest((select max(l.created_at) from lead_recipients x join leads l on l.id = x.lead_id where x.member_id = m.id and x.delivery = 'sent'),
                (select max(g.updated_at) from listings g where g.member_id = m.id), m.verified_at, m.new_since) as last_activity,
       (select coalesce(sum(r.points), 0)::int from reports r where r.member_id = m.id and r.status = 'confirmed' and r.created_at >= $2)
         + (select coalesce(sum(p.points), 0)::int from member_penalties p where p.member_id = m.id and p.status = 'active' and p.created_at >= $3) as minus
     from members m where m.id = any($1::bigint[])`,
    [ids, new Date(now.getTime() - SCORE.recentDays * DAY), new Date(now.getTime() - 30 * DAY)])).rows;
  return rows.map((r) => ({
    id: Number(r.id), role: r.role, categoryId: r.category_id, matchedJobs: Number(r.leads),
    ratings: (typeof r.ratings === 'string' ? JSON.parse(r.ratings) : r.ratings).map((x: any) => ({ r: Number(x.r), at: new Date(x.at) })),
    completed: 0, noShow: 0, problem: 0, delivered: 0, available: 0, medianResponseSec: null,
    lastActivity: r.last_activity ? new Date(r.last_activity) : null, minus: Number(r.minus),
    leads: Number(r.leads), answered: Number(r.answered), noContact: Number(r.no_contact), helped: Number(r.helped),
  }));
}

async function gatherJobStats(db: Tx, ids: number[], now: Date): Promise<Stats[]> {
  if (!ids.length) return [];
  const rows = (await db.query<any>(
    `select m.id, m.role, m.category_id,
       (select count(*)::int from requests q where q.assigned_member_id = m.id and (m.new_since is null or q.assigned_at >= m.new_since)
          and q.outcome is distinct from 'no_show') as matched_jobs,
       (select coalesce(json_agg(json_build_object('r', q.rating, 'at', q.rated_at) order by q.rated_at), '[]'::json) from requests q
          where q.assigned_member_id = m.id and q.rating is not null and (m.new_since is null or q.assigned_at >= m.new_since)) as ratings,
       (select count(*)::int from requests q where q.assigned_member_id = m.id and q.outcome = 'completed' and (m.new_since is null or q.assigned_at >= m.new_since)) as completed,
       (select count(*)::int from requests q where q.assigned_member_id = m.id and q.outcome = 'no_show' and (m.new_since is null or q.assigned_at >= m.new_since)) as no_show,
       (select count(*)::int from requests q where q.assigned_member_id = m.id and q.outcome = 'problem' and (m.new_since is null or q.assigned_at >= m.new_since)) as problem,
       (select count(*)::int from alerts a where a.member_id = m.id and a.delivery = 'sent' and a.sent_at >= $2) as delivered,
       (select count(*)::int from alerts a where a.member_id = m.id and a.response = 'available' and a.sent_at >= $2) as available,
       (select percentile_cont(0.5) within group (order by extract(epoch from a.responded_at - a.sent_at))
          from alerts a where a.member_id = m.id and a.response = 'available' and a.sent_at >= $2) as median_sec,
       greatest((select max(a.responded_at) from alerts a where a.member_id = m.id), (select max(q.assigned_at) from requests q where q.assigned_member_id = m.id),
                m.verified_at, m.new_since) as last_activity,
       (select coalesce(sum(r.points), 0)::int from reports r where r.member_id = m.id and r.status = 'confirmed' and r.created_at >= $2)
         + (select coalesce(sum(p.points), 0)::int from member_penalties p where p.member_id = m.id and p.status = 'active' and p.created_at >= $3) as minus
     from members m where m.id = any($1::bigint[])`,
    [ids, new Date(now.getTime() - SCORE.recentDays * DAY), new Date(now.getTime() - 30 * DAY)])).rows;
  return rows.map((r) => ({
    id: Number(r.id), role: r.role, categoryId: r.category_id, matchedJobs: Number(r.matched_jobs),
    ratings: (typeof r.ratings === 'string' ? JSON.parse(r.ratings) : r.ratings).map((x: any) => ({ r: Number(x.r), at: new Date(x.at) })),
    completed: Number(r.completed), noShow: Number(r.no_show), problem: Number(r.problem),
    delivered: Number(r.delivered), available: Number(r.available), medianResponseSec: r.median_sec == null ? null : Number(r.median_sec),
    lastActivity: r.last_activity ? new Date(r.last_activity) : null, minus: Number(r.minus),
  }));
}

/** Scores for these members, with category averages from the verified members of the same role and category. */
export async function scoresFor(db: Tx, ids: number[], now = clock.now()): Promise<Map<number, Breakdown>> {
  return new Map([...(await scoreDetails(db, ids, now))].map(([id, x]) => [id, x.score]));
}

/** Scores and the numbers behind them. weights: the saved ones, or a proposal to preview (per role). */
export async function scoreDetails(db: Tx, ids: number[], now = clock.now(), override?: Partial<Record<ScoreRole, Weights>>): Promise<Map<number, { stats: Stats; score: Breakdown }>> {
  const out = new Map<number, { stats: Stats; score: Breakdown }>();
  if (!ids.length) return out;
  const W = { ...(await getWeights(db)), ...(override ?? {}) };
  const wOf = (s: Stats) => W[s.role as ScoreRole] ?? SCORE.weights;
  const peers = (await db.query<{ id: number }>(
    `select p.id from members p where p.status = 'verified' and exists (
       select 1 from members m where m.id = any($1::bigint[]) and m.role = p.role and m.category_id is not distinct from p.category_id)`, [ids])).rows.map((r) => Number(r.id));
  const all = await gatherStats(db, [...new Set([...ids, ...peers])], now);
  const key = (s: Stats) => `${s.role}:${s.categoryId ?? ''}`;
  const priors = new Map<string, { rating: number; score: number }>();
  for (const k of new Set(all.map(key))) {
    const group = all.filter((s) => key(s) === k);
    const ratings = group.flatMap((s) => s.ratings.map((x) => x.r));
    const rating = ratings.length ? ratings.reduce((a, b) => a + b, 0) / ratings.length : SCORE.fallbackRating;
    const established = group.filter((s) => s.matchedJobs >= SCORE.newMemberJobs)
      .map((s) => computeScore(s, now, { rating, score: SCORE.fallbackCategoryScore }, wOf(s)).own);
    const score = established.length ? established.reduce((a, b) => a + b, 0) / established.length : SCORE.fallbackCategoryScore;
    priors.set(k, { rating, score });
  }
  for (const s of all) if (ids.includes(s.id)) out.set(s.id, { stats: s, score: computeScore(s, now, priors.get(key(s))!, wOf(s)) });
  return out;
}

export async function breakdownOf(memberId: number): Promise<Breakdown | undefined> {
  const db = await getDb();
  return (await scoresFor(db, [memberId])).get(memberId);
}

// The engine ranks alerts with this score from now on (Phase 3 used a neutral placeholder).
setScoreProvider(async (tx, ids) => new Map([...(await scoresFor(tx, ids))].map(([id, b]) => [id, b.total])));
