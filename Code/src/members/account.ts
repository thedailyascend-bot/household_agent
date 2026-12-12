// "Can I get my status and report?" from a member (worker, shop, broker, house owner): their own account, from
// the records: active or paused, strikes, reports against them and what happened to each, any appeal.
// The command words STATUS / MY ACCOUNT, and the action the AI picks for a member's own wording.
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import type { TextKey } from '../i18n.js';
import { joinOrMenu, norm, registerCommand, type Ctx } from '../conversation/router.js';
import { registerAction } from '../conversation/actions.js';
import { RULES } from '../safety/rules.js';

const DAY = 86400_000;
const day = (d: Date | string, lang: 'en' | 'ta') => new Date(d).toLocaleDateString(lang === 'ta' ? 'ta-IN' : 'en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });

async function memberships(phone: string) {
  const db = await getDb();
  return (await db.query<any>(
    `select m.id, m.role, m.status, m.suspension_reason, m.suspended_until, c.name_en, c.name_ta from members m
     left join categories c on c.id = m.category_id where m.phone = $1 and m.status in ('pending_review', 'verified', 'rejected', 'suspended') order by m.id`, [phone])).rows;
}

export async function showAccount(ctx: Ctx): Promise<void> {
  const ms = await memberships(ctx.phone);
  if (!ms.length) return ctx.reply(joinOrMenu(ctx.lang, ctx.t('acc_not_member')));
  const db = await getDb();
  const now = clock.now();
  for (const m of ms) {
    const what = `${ctx.t(`role_${m.role}` as TextKey)}${m.name_en ? ` (${ctx.lang === 'ta' ? m.name_ta : m.name_en})` : ''}`;
    const status = m.status === 'verified' ? ctx.t('acc_active')
      : m.status === 'suspended' ? (m.suspended_until ? ctx.t('acc_paused_until', { date: day(m.suspended_until, ctx.lang) }) : ctx.t('acc_paused'))
      : m.status === 'rejected' ? ctx.t('acc_rejected') : ctx.t('acc_review');
    const strikes = Number((await db.query<{ n: number }>(
      "select count(*)::int as n from strikes where member_id = $1 and status = 'active' and expires_at > $2", [m.id, now])).rows[0].n);
    const reports = (await db.query<any>(
      `select x.reason, x.status, x.created_at, exists (select 1 from appeals a where a.report_id = x.id and a.status = 'granted') as appealed
       from reports x where x.member_id = $1 and x.created_at > $2 order by x.created_at desc limit 5`, [m.id, new Date(now.getTime() - RULES.strikeDays * DAY)])).rows;
    const appeal = (await db.query<any>("select 1 from appeals where member_id = $1 and status = 'open' limit 1", [m.id])).rows[0];
    const lines = [ctx.t('acc_title', { what }), status, ctx.t('acc_strikes', { n: strikes, max: RULES.strikesToSuspend, days: RULES.strikeDays })];
    lines.push(reports.length ? ctx.t('acc_reports', { n: reports.length, days: RULES.strikeDays }) : ctx.t('acc_no_reports', { days: RULES.strikeDays }));
    for (const r of reports) {
      const state = r.status === 'dismissed' ? ctx.t(r.appealed ? 'acc_rep_removed_appeal' : 'acc_rep_removed') : r.status === 'open' ? ctx.t('acc_rep_review') : ctx.t('acc_rep_counted');
      lines.push(`• ${day(r.created_at, ctx.lang)}: ${String(r.reason).replace(/_/g, ' ')} (${state})`);
    }
    if (appeal) lines.push(ctx.t('acc_appeal_open'));
    lines.push(ctx.t('acc_more'));
    await ctx.reply(lines.join('\n'));
  }
}

registerCommand((x) => ['status', 'my status', 'account', 'my account', 'my reports', 'account status', 'நிலை', 'என் கணக்கு'].includes(norm(x)), showAccount);
registerAction({
  name: 'my_account',
  about: 'Their own member account: active or paused, strikes, reports against them and what happened to each, appeals.',
  order: 80,
  plan: async (ctx) => ((await memberships(ctx.phone)).length ? { arg: '' } : null),
  run: (ctx) => showAccount(ctx),
});
