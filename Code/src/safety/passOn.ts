// After a booking, what the customer wants the person to know reaches them: "tell him to call me", "can he come one
// hour late", "door no 12 Gandhi street". Also the plain things they ask for then: the number again, the other one
// who was free ("actually I want the first one"), what the shop charges or when it closes.
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { t, type Lang } from '../i18n.js';
import { openRequest, overRequestLimit, PROBE, registerAction, requestById, requestLike, reqVars } from '../conversation/actions.js';
import { registerSureText, type Ctx } from '../conversation/router.js';
import { choice } from '../flows/pickWorker.js';
import { send } from '../messaging/outbox.js';
import { templateMessage } from '../messaging/templates.js';
import { cleanJob } from '../services/cleanJob.js';
import { dropForAnother } from '../services/engine.js';
import { keywordUnderstander, oneLine } from '../services/understand.js';
import { offer } from '../conversation/actions.js';
import { current, openMatches, pointsAt, whichMatch, whichOptions, type Match } from './matches.js';

const phoneText = (p: string) => '+' + p.replace(/^(\d{2})(\d{5})(\d+)$/, '$1 $2 $3');
const phoneOf = async (m: Match) => phoneText((await (await getDb()).query<{ phone: string }>('select phone from members where id = $1', [m.assigned_member_id])).rows[0]?.phone ?? '');

/** Their bookings, unless a search is open now and the words do not name someone already booked. */
async function booked(ctx: Ctx, module?: 'service' | 'shop'): Promise<Match[]> {
  const all = current(await openMatches(ctx.phone)).filter((m) => !module || m.module === module);
  if (!all.length || !(await openRequest(ctx.phone))) return all;
  const said = pointsAt(ctx.text, all);
  return said.length === 1 ? said : [];
}

// ---------------------------------------------------------------- "send me his number again"
const NUMBER = /\b(number|num|phone|mobile|contact)\b|எண்|நம்பர்/i;
const GIVE = /\b(send|give|share|need|want|what|what'?s|again|lost|missing|kud\w*|kuduth\w*|sollu\w*|anupp\w*|venum|please|pls)\b|அனுப்பு|கொடு|வேண்டும்|சொல்லு/i;
const OTHER_NUMBER = /\b(my|your|office|team|support|wrong|change|not working|switched off|all|why|how|customer)\b|\d{6,}/i;
registerSureText(async (ctx) => {
  if (!NUMBER.test(ctx.text) || !GIVE.test(ctx.text) || OTHER_NUMBER.test(ctx.text) || ctx.text.split(/\s+/).length > 12) return false;
  const all = await booked(ctx), named = pointsAt(ctx.text, all), list = named.length ? named : all;
  if (!list.length) return false;
  await ctx.reply((await Promise.all(list.slice(0, 4).map(async (m) => `${m.name}: ${await phoneOf(m)}`))).join('\n') + `\n\n${ctx.t('num_foot')}`);
  return true;
}, 12);

// ---------------------------------------------------------------- "tell him to call me"
const TELL = /\b(tell|ask|inform|remind|let)\b\s+(him|her|them|(the |my )?(plumber|electrician|carpenter|painter|mechanic|technician|worker|person))\b\s+\S/i;
const TELL_TA = /\b(avar|avan|ava|avanga)\s?(kitta|ta|ku|kku)\b.{0,40}\b(sollu\w*|kelu\w*|kekka\w*)\b|(அவர்|அவங்க)\S*.{0,40}(சொல்லு|கேளு)/i;
const CAN_HE = /\b(can|could|will|would|should|must) (he|she|they)\b.{0,40}\b(late|early|earlier|later|after|before|bring|also|call|instead|tomorrow|evening|morning|\d{1,2} ?(am|pm|mani))\b|\b(he|she|they) (should|must|can|has to|have to) (call|come|bring|ring|use|check)\b/i;
const NOT_A_MESSAGE = /\b(not to come|don'?t come|do not come|dont come|cancel|no need|varavend\w*|vara vend\w*)\b|வரவேண்டாம்|வர வேண்டாம்/i;
registerAction({
  name: 'tell_worker',
  needs: 'text',
  about: 'Pass a message to the worker they booked: a new time, "call me", what to bring, the way to the house. Value: the message in their words.',
  rule: (x) => (TELL.test(x) || TELL_TA.test(x) || CAN_HE.test(x)) && !NOT_A_MESSAGE.test(x),
  order: 13, // before "someone else" and "cancel": he stays, he only gets a message
  plan: async (ctx, value, picked) => {
    if (NOT_A_MESSAGE.test(ctx.text)) return null;
    const all = await booked(ctx, 'service');
    if (!all.length) return null;
    if (value === PROBE) return { arg: '' };
    const w = whichMatch(ctx.text, all, picked);
    if (w.many) return { arg: '', question: ctx.t('tw_which'), which: whichOptions(ctx, w.many) };
    return w.one ? { arg: String(w.one.id) } : null;
  },
  run: async (ctx, arg, value) => {
    const m = (await openMatches(ctx.phone)).find((x) => String(x.id) === arg);
    if (m) await passOn(ctx, m, value);
  },
});

/** The words go to the person they booked (as a template: his last message may be older than a day). */
async function passOn(ctx: Ctx, m: Match, said: string): Promise<void> {
  const words = oneLine(said.replace(/["“”]/g, ''), 200);
  const w = (await (await getDb()).query<{ phone: string; lang: Lang }>('select m.phone, k.lang from members m join contacts k on k.phone = m.phone where m.id = $1', [m.assigned_member_id])).rows[0];
  if (!w) return;
  const lang: Lang = w.lang ?? 'en', phone = phoneText(w.phone);
  const sent = (await send(w.phone, templateMessage('job_update', lang, [lang === 'ta' ? m.name_ta : m.name_en, m.location_name ?? '-', t(lang, 'tw_to_worker', { words })]), { aboutRef: ctx.contact.ref })) === 'sent';
  await audit({ actor: ctx.contact.ref, action: 'request.message_passed', data: { request: Number(m.id), sent } });
  await ctx.reply({ kind: 'text', text: ctx.t(sent ? 'tw_done' : 'tw_call', { name: m.name, words, phone }) });
}
registerSureText(async (ctx) => (TELL.test(ctx.text) || TELL_TA.test(ctx.text) || CAN_HE.test(ctx.text)) && !NOT_A_MESSAGE.test(ctx.text) && offer(ctx, 'tell_worker', ctx.text), 12);

// ---------------------------------------------------------------- "door no 12, Gandhi street", "call my wife on 98..."
const MOBILE = /(?<!\d)(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}(?!\d)/;
/** "call me before coming", "don't ring the bell": for the person who comes, not for everyone asked. */
const FOR_HIM = /\b(call|ring|phone|message|msg|whatsapp) (me |us )?(before|when|once|after) (he |she |they |you )?(com\w*|reach\w*|start\w*|arriv\w*|leav\w*)\b|\b(don'?t|do not|dont|please) (ring|press|use) the (bell|horn|intercom)\b/i;
/** Only the person they choose sees it (requests.address_note), never everyone asked. */
registerSureText(async (ctx) => {
  const said = ctx.text.trim();
  if (/[?？]/.test(said) || said.split(/\s+/).length > 30 || /\b(he|she|they|someone) (called|said|asked|messaged|is|was)\b/i.test(said)) return false;
  if (!MOBILE.test(said) && !cleanJob(said).address && !FOR_HIM.test(said)) return false;
  const open = await openRequest(ctx.phone);
  if (open?.module === 'service') {
    const rest = cleanJob(said).text, u = rest ? await keywordUnderstander.understand(rest) : null; // "door no 12" is no carpenter
    if (u && !('property' in u) && !('ambiguous' in u)) return false; // the address comes with another need
    const note = oneLine(said, 160);
    await (await getDb()).query("update requests set address_note = left(concat_ws(', ', address_note, $2::text), 300), updated_at = $3 where id = $1", [open.id, note, clock.now()]);
    await ctx.reply({ kind: 'text', text: ctx.t('addr_saved', { note }) });
    return true;
  }
  const all = await booked(ctx, 'service');
  if (open || all.length !== 1) return false;
  await passOn(ctx, all[0]!, said);
  return true;
}, 8);

// ---------------------------------------------------------------- "actually I want the first one"
async function wereFree(ctx: Ctx): Promise<{ requestId: number; now: string; list: { id: number; member: number; name: string; distance_m: number }[] } | undefined> {
  if (await openRequest(ctx.phone)) return undefined;
  const m = (await openMatches(ctx.phone))[0];
  if (!m || m.module !== 'service' || clock.now().getTime() - new Date(m.assigned_at ?? 0).getTime() > 86400_000) return undefined;
  const list = (await (await getDb()).query<any>(`select a.id, a.member_id as member, coalesce(m.business_name, m.full_name) as name, a.distance_m from alerts a join members m on m.id = a.member_id
    where a.request_id = $1 and a.response = 'available' order by a.responded_at, a.id`, [m.id])).rows.map((x) => ({ ...x, id: Number(x.id), member: Number(x.member) }));
  return list.length > 1 ? { requestId: Number(m.id), now: m.name, list } : undefined;
}
const FILL = /\b(actually|sorry|wait|instead|change|to|now|i|we|want|need|prefer|take|give me|please|pls|no)\b/gi;
registerAction({
  name: 'switch_to', about: 'Take the other person who was free instead of the one they chose.', hidden: true, needs: 'text',
  plan: async (ctx, value, picked) => {
    const f = await wereFree(ctx);
    if (!f) return null;
    const c = picked ? f.list.find((x) => String(x.id) === picked) : choice(value.replace(FILL, ' ').replace(/\s+/g, ' ').trim(), f.list);
    return c && c !== 'which' && c.name !== f.now ? { arg: String(c.id), question: ctx.t('sw_q', { name: c.name, now: f.now }) } : null;
  },
  run: async (ctx, arg) => {
    const f = await wereFree(ctx), c = f?.list.find((x) => String(x.id) === arg), r = f && (await requestById(ctx.phone, f.requestId));
    if (!f || !c || !r || (await overRequestLimit(ctx)) || !(await dropForAnother(f.requestId, ctx.phone))) return;
    await ctx.reply(ctx.t('sw_going', { name: c.name, now: f.now }));
    await requestLike(ctx, r, { preferredMemberId: c.member });
  },
});
registerSureText(async (ctx) => {
  const f = /[?？]/.test(ctx.text) || ctx.text.split(/\s+/).length > 9 ? undefined : await wereFree(ctx);
  if (!f) return false;
  const c = choice(ctx.text.replace(FILL, ' ').replace(/\s+/g, ' ').trim(), f.list);
  if (c && c !== 'which' && c.name === f.now) { // "actually I want the first one": the one they have already
    if (ctx.state.flow === 'confirm') await ctx.clearState();
    await ctx.reply({ kind: 'text', text: ctx.t('sw_keep', { now: f.now }) });
    return true;
  }
  return offer(ctx, 'switch_to', ctx.text);
}, 11);

// ---------------------------------------------------------------- "he says he will come on Monday"
const HE_SAYS = /\b(he|she|they|plumber|electrician|carpenter|painter|mechanic|worker)\b.{0,14}\b(says?|said|saying|told|tells|telling)\b.{0,30}\b(will|can|only|coming|come)\b.{0,20}\b((mon|tues|wednes|thurs|fri|satur|sun)day|tomorrow|next week|later|evening|morning|night|\d{1,2} ?(am|pm|days?|hours?))\b/i;
registerSureText(async (ctx) => {
  if (!HE_SAYS.test(ctx.text) || /[?？]/.test(ctx.text)) return false;
  const m = (await booked(ctx, 'service'))[0];
  if (!m) return false;
  await ctx.reply({ kind: 'buttons', text: ctx.t('hs_ok', { name: m.name }), buttons: [{ id: `act:yes:change_person_go:${m.id}`, title: ctx.t('chg_btn_other') }] });
  return true;
}, 9);

// ---------------------------------------------------------------- the shop they were sent to
const SHOP_ASKS = /\b(how much|price|rate|cost|deliver\w*|home delivery|what time|timings?|open|close|closes|return|exchange|replace|bill|gst|evlo|evvalavu)\b|விலை|எவ்வளவு|டெலிவரி/i;
const SHOP_SHUT = /\b(shop|store|kadai|it|they)\b.{0,15}\b(closed|shut|not open|not opened|moodi\w*)\b|கடை.{0,15}(மூடி|திறக்கல)/i;
registerSureText(async (ctx) => {
  const text = ctx.text;
  if (text.split(/\s+/).length > 14 || /\b(you charge|your (fee|charge|commission)|pay you)\b/i.test(text)) return false;
  const shut = SHOP_SHUT.test(text) && !/[?？]/.test(text);
  if (!shut && !SHOP_ASKS.test(text)) return false;
  if (await openRequest(ctx.phone)) return false;
  // the booking they made last is the one they are talking about
  const m = (await openMatches(ctx.phone))[0];
  if (m?.module !== 'shop') {
    if (!shut) return false;
    const past = (await (await getDb()).query<{ id: number }>("select id from requests where seeker_phone = $1 and module = 'shop' and status = 'assigned' and assigned_at > $2 order by assigned_at desc limit 1", [ctx.phone, new Date(clock.now().getTime() - 3 * 86400_000)])).rows[0];
    if (!past || m) return false;
    await ctx.reply(ctx.t('shop_shut_past'));
    return true;
  }
  const u = shut ? null : await keywordUnderstander.understand(text);
  if (u && !('property' in u) && !('ambiguous' in u) && !/\b(it|this|that|they|them|return|exchange|replace)\b/i.test(text)) return false; // a new item: "price of cement"
  const vars = { ...reqVars(ctx, m), name: m.name, phone: await phoneOf(m) };
  if (!shut) { await ctx.reply({ kind: 'text', text: ctx.t(/\b(return|exchange|replace)\b/i.test(text) ? 'shop_call_return' : 'shop_call_q', vars) }); return true; }
  await ctx.reply({ kind: 'buttons', text: ctx.t('shop_shut', vars), buttons: [
    { id: `act:yes:change_person_go:${m.id}`, title: ctx.t('chg_btn_other') }, { id: `rep:${m.id}:start`, title: ctx.t('btn_report') }] });
  return true;
}, 12);
