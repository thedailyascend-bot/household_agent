// "Where is he?", "any update?": where their request or booking stands. With more than one booking the name or the
// trade in their words says which; if it does not, the chat asks. Asked again, it does not repeat itself: it says
// so and offers the next step.
import { getDb } from '../db/index.js';
import { t, type Lang, type TextKey } from '../i18n.js';
import { clock } from '../clock.js';
import { eveningGone } from '../services/when.js';
import { send } from '../messaging/outbox.js';
import { isStatusQuestion, lastRequest, offer, registerAction, requestById, reqVars, type LastRequest } from '../conversation/actions.js';
import { registerSureText, type Ctx } from '../conversation/router.js';
import { seenUpTo } from '../conversation/turn.js';
import { midSentence, openRequestOf } from '../services/engine.js';
import { reasonFrom } from './complain.js';
import { current, openMatches, pointsAt, whichMatch, whichOptions } from './matches.js';
import { ANOTHER } from './changePerson.js';
import { laterNeed } from '../flows/laterNeed.js';
import { needName } from '../flows/service.js';
import { openRequest } from '../conversation/actions.js';

const phoneText = (p: string) => '+' + p.replace(/^(\d{2})(\d{5})(\d+)$/, '$1 $2 $3');

registerAction({
  name: 'request_status',
  about: 'Where their request or booking stands, incl. "is he on the way", "how long", or changing the time AFTER a match.',
  rule: (t) => isStatusQuestion(t),
  plan: async (ctx, _value, picked) => {
    const last = await lastRequest(ctx.phone);
    if (!last) return null; // nothing asked yet: not theirs to check
    if (picked) return { arg: picked };
    const all = await openMatches(ctx.phone);
    const said = pointsAt(ctx.text, all);
    // still being looked for: that is the news, unless they name someone already booked
    if (['searching', 'offered'].includes(last.status) && said.length !== 1) return { arg: String(last.id) };
    const w = whichMatch(ctx.text, all);
    if (w.many && current(all).length > 1) return { arg: '', question: ctx.t('which_status'), which: whichOptions(ctx, w.many) };
    return { arg: String(w.one?.id ?? last.id) };
  },
  run: async (ctx, arg) => {
    const r = (arg && (await requestById(ctx.phone, Number(arg)))) || (await lastRequest(ctx.phone));
    if (!r) return ctx.reply(ctx.t('act_st_none'));
    await tellStatus(ctx, r);
  },
});

/** Asks the worker for a time, at most every 30 minutes. The answer goes to the customer (flows/workerSays.ts). */
async function askWorker(r: LastRequest): Promise<boolean> {
  const db = await getDb();
  const w = (await db.query<{ id: number; phone: string; lang: Lang; cat_en: string; cat_ta: string }>(
    `select a.id, m.phone, k.lang, c.name_en as cat_en, c.name_ta as cat_ta from requests q join alerts a on a.id = q.assigned_alert_id join members m on m.id = a.member_id
     join contacts k on k.phone = m.phone join categories c on c.id = q.category_id where q.id = $1`, [r.id])).rows[0];
  if (!w) return false;
  const lately = (await db.query("select 1 from messages where phone = $1 and direction = 'out' and body::text like $2 and body::text like $3 and created_at > $4 limit 1",
    [w.phone, `%eta:${w.id}:%`, `%${t(w.lang, 'eta_waiting').slice(0, 20)}%`, new Date(clock.now().getTime() - 30 * 60_000)])).rows.length;
  if (lately) return true;
  return (await send(w.phone, { kind: 'buttons', text: t(w.lang, 'eta_waiting', { category: w.lang === 'ta' ? w.cat_ta : w.cat_en, area: r.location_name ?? '' }),
    buttons: [['h1', 'eta_h1'], ['h2', 'eta_h2'], eveningGone() ? ['h3', 'eta_h3'] : ['eve', 'eta_eve']].map(([c, k]) => ({ id: `eta:${w.id}:${c}`, title: t(w.lang, k as TextKey) })) })) === 'sent';
}

// "vera aal venum" while nobody is chosen yet: we are still looking, and that is the answer
registerSureText(async (ctx) => {
  if (!ANOTHER.test(ctx.text) || (await openMatches(ctx.phone)).length || (await openRequest(ctx.phone))?.status !== 'searching') return false;
  return offer(ctx, 'request_status');
}, 16);

// "what are my requests?": everything they have with us, not only the latest one
const MINE = /\bmy (current |open |all )?(requests?|bookings?|orders?)\b|\b(requests?|bookings?) (do )?i (have|made)\b|என் (கோரிக்கை|பதிவு)/i;
const LIST = /\b(what|which|show|list|see|check|all|any)\b|^\W*my |[?？]|என்ன|காட்டு/i;
registerSureText(async (ctx) => {
  if (!MINE.test(ctx.text) || !LIST.test(ctx.text) || ctx.text.split(/\s+/).length > 9 || /\b(cancel|change|stop|delete)\b/i.test(ctx.text)) return false;
  const open = await openRequest(ctx.phone), later = await laterNeed(ctx.phone), have = current(await openMatches(ctx.phone));
  const lines = [...(open ? [ctx.t(open.status === 'offered' ? 'mr_offered' : 'mr_open', reqVars(ctx, open))] : []), ...(later ? [ctx.t('mr_later', { what: [await needName(ctx, later), ...(later.nextNeed ? [await needName(ctx, later.nextNeed)] : [])].join(', ') })] : []),
    ...have.slice(0, 5).map((m) => ctx.t('mr_booked', { ...reqVars(ctx, m), name: m.name }))];
  if (!lines.length) return false;
  await ctx.reply({ kind: 'text', text: [ctx.t('mr_head'), ...lines.map((x) => `• ${x}`)].join('\n') });
  return true;
}, 10);

async function tellStatus(ctx: Ctx, r: LastRequest): Promise<void> {
  const db = await getDb();
  // matched: who, and the number to call. The chat cannot see where they are, so it says so plainly.
  const who = r.status === 'assigned' && r.assigned_member_id ? (await db.query<{ name: string; phone: string; eta: string | null }>(
    `select coalesce(m.business_name, m.full_name) as name, m.phone, a.eta from requests q join members m on m.id = q.assigned_member_id
     left join alerts a on a.id = q.assigned_alert_id where q.id = $1`, [r.id])).rows[0] : undefined;
  // someone is free and nobody is chosen yet: said plainly, with the people to tap, not "see the message above"
  const free = r.status === 'offered' ? (await db.query<{ id: number; name: string }>(`select a.id, coalesce(m.business_name, m.full_name) as name from alerts a join members m on m.id = a.member_id
    where a.request_id = $1 and a.response = 'available' order by a.responded_at, a.id limit 3`, [r.id])).rows : [];
  if (free.length) return ctx.reply({ kind: 'buttons', text: ctx.t('act_st_pick', { ...reqVars(ctx, r), names: free.map((f) => f.name).join(', ') }),
    buttons: free.map((f) => ({ id: `job:pick:${f.id}`, title: [...f.name].slice(0, 20).join('') })) });
  if (!who) return ctx.reply(ctx.t(`act_st_${r.status}` as TextKey, reqVars(ctx, r)));
  const vars = { ...reqVars(ctx, r), name: who.name, phone: phoneText(who.phone) };
  const body = (await db.query<{ body: any }>("select body from messages where phone = $1 and direction = 'out' and kind <> 'audio' and id < $2 order by id desc limit 1", [ctx.phone, seenUpTo(ctx.phone)])).rows[0]?.body;
  const last = String((typeof body === 'string' ? JSON.parse(body) : body)?.text ?? '');
  const shop = r.module === 'shop';
  // [Find someone else]. They said nobody answers, or asked before: the tap (or a typed "yes") does it at once.
  const ways = (now: boolean) => [{ id: `act:yes:change_person${now ? '_go' : ''}:${r.id}`, title: ctx.t('chg_btn_other') }, { id: `rep:${r.id}:start`, title: ctx.t('btn_report') }];
  const why = WHY.test(ctx.text) && reasonFrom(ctx.text) === 'no_show' ? `${ctx.t('act_st_why')} ` : '';
  const noReply: TextKey = shop ? 'act_st_noreply_shop' : 'act_st_noreply';
  if (reasonFrom(ctx.text) === 'no_show' && !WHEN.test(ctx.text) && !last.includes(ctx.t(noReply, vars).slice(0, 25)))
    return ctx.reply({ kind: 'buttons', text: why + ctx.t(noReply, vars), buttons: ways(true) });
  // the same question again: they are still waiting, so the next step comes first, not the same lines
  const again = last.includes(vars.phone) && last.includes(who.name);
  // a third time: what was done, in new words; then the other person is one tap away
  const third = again && !shop && !who.eta && last.startsWith(ctx.t('act_st_again', vars).slice(0, 25));
  if (third && (await askWorker(r))) return ctx.reply({ kind: 'buttons', text: ctx.t('act_st_noanswer', vars), buttons: ways(true) });
  if (again && [shop ? 'act_st_again_shop' : 'act_st_again', 'act_st_noanswer'].some((k) => last.startsWith(ctx.t(k as TextKey, vars).slice(0, 25))) && (await offer(ctx, 'change_person', r.description ?? ''))) return;
  const asked = again && !shop && !who.eta && (await askWorker(r));
  const text = again ? why + ctx.t(shop ? 'act_st_again_shop' : 'act_st_again', vars) + (asked ? `\n\n${ctx.t('act_st_asked', vars)}` : '')
    : ctx.t(shop ? 'act_st_with_shop' : 'act_st_with', { ...vars, category: midSentence(vars.category) }) + (who.eta && !shop ? `\n\n${ctx.t('act_st_eta', { name: who.name, eta: who.eta })}` : '');
  await ctx.reply({ kind: 'buttons', text, buttons: ways(again) });
}

/** "No one responding?", "why did he not come?" are questions: answered, with someone else one word away. They are not
 *  taken as a complaint to record ("he did not come", said plainly, still is). */
const WHY = /\b(why|yen|yaen)\b|ஏன்/i;
registerSureText(async (ctx) => {
  if (!(WHY.test(ctx.text) || /[?？]\s*$/.test(ctx.text)) || reasonFrom(ctx.text) !== 'no_show' || (await openRequestOf(ctx.phone))) return false;
  return (await openMatches(ctx.phone)).length > 0 && offer(ctx, 'request_status');
}, 44);

// "He has not come yet, when exactly will he reach?": they ask for a time, so that is answered (and the worker is
// asked), not "shall I record that he did not come?".
const WHEN = /\bwhen (exactly |only )?(will|can|is) (\w+ ){1,3}(reach|come|coming|arriv\w*|be here)\b|\bwhat time (will|can|is) (\w+ ){1,3}(reach|come|coming|arriv\w*)\b|\b(eppo|eppa|epo) (varuvar|varuvaar|varuvanga)\b|எப்போ(து)? வருவ/i;
/** "Can you confirm Karthik is coming today?": about the booking they have, never a second booking. */
const COMING = /\b(confirm|is|are|will) (?:if |that )?(\w+ ){1,3}(is |are |will be |be |definitely |really |still )*(coming|come)\b/i;
const INSTEAD = /\b(another|someone else|somebody else|other (person|plumber|electrician|carpenter|painter|mechanic)|cancel|vera)\b|வேற/i;
registerSureText(async (ctx) => {
  if (!(WHEN.test(ctx.text) || COMING.test(ctx.text)) || INSTEAD.test(ctx.text)) return false;
  const all = await openMatches(ctx.phone);
  if (!WHEN.test(ctx.text) && !pointsAt(ctx.text, all).length && !/\b(he|she|they)\b/i.test(ctx.text)) return false;
  // another search may be open: then only when they name the one they booked
  return all.length > 0 && (pointsAt(ctx.text, all).length === 1 || !(await openRequestOf(ctx.phone))) && offer(ctx, 'request_status');
}, 45);
