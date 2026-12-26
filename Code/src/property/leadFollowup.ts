// Broker leads get the same 24-hour check-in as services (PDF p4, gate 2): the customer who asked
// verified brokers to contact them is asked how it went. "Found a place" (and which broker helped),
// "Still looking" (search again, or say nobody called), or "Had a problem" (report one broker).
// Only that customer can answer; the first answer counts, within the time limits in safety/rules.ts.
import { clock } from '../clock.js';
import { registerChoice, type Ctx } from '../conversation/router.js';
import { getDb } from '../db/index.js';
import type { Lang, TextKey } from '../i18n.js';
import { enqueue, registerJobHandler } from '../jobs/queue.js';
import { send } from '../messaging/outbox.js';
import { templateMessage } from '../messaging/templates.js';
import { fileReport } from '../safety/reports.js';
import { BROKER_REASON_ORDER, RULES } from '../safety/rules.js';
import { LEAD_FOLLOWUP_MS, leadWhat } from './listings.js';

const DAY = 86400_000;

/** The brokers who actually got this lead, nearest first (as they were chosen). */
export async function leadBrokers(leadId: number): Promise<Array<{ id: number; name: string; title: string }>> {
  const db = await getDb();
  const rows = (await db.query<any>(
    `select m.id, m.phone, coalesce(m.business_name, m.full_name) as name from lead_recipients x join members m on m.id = x.member_id
     where x.lead_id = $1 and x.delivery = 'sent' order by m.id`, [leadId])).rows;
  // List rows need different titles: two brokers with the same name get the end of their number.
  const same = (n: string) => rows.filter((r) => (r.name ?? '') === n).length > 1;
  return rows.map((r) => ({ id: Number(r.id), name: r.name ?? '',
    title: same(r.name ?? '') ? `${[...(r.name ?? '')].slice(0, 17).join('')} …${String(r.phone).slice(-4)}` : [...(r.name ?? '')].slice(0, 24).join('') }));
}

registerJobHandler('lead.followup', async (p) => {
  const db = await getDb();
  // Claim it once: a retried job must not ask twice.
  const l = (await db.query<any>(
    `update leads set followup_sent_at = $2 where id = $1 and followup_sent_at is null and outcome is null and seeker_phone is not null
       and exists (select 1 from lead_recipients x where x.lead_id = leads.id and x.delivery = 'sent')
       and not exists (select 1 from reports r where r.lead_id = leads.id) returning *`, [p.leadId, clock.now()])).rows[0];
  if (!l) return; // the customer deleted their data, the brokers are gone, already asked, or already answered/reported
  const lang: Lang = (await db.query<any>('select lang from contacts where phone = $1', [l.seeker_phone])).rows[0]?.lang ?? 'en';
  const status = await send(l.seeker_phone, templateMessage('lead_followup', lang, [leadWhat(l, lang), l.area || '-'],
    [`lf:found:${l.id}`, `lf:look:${l.id}`, `lf:prob:${l.id}`]), { unasked: true });
  if (status !== 'sent' && status !== 'quiet') {
    // Not delivered (e.g. a real phone without an approved template): release the claim, try once more tomorrow.
    await db.query('update leads set followup_sent_at = null where id = $1', [l.id]);
    if (!p.retry) await enqueue({ type: 'lead.followup', key: `lead:${l.ref}:followup`, delayMs: LEAD_FOLLOWUP_MS, payload: { leadId: l.id, retry: true } });
  }
});

/** This customer's own lead, still open for an answer. */
async function openLead(leadId: number, phone: string): Promise<boolean> {
  const db = await getDb();
  return (await db.query('select 1 from leads where id = $1 and seeker_phone = $2 and outcome is null and created_at > $3',
    [leadId, phone, new Date(clock.now().getTime() - RULES.answerDays * DAY)])).rows.length === 1;
}

/** Records the answer for the customer, first answer only, within the answer window. */
async function claim(leadId: number, phone: string, outcome: 'found' | 'looking' | 'problem'): Promise<boolean> {
  const db = await getDb();
  return (await db.query(
    `update leads set outcome = $3, outcome_at = $4 where id = $1 and seeker_phone = $2 and outcome is null and created_at > $5 returning id`,
    [leadId, phone, outcome, clock.now(), new Date(clock.now().getTime() - RULES.answerDays * DAY)])).rows.length === 1;
}

async function askReason(ctx: Ctx, leadId: number, memberId: number): Promise<void> {
  const name = (await leadBrokers(leadId)).find((b) => b.id === memberId)?.name ?? '';
  await ctx.reply({ kind: 'list', text: ctx.t('lf_what_wrong', { name }), buttonLabel: ctx.t('menu_button'), sections: [{
    rows: [{ id: `lr:${leadId}:${memberId}:nocall`, title: ctx.t('lf_nocall_row') },
      ...BROKER_REASON_ORDER.map((code) => ({ id: `lr:${leadId}:${memberId}:${code}`, title: ctx.t(`rep_${code}` as TextKey) }))],
  }] });
}

registerChoice('lf:', async (ctx, id) => {
  const [, action, raw, value] = id.split(':');
  const leadId = Number(raw);
  if (!Number.isInteger(leadId)) return;
  const db = await getDb();
  const brokers = await leadBrokers(leadId);

  if (action === 'found') {
    if (!(await claim(leadId, ctx.phone, 'found'))) return ctx.reply(ctx.t('fu_closed'));
    if (!brokers.length) return ctx.reply(ctx.t('lf_thanks_found'));
    return ctx.reply({ kind: 'list', text: ctx.t('lf_which_helped'), buttonLabel: ctx.t('menu_button'), sections: [{
      rows: [...brokers.map((b) => ({ id: `lf:helped:${leadId}:${b.id}`, title: b.title || ctx.t('role_broker') })),
        { id: `lf:helped:${leadId}:0`, title: ctx.t('lf_myself') }],
    }] });
  }
  if (action === 'helped') {
    const memberId = Number(value);
    if (memberId && !brokers.some((b) => b.id === memberId)) return;
    // Only after "Found a place", only once, only this customer.
    const ok = (await db.query(
      `update leads set helped_member_id = $3 where id = $1 and seeker_phone = $2 and outcome = 'found' and helped_member_id is null returning id`,
      [leadId, ctx.phone, memberId || null])).rows.length;
    if (!ok) return ctx.reply(ctx.t('fu_closed'));
    if (!memberId) return ctx.reply(ctx.t('lf_thanks_found'));
    // Stars for the broker who helped: they count in the broker's score.
    const name = brokers.find((b) => b.id === memberId)?.name ?? '';
    return ctx.reply({ kind: 'list', text: ctx.t('lf_ask_stars', { name }), buttonLabel: ctx.t('menu_button'), sections: [{
      rows: [5, 4, 3, 2, 1].map((n) => ({ id: `lf:rate:${leadId}:${n}`, title: `${'★'.repeat(n)}${'☆'.repeat(5 - n)}` })),
    }] });
  }
  if (action === 'rate') {
    const stars = Number(value);
    if (!(stars >= 1 && stars <= 5)) return;
    // Only the broker this customer said helped, only once.
    const ok = (await db.query(
      `update lead_recipients x set rating = $3, rated_at = $4 from leads l
       where l.id = x.lead_id and l.id = $1 and l.seeker_phone = $2 and l.outcome = 'found' and x.member_id = l.helped_member_id and x.rating is null returning x.member_id`,
      [leadId, ctx.phone, stars, clock.now()])).rows.length;
    return ctx.reply(ctx.t(ok ? 'lf_thanks_found' : 'fu_closed'));
  }
  if (action === 'look') {
    if (!(await claim(leadId, ctx.phone, 'looking'))) return ctx.reply(ctx.t('fu_closed'));
    return ctx.reply({ kind: 'buttons', text: ctx.t('lf_looking'), buttons: [
      { id: 'menu:property', title: ctx.t('btn_search_again') }, { id: `lf:nocall:${leadId}`, title: ctx.t('btn_nocall') },
    ] });
  }
  if (action === 'nocall') {
    // "Nobody called me": noted against every broker who got the lead (no report, no points).
    const n = (await db.query(
      `update lead_recipients x set no_contact_at = $3 from leads l
       where l.id = x.lead_id and l.id = $1 and l.seeker_phone = $2 and x.delivery = 'sent' and x.no_contact_at is null returning x.member_id`,
      [leadId, ctx.phone, clock.now()])).rows.length;
    return ctx.reply(ctx.t(n ? 'lf_nocall_thanks' : 'fu_closed'));
  }
  if (action === 'prob') {
    // The answer is recorded when they say what went wrong.
    if (!(await openLead(leadId, ctx.phone)) || !brokers.length) return ctx.reply(ctx.t('fu_closed'));
    if (brokers.length === 1) return askReason(ctx, leadId, brokers[0].id);
    return ctx.reply({ kind: 'list', text: ctx.t('lf_which_broker'), buttonLabel: ctx.t('menu_button'), sections: [{
      rows: brokers.map((b) => ({ id: `lr:${leadId}:${b.id}:start`, title: b.title || ctx.t('role_broker') })),
    }] });
  }
});

// What went wrong with one broker (after "Had a problem", or from the REPORT command).
registerChoice('lr:', async (ctx, id) => {
  const [, rawLead, rawMember, code] = id.split(':');
  const leadId = Number(rawLead), memberId = Number(rawMember);
  if (!Number.isInteger(leadId) || !Number.isInteger(memberId)) return;
  const db = await getDb();
  const mine = (await db.query<{ created_at: Date }>(
    `select l.created_at from leads l join lead_recipients x on x.lead_id = l.id
     where l.id = $1 and l.seeker_phone = $2 and x.member_id = $3 and x.delivery = 'sent'`, [leadId, ctx.phone, memberId])).rows[0];
  if (!mine) return ctx.reply(ctx.t('fu_closed'));
  if (code === 'start') return askReason(ctx, leadId, memberId);
  const settle = () => db.query("update leads set outcome = coalesce(outcome, 'problem'), outcome_at = coalesce(outcome_at, $2) where id = $1", [leadId, clock.now()]);
  if (code === 'nocall') {
    if (clock.now().getTime() - new Date(mine.created_at).getTime() > RULES.reportDays * DAY) return ctx.reply(ctx.t('rep_too_late'));
    await db.query('update lead_recipients set no_contact_at = coalesce(no_contact_at, $3) where lead_id = $1 and member_id = $2', [leadId, memberId, clock.now()]);
    await settle();
    return ctx.reply(ctx.t('lf_nocall_thanks'));
  }
  if (!(BROKER_REASON_ORDER as readonly string[]).includes(code)) return;
  const r = await fileReport({ leadId, memberId }, ctx.phone, code, 'followup');
  if (r.kind === 'duplicate') return ctx.reply(ctx.t('rep_duplicate'));
  if (r.kind === 'too_late') return ctx.reply(ctx.t('rep_too_late'));
  if (r.kind !== 'ok') return ctx.reply(ctx.t('fu_closed'));
  await settle();
  const key: TextKey = r.level === 'critical' ? 'rep_thanks_critical' : r.status === 'open' ? 'rep_thanks_review' : 'rep_thanks';
  return ctx.reply(ctx.t(key));
});
