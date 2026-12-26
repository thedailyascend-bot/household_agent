// Phase 7 (PDF p3): what the free period collects, per member, and the monthly earnings report
// ("You received 14 job alerts · You won 9 jobs · Estimated earnings ₹6,800 · Your rating 4.6 ★ ·
// top 20% of plumbers in Ambattur"), sent on the 1st of each month for the month before, from month 2.
// Also MY SCORE. Every earnings figure is an ESTIMATE from reports/rates.ts.
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { joinOrMenu, norm, registerCommand } from '../conversation/router.js';
import { getDb, type Tx } from '../db/index.js';
import { t, type Lang, type TextKey } from '../i18n.js';
import { enqueue, registerJobHandler } from '../jobs/queue.js';
import { send } from '../messaging/outbox.js';
import { templateMessage } from '../messaging/templates.js';
import { breakdownOf, scoresFor } from '../safety/score.js';
import { BROKER_LEAD_VALUE, DEFAULT_JOB_VALUE, JOB_VALUE, SHOP_REFERRAL_VALUE, TOP_MIN_PEERS } from './rates.js';

const IST = 5.5 * 3600_000;
const JOB = 'reports.monthly';

// ---------------------------------------------------------------- months (India time)
/** 'YYYY-MM' of the India-time month containing t. */
export const monthOf = (t: Date) => new Date(t.getTime() + IST).toISOString().slice(0, 7);
/** [start, end) of an India-time month. */
export function monthRange(month: string): { from: Date; to: Date } {
  const [y, m] = month.split('-').map(Number);
  return { from: new Date(Date.UTC(y, m - 1, 1) - IST), to: new Date(Date.UTC(y, m, 1) - IST) };
}
const prevMonth = (month: string) => monthOf(new Date(monthRange(month).from.getTime() - 1));
const monthName = (month: string, lang: Lang) =>
  new Date(monthRange(month).from.getTime() + IST).toLocaleDateString(lang === 'ta' ? 'ta-IN' : 'en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** Next 1st of a month, 09:00 India time, strictly after t. */
function nextFirst(t: Date): Date {
  const local = new Date(t.getTime() + IST);
  let run = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1, 9) - IST;
  if (run <= t.getTime()) run = Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1, 9) - IST;
  return new Date(run);
}

// ---------------------------------------------------------------- what is counted (PDF p3 table)
export interface MonthStats {
  memberId: number; role: string; slug: string | null; category: string | null; categoryTa: string | null;
  alerts: number; won: number; completed: number; problems: number; noShows: number;
  medianResponseSec: number | null; stars: number | null; leads: number; enquiries: number; activeListings: number;
  estimated: number;   // rupees, ESTIMATED
}

export async function monthStats(db: Tx, memberIds: number[], month: string): Promise<MonthStats[]> {
  if (!memberIds.length) return [];
  const { from, to } = monthRange(month);
  const rows = (await db.query<any>(
    `select m.id, m.role, c.slug, c.name_en as category, c.name_ta as category_ta,
       (select count(*)::int from alerts a where a.member_id = m.id and a.delivery = 'sent' and a.sent_at >= $2 and a.sent_at < $3) as alerts,
       (select count(*)::int from requests q where q.assigned_member_id = m.id and q.assigned_at >= $2 and q.assigned_at < $3 and q.outcome is distinct from 'no_show') as won,
       (select count(*)::int from requests q where q.assigned_member_id = m.id and q.assigned_at >= $2 and q.assigned_at < $3 and q.outcome = 'completed') as completed,
       (select count(*)::int from requests q where q.assigned_member_id = m.id and q.assigned_at >= $2 and q.assigned_at < $3 and q.outcome = 'problem') as problems,
       (select count(*)::int from requests q where q.assigned_member_id = m.id and q.assigned_at >= $2 and q.assigned_at < $3 and q.outcome = 'no_show') as no_shows,
       (select percentile_cont(0.5) within group (order by extract(epoch from a.responded_at - a.sent_at)) from alerts a
          where a.member_id = m.id and a.response = 'available' and a.sent_at >= $2 and a.sent_at < $3) as median_sec,
       (select round(avg(q.rating)::numeric, 1) from requests q where q.assigned_member_id = m.id and q.rating is not null
          and (m.new_since is null or q.assigned_at >= m.new_since)) as stars,
       (select count(*)::int from lead_recipients r join leads l on l.id = r.lead_id where r.member_id = m.id and r.delivery = 'sent' and l.created_at >= $2 and l.created_at < $3) as leads,
       (select count(*)::int from enquiries e join listings l on l.id = e.listing_id where l.member_id = m.id and e.created_at >= $2 and e.created_at < $3) as enquiries,
       (select count(*)::int from listings l where l.member_id = m.id and l.status = 'active') as active_listings
     from members m left join categories c on c.id = m.category_id where m.id = any($1::bigint[])`,
    [memberIds, from, to])).rows;
  return rows.map((r) => {
    const won = Number(r.won), leads = Number(r.leads);
    const estimated = r.role === 'worker' ? won * (JOB_VALUE[r.slug] ?? DEFAULT_JOB_VALUE)
      : r.role === 'shop' ? won * SHOP_REFERRAL_VALUE : r.role === 'broker' ? leads * BROKER_LEAD_VALUE : 0;
    return {
      memberId: Number(r.id), role: r.role, slug: r.slug, category: r.category, categoryTa: r.category_ta,
      alerts: Number(r.alerts), won, completed: Number(r.completed), problems: Number(r.problems), noShows: Number(r.no_shows),
      medianResponseSec: r.median_sec == null ? null : Math.round(Number(r.median_sec)), stars: r.stars == null ? null : Number(r.stars),
      leads, enquiries: Number(r.enquiries), activeListings: Number(r.active_listings), estimated,
    };
  });
}

const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

/** "Top X%" among verified members of the same role and category — only for groups of 5+, only the top half. */
async function topPercent(db: Tx, memberId: number): Promise<number | undefined> {
  const peers = (await db.query<{ id: number }>(
    `select p.id from members p join members m on m.id = $1 where p.status = 'verified' and p.role = m.role
       and p.category_id is not distinct from m.category_id`, [memberId])).rows.map((r) => Number(r.id));
  if (peers.length < TOP_MIN_PEERS) return undefined;
  const scores = await scoresFor(db, peers);
  const mine = scores.get(memberId)?.total;
  if (mine == null) return undefined;
  const better = [...scores.values()].filter((b) => b.total > mine).length;
  const pct = Math.max(1, Math.ceil(((better + 1) / peers.length) * 100));
  return pct <= 50 ? Math.ceil(pct / 5) * 5 : undefined;
}

/** The six one-line parts of the report (template parameters may not contain new lines). */
export async function reportLines(db: Tx, s: MonthStats, month: string, lang: Lang): Promise<string[]> {
  const L = (k: TextKey, v: Record<string, string | number> = {}) => t(lang, k, v);
  const top = await topPercent(db, s.memberId);
  const bd = (await scoresFor(db, [s.memberId])).get(s.memberId);
  const extra = [
    s.stars != null && bd && !bd.isNew ? L('mr_rating', { stars: s.stars.toFixed(1) }) : '',
    top ? L('mr_top', { pct: top, group: (lang === 'ta' ? s.categoryTa : s.category) ?? t(lang, `role_${s.role}` as TextKey), area: config.launchArea }) : '',
  ].filter(Boolean).join(' · ') || '—';
  const title = L('mr_title', { month: monthName(month, lang) });
  // "All of this was free" only when it was: otherwise say what they paid (wallet charges + payments).
  const { from, to } = monthRange(month);
  const paid = Number((await db.query<{ s: number }>(
    `select (select coalesce(sum(-amount), 0) from wallet_ledger w join members m on m.ref = w.member_ref where m.id = $1 and w.kind = 'charge' and w.created_at >= $2 and w.created_at < $3)
          + (select coalesce(sum(amount), 0) from payments p where p.member_id = $1 and p.status = 'paid' and p.purpose in ('membership', 'listing') and p.paid_at >= $2 and p.paid_at < $3) as s`,
    [s.memberId, from, to])).rows[0].s);
  const closing = paid > 0 ? L('mr_paid', { amount: rupees(paid) }) : L('mr_free');
  switch (s.role) {
    case 'worker': return [title, L('mr_alerts', { n: s.alerts }), L('mr_won', { n: s.won }), L('mr_earn', { amount: rupees(s.estimated) }), extra, closing];
    case 'shop': return [title, L('mr_shop_alerts', { n: s.alerts }), L('mr_shop_won', { n: s.won }), L('mr_shop_earn', { amount: rupees(s.estimated) }), extra, closing];
    case 'broker': return [title, L('mr_leads', { n: s.leads }), L('mr_enquiries', { n: s.enquiries }), L('mr_broker_earn', { amount: rupees(s.estimated) }), L('mr_listings', { n: s.activeListings }), closing];
    default: return [title, L('mr_enquiries', { n: s.enquiries }), L('mr_listings', { n: s.activeListings }), '—', '—', closing];
  }
}

const hasActivity = (s: MonthStats) => s.alerts + s.won + s.leads + s.enquiries > 0;

/** Sends the reports for one month. Each member's month is claimed once (safe to run twice). */
export async function sendMonthlyReports(month: string): Promise<{ sent: number; skipped: number; failed: number }> {
  const db = await getDb();
  const { to } = monthRange(month);
  const launch = config.launchDate ? monthOf(new Date(`${config.launchDate}T00:00:00+05:30`)) : undefined;
  const counts = { sent: 0, skipped: 0, failed: 0 };
  if (launch && month < launch) return counts; // before launch: nothing to report
  // Verified members (not paused: no praise to a paused member) who were verified before the month ended.
  const ids = (await db.query<{ id: number }>(
    "select id from members where status = 'verified' and verified_at < $1 order by id", [to])).rows.map((r) => Number(r.id));
  for (const s of await monthStats(db, ids, month)) {
    const claim = (await db.query<{ id: number }>(
      `insert into monthly_reports (member_id, month, data, created_at) values ($1, $2, $3, $4)
       on conflict (member_id, month) do nothing returning id`, [s.memberId, month, JSON.stringify(s), clock.now()])).rows[0];
    if (!claim) continue; // this month was already handled for this member
    if (!hasActivity(s)) {
      await db.query("update monthly_reports set delivery = 'skipped_no_activity' where id = $1", [claim.id]);
      counts.skipped++;
      continue;
    }
    const c = (await db.query<{ phone: string; lang: Lang }>('select m.phone, k.lang from members m join contacts k on k.phone = m.phone where m.id = $1', [s.memberId])).rows[0];
    if (!c) continue;
    const status = await send(c.phone, templateMessage('monthly_report', c.lang, await reportLines(db, s, month, c.lang)), { unasked: true });
    await db.query('update monthly_reports set delivery = $2 where id = $1', [claim.id, status]);
    if (status === 'sent') counts.sent++; else counts.failed++;
  }
  await audit({ actor: 'system', action: 'reports.monthly_sent', reason: month, data: counts });
  return counts;
}

/** Exactly one pending monthly run at any time (safe at every start-up). */
export async function ensureMonthlyScheduled(after = clock.now()): Promise<void> {
  const db = await getDb();
  if (!(await db.query("select 1 from jobs where key = $1 and status = 'pending'", [JOB])).rows.length) {
    await enqueue({ type: JOB, key: JOB, runAt: nextFirst(after) });
  }
}

registerJobHandler(JOB, async (_p, job) => {
  await ensureMonthlyScheduled(new Date(job.run_at)); // next month first, so a failure never ends the chain
  await sendMonthlyReports(prevMonth(monthOf(new Date(job.run_at))));
});

// ---------------------------------------------------------------- MY SCORE (PDF p3)
registerCommand((text) => ['my score', 'myscore', 'score', 'என் மதிப்பெண்'].includes(norm(text)), async (ctx) => {
  const db = await getDb();
  const ms = (await db.query<{ id: number; role: string; status: string }>(
    "select id, role, status from members where phone = $1 and status in ('verified', 'suspended') order by id", [ctx.phone])).rows;
  if (!ms.length) return ctx.reply(joinOrMenu(ctx.lang, ctx.t('ms_not_member')));
  const month = monthOf(clock.now());
  for (const m of ms) {
    const b = await breakdownOf(Number(m.id));
    const [s] = await monthStats(db, [Number(m.id)], month);
    const strikes = Number((await db.query<{ n: number }>(
      "select count(*)::int as n from strikes where member_id = $1 and status = 'active' and expires_at > $2", [m.id, clock.now()])).rows[0].n);
    const lines = [
      ctx.t('ms_title', { role: ctx.t(`role_${m.role}` as TextKey) }),
      b ? ctx.t(b.isNew ? 'ms_score_new' : 'ms_score', { total: Math.round(b.total), jobs: b.matchedJobs }) : '',
      b ? ctx.t('ms_parts', { r: b.parts.rating, rel: b.parts.reliability, rec: b.parts.recency, resp: b.parts.response, minus: b.minus }) : '',
      ctx.t('ms_month', { alerts: s.alerts + s.leads, won: s.won, amount: rupees(s.estimated) }),
      strikes ? ctx.t('ms_strikes', { n: strikes }) : '',
      m.status === 'suspended' ? ctx.t('ms_paused') : ctx.t('ms_tip'),
    ].filter(Boolean);
    await ctx.reply(lines.join('\n'));
  }
});
