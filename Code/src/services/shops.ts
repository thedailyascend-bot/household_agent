// Shop referrals (Phase 4): the 24-hour follow-up asks the customer whether the shop had the item.
// "No" = a false "Available": a small point loss — only from the matched customer, once per request,
// capped per 30 days, reversible from the dashboard. Strikes and the full score are Phase 6.
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { registerChoice } from '../conversation/router.js';
import { askInText, registerAction, requestById, requestLike } from '../conversation/actions.js';
import { openRequestOf } from './engine.js';
import { praise } from '../members/praise.js';
import { getDb } from '../db/index.js';
import type { Lang } from '../i18n.js';
import { send } from '../messaging/outbox.js';
import { templateMessage } from '../messaging/templates.js';
import { PENALTY_CAP_30_DAYS, PENALTY_FALSE_AVAILABLE } from '../privacy/policy.js';
import { registerFollowup } from './engine.js';
import { signal } from '../safety/reports.js';
import { RULES } from '../safety/rules.js';

registerFollowup('shop', async (r) => {
  const db = await getDb();
  const x = (await db.query<{ shop: string; lang: Lang }>(
    `select coalesce(m.business_name, m.full_name) as shop, k.lang from members m, contacts k where m.id = $1 and k.phone = $2`,
    [r.assigned_member_id, r.seeker_phone])).rows[0];
  if (!x) return;
  return send(r.seeker_phone, templateMessage('shop_followup', x.lang, [x.shop, r.description || '-'],
    [`fb:stock:yes:${r.id}`, `fb:stock:no:${r.id}`, `fb:stock:skip:${r.id}`]), { unasked: true });
});

const OUTCOME = { had_it: 'completed', partial: 'completed', not_in_stock: 'problem', did_not_go: null } as const;
type Feedback = keyof typeof OUTCOME;

const ANSWER = { yes: 'had_it', no: 'not_in_stock', skip: 'did_not_go' } as const;

/** Records what the matched customer says the shop had (once per request). A false "Available" costs a few points. */
async function recordStock(phone: string, requestId: number, feedback: Feedback) {
  const db = await getDb();
  const now = clock.now();
  const out = await db.transaction(async (tx) => {
    // Only the matched customer, only once.
    const r = (await tx.query<any>(
      `update requests set stock_feedback = $3, outcome = coalesce(outcome, $4), outcome_at = case when $4::text is null then outcome_at else coalesce(outcome_at, $5) end
       where id = $1 and seeker_phone = $2 and module = 'shop' and status = 'assigned' and stock_feedback is null and assigned_at > $6
       returning id, ref, description, assigned_member_id`,
      [requestId, phone, feedback, OUTCOME[feedback], now, new Date(now.getTime() - RULES.answerDays * 86400_000)])).rows[0];
    if (!r) return null;
    await audit({ actor: 'seeker', action: 'shop.stock_feedback', subjectRef: r.ref, reason: feedback }, tx);
    if (feedback !== 'not_in_stock' || !r.assigned_member_id) return { r, points: 0 };
    await signal('false_available', Number(r.assigned_member_id), {}, Number(r.id), tx);
    const used = Number((await tx.query<{ n: number }>(
      `select coalesce(sum(points), 0)::int as n from member_penalties where member_id = $1 and status = 'active' and created_at >= $2`,
      [r.assigned_member_id, new Date(now.getTime() - 30 * 86400_000)])).rows[0].n);
    const points = Math.max(0, Math.min(PENALTY_FALSE_AVAILABLE, PENALTY_CAP_30_DAYS - used));
    await tx.query(
      `insert into member_penalties (member_id, request_id, kind, points, created_at) values ($1, $2, 'false_available', $3, $4)
       on conflict (request_id, kind) do nothing`, [r.assigned_member_id, r.id, points, now]);
    const m = (await tx.query<any>('select m.ref, m.phone, k.lang from members m join contacts k on k.phone = m.phone where m.id = $1', [r.assigned_member_id])).rows[0];
    await audit({ actor: 'system', action: 'member.penalty', subjectRef: m?.ref, reason: 'false_available', data: { request: r.ref, points } }, tx);
    return { r, points, shop: m };
  });
  if (out && feedback === 'had_it') await praise(Number(out.r.id), 'confirmed'); // the shop did well: tell them
  // At the 30-day cap the report is recorded with 0 points; the shop is not sent a "-0" notice.
  if (out?.shop && out.points > 0 && feedback === 'not_in_stock') {
    const lang: Lang = out.shop.lang;
    await send(out.shop.phone, templateMessage('stock_penalty', lang, [out.r.description || '-', String(out.points)]));
  }
  return out;
}

registerChoice('fb:stock:', async (ctx, id) => {
  const [, , ans, raw] = id.split(':');
  const feedback = ANSWER[ans as keyof typeof ANSWER];
  const requestId = Number(raw);
  if (!feedback || !Number.isInteger(requestId)) return;
  const out = await recordStock(ctx.phone, requestId, feedback);
  if (!out) return; // not the matched customer, or already answered: nothing to say
  if (feedback === 'had_it') {
    // The shop had it: ask for stars, like any finished job.
    await ctx.reply({ kind: 'list', text: ctx.t('fu_ask_stars_shop'), buttonLabel: ctx.t('menu_button'), sections: [{
      rows: [5, 4, 3, 2, 1].map((n) => ({ id: `fu:rate:${out.r.id}:${n}`, title: `${'★'.repeat(n)}${'☆'.repeat(5 - n)}` })),
    }] });
    return;
  }
  await ctx.reply(ctx.t('fb_thanks'));
});

// ---- "got the 1.5 inch pipe only, no other items", "they didn't have it": what the matched shop had, in their
// words. Picked by the AI (no word rules); then "Shall I ask other shops nearby for the rest?".
async function latestShopMatch(phone: string): Promise<{ id: number } | undefined> {
  const db = await getDb();
  return (await db.query<{ id: number }>(
    `select id from requests where seeker_phone = $1 and module = 'shop' and status = 'assigned' and stock_feedback is null and assigned_at > $2
     order by assigned_at desc limit 1`, [phone, new Date(clock.now().getTime() - RULES.answerDays * 86400_000)])).rows[0];
}
registerAction({
  name: 'shop_stock',
  about: 'The shop they were matched with had only SOME of the items, or NONE. Value: "some" or "none".',
  needs: 'text',
  order: 14,
  plan: async (ctx) => {
    const r = await latestShopMatch(ctx.phone);
    return r ? { arg: String(r.id) } : null; // done at once: it is their own news
  },
  run: async (ctx, arg, value) => {
    const none = /^\s*none\b/i.test(value);
    const out = await recordStock(ctx.phone, Number(arg), none ? 'not_in_stock' : 'partial');
    if (!out) return;
    await askInText(ctx, 'more_shops', arg, '', ctx.t(none ? 'stock_none_sorry' : 'stock_some_sorry'));
  },
});
// "Yes" to "Shall I ask other shops nearby?": the same item and place, never the shop that did not have it.
registerAction({
  name: 'more_shops',
  about: 'After a shop had only some or none of the items: ask other shops nearby for the same items and place.',
  plan: async (ctx) => {
    if (await openRequestOf(ctx.phone)) return null;
    const db = await getDb();
    const r = (await db.query<{ id: number }>(
      `select id from requests where seeker_phone = $1 and module = 'shop' and stock_feedback in ('partial', 'not_in_stock') and assigned_at > $2
       order by assigned_at desc limit 1`, [ctx.phone, new Date(clock.now().getTime() - RULES.answerDays * 86400_000)])).rows[0];
    return r ? { arg: String(r.id) } : null;
  },
  run: async (ctx, arg) => {
    const r = await requestById(ctx.phone, Number(arg));
    if (r) await requestLike(ctx, r);
  },
});

/** Dashboard: undo a point loss (e.g. the customer was wrong). */
export async function reversePenalty(id: number, admin: string): Promise<boolean> {
  const db = await getDb();
  const r = (await db.query<any>(
    `update member_penalties p set status = 'reversed', reversed_at = $2, reversed_by = $3 from members m
     where p.id = $1 and p.status = 'active' and m.id = p.member_id returning m.ref, p.points`, [id, clock.now(), admin])).rows[0];
  if (!r) return false;
  await audit({ actor: admin, action: 'member.penalty_reversed', subjectRef: r.ref, data: { penaltyId: id, points: r.points } });
  return true;
}
