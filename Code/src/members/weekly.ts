// Weekly summary for workers and shops, Monday 9 am India time: last week's alerts, how many they answered,
// jobs won, and one tip (add a PHOTO, go OFF when busy instead of missing alerts, answer sooner). Members
// who had no alerts that week get nothing (like the monthly report). MY WEEK shows it at any time. Plain counts, no AI.
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { t, type Lang, type TextKey } from '../i18n.js';
import { enqueue, registerJobHandler } from '../jobs/queue.js';
import { send } from '../messaging/outbox.js';
import { templateMessage } from '../messaging/templates.js';
import { norm, registerCommand, type Ctx } from '../conversation/router.js';
import { commandAction, registerAction } from '../conversation/actions.js';

const IST = 5.5 * 3600_000;
const JOB = 'members.weekly';

export interface Week { memberId: number; phone: string; lang: Lang; name: string; alerts: number; answered: number; missed: number; won: number; medianSec: number | null; hasPhoto: boolean; hasExperience?: boolean }

/** India-time week label of the Monday that starts the week containing t, e.g. '2026-12-07'. */
export function weekOf(t: Date): string {
  const l = new Date(t.getTime() + IST);
  const back = (l.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate() - back)).toISOString().slice(0, 10);
}

export async function weekStats(memberIds: number[] | 'all', now = clock.now()): Promise<Week[]> {
  const db = await getDb();
  const to = new Date(Date.parse(`${weekOf(now)}T00:00:00Z`) - IST); // this Monday 00:00 IST
  const from = new Date(to.getTime() - 7 * 86400_000);
  const rows = (await db.query<any>(
    `select m.id, m.phone, k.lang, split_part(coalesce(m.business_name, m.full_name), ' ', 1) as name, m.profile_photo, m.experience_years,
       count(a.id) filter (where a.delivery = 'sent')::int as alerts,
       count(a.id) filter (where a.delivery = 'sent' and a.response is not null)::int as answered,
       count(a.id) filter (where a.delivery = 'sent' and a.response is null)::int as missed,
       (select count(*)::int from requests q where q.assigned_member_id = m.id and q.assigned_at >= $1 and q.assigned_at < $2) as won,
       percentile_cont(0.5) within group (order by extract(epoch from a.responded_at - a.sent_at)) filter (where a.response = 'available') as median_sec
     from members m join contacts k on k.phone = m.phone
     left join alerts a on a.member_id = m.id and a.sent_at >= $1 and a.sent_at < $2
     where m.status = 'verified' and m.role in ('worker', 'shop') and ($3::bigint[] is null or m.id = any($3))
     group by m.id, k.lang order by m.id`,
    [from, to, memberIds === 'all' ? null : memberIds])).rows;
  return rows.map((r) => ({ memberId: Number(r.id), phone: r.phone, lang: (r.lang ?? 'en') as Lang, name: r.name, alerts: r.alerts, answered: r.answered,
    missed: r.missed, won: r.won, medianSec: r.median_sec == null ? null : Math.round(Number(r.median_sec)), hasPhoto: !!r.profile_photo, hasExperience: r.experience_years != null }));
}

/** The one most useful tip, or undefined. */
export function tipOf(w: Week): TextKey | undefined {
  if (!w.hasPhoto) return 'wk_tip_photo';
  if (w.missed >= 3) return 'wk_tip_off';
  if (w.hasExperience === false) return 'wk_tip_profile';
  if (w.medianSec != null && w.medianSec > 120) return 'wk_tip_fast';
  return undefined;
}

function lines(w: Week): [string, string, string, string] {
  const tip = tipOf(w);
  return [
    t(w.lang, 'wk_head', { name: w.name }),
    t(w.lang, 'wk_alerts', { alerts: w.alerts, answered: w.answered, missed: w.missed }),
    t(w.lang, 'wk_jobs', { won: w.won, speed: w.medianSec == null ? '-' : w.medianSec < 60 ? `${w.medianSec} s` : `${Math.round(w.medianSec / 60)} min` }),
    tip ? t(w.lang, tip) : t(w.lang, 'wk_tip_none'),
  ];
}

async function showWeek(ctx: Ctx): Promise<void> {
  const db = await getDb();
  const ids = (await db.query<{ id: number }>("select id from members where phone = $1 and status = 'verified' and role in ('worker', 'shop')", [ctx.phone])).rows.map((r) => Number(r.id));
  if (!ids.length) return void (await ctx.reply(ctx.t('duty_not_member')));
  for (const w of await weekStats(ids)) await ctx.reply(lines(w).join('\n'));
}
registerCommand((x) => ['my week', 'week', 'weekly', 'this week', 'என் வாரம்'].includes(norm(x)), showWeek);
registerAction(commandAction('my_week', 'my week', 'Show last week\'s summary (alerts, answered, jobs won) and a tip.', async (ctx) =>
  (await (await getDb()).query("select 1 from members where phone = $1 and status = 'verified' and role in ('worker', 'shop')", [ctx.phone])).rows.length > 0));

/** Sends last week's summaries (each member at most once a week). Returns how many were sent. */
export async function sendWeekly(now = clock.now()): Promise<number> {
  const db = await getDb();
  const week = weekOf(new Date(now.getTime() - 7 * 86400_000));
  let sent = 0;
  for (const w of await weekStats('all', now)) {
    if (!w.alerts) continue;
    const claimed = (await db.query('insert into weekly_summaries (member_id, week, created_at) values ($1, $2, $3) on conflict do nothing returning 1', [w.memberId, week, now])).rows.length;
    if (!claimed) continue;
    const status = await send(w.phone, templateMessage('weekly_summary', w.lang, lines(w)), { unasked: true });
    await db.query('update weekly_summaries set delivery = $3 where member_id = $1 and week = $2', [w.memberId, week, status]);
    if (status === 'sent') sent++;
  }
  await audit({ actor: 'system', action: 'members.weekly_sent', data: { week, sent } });
  return sent;
}

/** Next Monday 09:00 India time, strictly after t. */
function nextMonday9(t: Date): Date {
  const l = new Date(t.getTime() + IST);
  const ahead = (8 - l.getUTCDay()) % 7;
  let run = Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate() + ahead, 9) - IST;
  if (run <= t.getTime()) run += 7 * 86400_000;
  return new Date(run);
}

export async function ensureWeeklyScheduled(after = clock.now()): Promise<void> {
  const db = await getDb();
  if (!(await db.query("select 1 from jobs where key = $1 and status = 'pending'", [JOB])).rows.length) {
    await enqueue({ type: JOB, key: JOB, runAt: nextMonday9(after) });
  }
}

registerJobHandler(JOB, async (_p, job) => {
  await ensureWeeklyScheduled(new Date(job.run_at));
  await sendWeekly();
});
