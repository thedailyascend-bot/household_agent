// Changes to a request asked for in words, each confirmed first: book the same worker again, a set time,
// make it urgent, another area, extra details, a question to the shops that replied. And a photo of the
// problem sent after the request started (shared only with the people already asked).
import { cleanJob } from './cleanJob.js';
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { filesDir, uploadsDir } from '../config.js';
import { getDb } from '../db/index.js';
import { t, type Lang, type TextKey } from '../i18n.js';
import { send } from '../messaging/outbox.js';
import { templateMessage } from '../messaging/templates.js';
import { cancelOpen, openRequestOf } from './engine.js';
import { findPlace } from './places.js';
import { specificWhen as readWhen } from './when.js';
import { oneLine } from './understand.js';
import { lastRequest, offer, openRequest, overRequestLimit, PROBE, registerAction, reqVars, requestLike } from '../conversation/actions.js';
import { registerChoice, registerSureText, setImageHandler, type Ctx } from '../conversation/router.js';

/** The members asked about a request who have not said no. */
async function askedOf(requestId: number) {
  const db = await getDb();
  return (await db.query<{ phone: string; lang: Lang; name_en: string; name_ta: string; area: string | null; response: string | null }>(
    `select distinct on (m.phone) m.phone, k.lang, c.name_en, c.name_ta, r.location_name as area, a.response
     from alerts a join members m on m.id = a.member_id join contacts k on k.phone = m.phone join requests r on r.id = a.request_id join categories c on c.id = r.category_id
     where a.request_id = $1 and a.delivery = 'sent' and (a.response is null or a.response = 'available')`, [requestId])).rows;
}
/**
 * Tells them about a change, as an approved template (job_update) so it reaches them even outside WhatsApp's
 * 24-hour window, like the alert itself did.
 */
async function tellAsked(requestId: number, key: TextKey, vars: (lang: Lang) => Record<string, string>): Promise<number> {
  const ms = await askedOf(requestId);
  for (const m of ms) {
    const lang = m.lang ?? 'en';
    await send(m.phone, templateMessage('job_update', lang, [lang === 'ta' ? m.name_ta : m.name_en, m.area ?? '-', t(lang, key, vars(lang)).replace(/\s*\n\s*/g, ' ')]));
  }
  return ms.length;
}

/** Moves a chat photo into the files folder (kept with the request). */
export function keepPhoto(file: string): string {
  const name = path.basename(file);
  mkdirSync(filesDir(), { recursive: true });
  const from = path.join(uploadsDir(), name);
  if (existsSync(from)) renameSync(from, path.join(filesDir(), name));
  return name;
}

// ---------------------------------------------------------------- book the same worker again
const BOOK_AGAIN = /\b(book|call|get|send|want|need)\b.*\b(again|same (one|person|worker|guy|plumber|electrician|carpenter|painter|mechanic))\b|\bsame (worker|person|plumber|electrician|carpenter|painter|mechanic)\b/;
interface Past { id: number; member_id: number; full_name: string; name_en: string; name_ta: string }
async function pastHelpers(phone: string): Promise<Past[]> {
  const db = await getDb();
  return (await db.query<Past>(
    `select distinct on (r.assigned_member_id) r.id, r.assigned_member_id as member_id, coalesce(m.business_name, m.full_name) as full_name, c.name_en, c.name_ta
     from requests r join members m on m.id = r.assigned_member_id join categories c on c.id = r.category_id
     where r.seeker_phone = $1 and r.status = 'assigned' and m.status = 'verified' and r.assigned_at > $2
     order by r.assigned_member_id, r.id desc`, [phone, new Date(clock.now().getTime() - 180 * 86400_000)])).rows
    .sort((a, b) => b.id - a.id);
}
registerAction({
  name: 'book_again',
  needs: 'text',
  about: 'Ask a worker or shop they were matched with before to come again (asked first, before anyone else). Value: the name, if they said one.',
  rule: (t) => BOOK_AGAIN.test(t),
  order: 20,
  plan: async (ctx, value) => {
    if (await openRequestOf(ctx.phone)) return null;
    const past = await pastHelpers(ctx.phone);
    if (!past.length) return null;
    if (value === PROBE) return { arg: '' };
    const words = value.toLowerCase();
    const p = past.find((x) => x.full_name.toLowerCase().split(/\s+/).some((w) => w.length > 2 && words.includes(w))) ?? past[0]!;
    return { arg: String(p.id), question: ctx.t('ba_q', { name: p.full_name, category: ctx.lang === 'ta' ? p.name_ta : p.name_en }) };
  },
  run: async (ctx, arg, value) => {
    const p = (await pastHelpers(ctx.phone)).find((x) => String(x.id) === arg);
    const db = await getDb();
    const r = p && (await lastRequestById(ctx.phone, p.id));
    if (!p || !r) return;
    // "the same guy again for the bathroom": the new work, not the old one's words
    const work = /\bfor\s+(?:the |my |a |an |our )?([\p{L}\p{M}][\p{L}\p{M}\p{N} ]{3,60})$/iu.exec(value.trim())?.[1];
    const other = work && !/^(me|us|today|tomorrow|now|this|that|same|help|work|job)\b/i.test(work) ? oneLine(cleanJob(work).text, 80) : '';
    await requestLike(ctx, other ? { ...r, description: other } : r, { preferredMemberId: Number(p.member_id) });
    await audit({ actor: 'system', action: 'request.book_again', data: { previous: p.id } });
    void db;
  },
});
async function lastRequestById(phone: string, id: number) {
  const { requestById } = await import('../conversation/actions.js');
  return requestById(phone, id);
}

// ---------------------------------------------------------------- a set time
/** "tomorrow 9 am", "2nd floor, no lift": said plainly about their own request, so it is done at once (saying it again
 *  changes it). A question ("can I change the time?") is asked back. */
const saidOutright = (ctx: Ctx) => ctx.inbound.kind === 'text' && !/[?？]/.test(ctx.text) && !/\b(can|could|may|shall) (i|we|you)\b/i.test(ctx.text);
/** Nothing but a time: "tomorrow morning 9", "evening 5 manikku". */
const ONLY_TIME = /^\W*(?:(?:ok|not|in (?:\d{1,2}|an?|one|two|half an) (?:minutes?|mins?|hours?|hrs?)|after (?:\d{1,2}|an?|one|two|half an) (?:minutes?|mins?|hours?|hrs?)|only|please|pls|tomorrow|tmrw|today|morning|afternoon|evening|night|noon|naalaiku?|naalaikku|innaiku|innaikku|kaalai\w*|maalai\w*|at|by|around|after|before|on|next|(?:mon|tues|wednes|thurs|fri|satur|sun)day|\d{1,2}(?:[:.]\d\d)?|am|pm|mani\w*|o'?clock|will do|podhum|vaanga)\W*|\d{1,2}(?:[:.]\d\d)?(?:am|pm)\W*)+$/i;
registerAction({
  name: 'set_time',
  needs: 'time',
  about: 'Set or change the time they want the worker for their open request (e.g. "tomorrow 10am"). Value: the time in their words.',
  rule: (t) => (/\b(come|make it|change (the )?time|reschedule|at|by)\b/.test(t) || ONLY_TIME.test(t)) && !!readWhen(t),
  order: 25,
  plan: async (ctx, value) => {
    const r = await openRequest(ctx.phone);
    if (!r || r.module !== 'service') return null;
    if (value === PROBE) return { arg: '' };
    const w = readWhen(value);
    return w ? { arg: `${r.id}:${w.at.getTime()}`, ...(saidOutright(ctx) && readWhen(ctx.text)?.label === w.label ? {} : { question: ctx.t('st_q', { when: w.label, ...reqVars(ctx, r) }) }) } : null;
  },
  run: async (ctx, arg, value) => {
    const r = await openRequest(ctx.phone);
    const w = readWhen(value);
    if (!r || !w || `${r.id}:${w.at.getTime()}` !== arg) return;
    const db = await getDb();
    await db.query("update requests set preferred_time = $2, preferred_label = $3, urgency = 'flexible', updated_at = $4 where id = $1", [r.id, w.at, w.label, clock.now()]);
    await tellAsked(r.id, 'upd_time', () => ({ when: w.label }));
    await ctx.reply(ctx.t('st_done', { when: w.label }));
  },
});

// ---------------------------------------------------------------- urgent
registerAction({
  name: 'make_urgent',
  about: 'Mark their open request as urgent (needed now).',
  rule: (t) => !/\b(?:not|no|isn'?t|isnt|nothing) (?:(?:so|very|that|too|really|at all|an?|any) )*(?:urgent|urgency|emergency|hurry|rush)\b|அவசரம் இல்லை|அவசரமில்லை|\bavasaram (?:illa|ila|kidaiyathu)/.test(t) && /\b(urgent|urgently|asap|emergency|immediately|right now|quickly)\b|seekiram|sikiram|\budan[ae]\w*\b|\bavasaram\b|சீக்கிரம்|உடனே|அவசரம்/.test(t),
  order: 26,
  plan: async (ctx) => {
    const r = await openRequest(ctx.phone);
    return r && r.module === 'service' && r.urgency !== 'now' ? { arg: String(r.id), question: ctx.t('urg_q', reqVars(ctx, r)) } : null;
  },
  run: async (ctx, arg) => {
    const r = await openRequest(ctx.phone);
    if (!r || String(r.id) !== arg) return;
    const db = await getDb();
    await db.query("update requests set urgency = 'now', preferred_time = null, preferred_label = null, updated_at = $2 where id = $1", [r.id, clock.now()]);
    await tellAsked(r.id, 'upd_urgent', () => ({}));
    await ctx.reply(ctx.t('urg_done'));
  },
});

// "found another plumber": names a trade, but asks for nobody
const FOUND_ONE = /^\W*(?:(?:ok|sorry|sir|madam|i|we|already|have)\W+)*(?:found|got|arranged) (?:an?other |an? )(?:plumber|electrician|carpenter|painter|mechanic|worker|person)(?: (?:already|nearby|now|sir|madam|thanks|myself))*\W*$/i;
registerSureText(async (ctx) => FOUND_ONE.test(ctx.text) && !!(await openRequest(ctx.phone)) && offer(ctx, 'cancel_request', ctx.text), 8);

// ---------------------------------------------------------------- another area
registerAction({
  name: 'change_area',
  needs: 'place',
  about: 'Ask again for their open (or last unanswered) request in another area. Value: the area, PIN code or landmark.',
  rule: (t) => /\b(change|move|switch|shift)\b.*\b(area|place|location|address)\b|\b(instead|not) (in|at|near)\b|\barea (is|to)\b|\bwrong (area|place|location|address)\b/.test(t) && !!findPlace(t),
  order: 24,
  plan: async (ctx, value) => {
    const r = (await openRequest(ctx.phone)) ?? (await lastRequest(ctx.phone).then((x) => (x && ['unanswered', 'cancelled'].includes(x.status) ? x : undefined)));
    if (!r) return null;
    if (value === PROBE) return { arg: '' };
    const p = findPlace(value);
    if (!p || p.name === r.location_name) return null;
    return { arg: `${r.id}:${p.name}`, question: ctx.t('ca_q', { ...reqVars(ctx, r), place: p.name }) };
  },
  run: async (ctx, arg, value) => {
    const p = findPlace(value);
    const r = (await openRequest(ctx.phone)) ?? (await lastRequest(ctx.phone));
    if (!p || !r || `${r.id}:${p.name}` !== arg) return;
    if (await overRequestLimit(ctx)) return;
    if (['searching', 'offered'].includes(r.status)) await cancelOpen(ctx.phone, 'seeker_changed_area');
    await requestLike(ctx, r, { lat: p.lat, lng: p.lng, locationName: p.name });
  },
});

// ---------------------------------------------------------------- extra details
const DETAILS = /^(add|note|also|details?|more details?|extra)\s*[:\-]\s*(.+)$|^(please )?add (that|this)?\s*(.+)$/;
registerAction({
  name: 'add_details',
  needs: 'text',
  about: 'Add details to their open request and pass them to the people asked (e.g. "the switch is in the kitchen"). Value: the details.',
  rule: (t) => DETAILS.test(t.trim()),
  order: 27,
  plan: async (ctx, value) => {
    const r = await openRequest(ctx.phone);
    if (!r) return null;
    if (value === PROBE) return { arg: '' };
    const m = value.trim().match(/^(?:add|note|also|details?|more details?|extra)\s*[:\-]\s*(.+)$/i) ?? value.trim().match(/^(?:please )?add (?:that |this )?(.+)$/i);
    const extra = oneLine(cleanJob(m?.[1] ?? value).text, 150); // everyone asked sees it: no numbers, links or address
    return extra ? { arg: String(r.id), ...(saidOutright(ctx) ? {} : { question: ctx.t('ad_q', { extra }) }) } : null;
  },
  run: async (ctx, arg, value) => {
    const r = await openRequest(ctx.phone);
    if (!r || String(r.id) !== arg) return;
    const m = value.trim().match(/^(?:add|note|also|details?|more details?|extra)\s*[:\-]\s*(.+)$/i) ?? value.trim().match(/^(?:please )?add (?:that |this )?(.+)$/i);
    const extra = oneLine(cleanJob(m?.[1] ?? value).text, 150); // everyone asked sees it: no numbers, links or address
    const db = await getDb();
    await db.query('update requests set description = left(concat_ws($3::text, description, $2::text), 400), updated_at = $4 where id = $1', [r.id, extra, '; ', clock.now()]);
    await tellAsked(r.id, 'upd_details', () => ({ extra }));
    await ctx.reply(ctx.t('ad_done', { extra }));
  },
});

// ---------------------------------------------------------------- a question to the shops that replied
async function shopsThatReplied(phone: string) {
  const r = await lastRequest(phone);
  if (!r || r.module !== 'shop') return undefined;
  const db = await getDb();
  const alerts = (await db.query<{ id: number; phone: string; lang: Lang; name: string }>(
    `select a.id, m.phone, k.lang, coalesce(m.business_name, m.full_name) as name from alerts a join members m on m.id = a.member_id join contacts k on k.phone = m.phone
     where a.request_id = $1 and a.response = 'available' and a.responded_at > $2`, [r.id, new Date(clock.now().getTime() - 6 * 3600_000)])).rows;
  return alerts.length ? { r, alerts } : undefined;
}
registerAction({
  name: 'ask_shops',
  needs: 'text',
  about: 'Pass a question about the item (size, brand, price) to the shops that said they have it, who answer Yes or No. Value: the question.',
  rule: (t) => /\b(do|does|can|will|is|are) (they|it|the shops?|you)\b|\b(in stock|available in|have it in|any other)\b/.test(t) && t.includes('?'),
  order: 28,
  plan: async (ctx, value) => {
    const s = await shopsThatReplied(ctx.phone);
    if (!s) return null;
    if (value === PROBE) return { arg: '' };
    const q = oneLine(cleanJob(value).text, 150);
    return q ? { arg: String(s.r.id), question: ctx.t('aq_q', { n: s.alerts.length, q }) } : null;
  },
  run: async (ctx, arg, value) => {
    const s = await shopsThatReplied(ctx.phone);
    if (!s || String(s.r.id) !== arg) return;
    const q = oneLine(cleanJob(value).text, 150);
    const db = await getDb();
    const qid = (await db.query<{ id: number }>('insert into request_questions (request_id, text, created_at) values ($1, $2, $3) returning id', [s.r.id, q, clock.now()])).rows[0]!.id;
    for (const a of s.alerts) {
      await send(a.phone, { kind: 'buttons', text: t(a.lang ?? 'en', 'aq_to_shop', { q, what: reqVars(ctx, s.r).what }), buttons: [
        { id: `shq:yes:${qid}:${a.id}`, title: t(a.lang ?? 'en', 'aq_yes') }, { id: `shq:no:${qid}:${a.id}`, title: t(a.lang ?? 'en', 'aq_no') }] });
    }
    await ctx.reply(ctx.t('aq_sent', { n: s.alerts.length }));
  },
});
// A shop answers: the customer hears "<shop>: Yes" (once per shop and question).
registerChoice('shq:', async (ctx, id) => {
  const [, answer, qid, alertId] = id.split(':');
  const db = await getDb();
  const row = (await db.query<any>(
    `select q.text, r.seeker_phone, coalesce(m.business_name, m.full_name) as name, m.phone as member_phone
     from request_questions q join requests r on r.id = q.request_id join alerts a on a.id = $2 and a.request_id = r.id join members m on m.id = a.member_id
     where q.id = $1`, [Number(qid), Number(alertId)])).rows[0];
  if (!row || row.member_phone !== ctx.phone || !row.seeker_phone) return;
  const saved = (await db.query("insert into question_answers (question_id, alert_id, answer, created_at) values ($1, $2, $3, $4) on conflict do nothing returning 1",
    [Number(qid), Number(alertId), answer === 'yes' ? 'yes' : 'no', clock.now()])).rows.length;
  if (!saved) return void (await ctx.reply(ctx.t('aq_already')));
  await ctx.reply(ctx.t('aq_thanks'));
  const lang = ((await db.query<{ lang: Lang }>('select lang from contacts where phone = $1', [row.seeker_phone])).rows[0]?.lang ?? 'en') as Lang;
  await send(row.seeker_phone, { kind: 'text', text: t(lang, answer === 'yes' ? 'aq_answer_yes' : 'aq_answer_no', { name: row.name, q: row.text }) });
});

// ---------------------------------------------------------------- a photo of the problem, after the request started
setImageHandler(async (ctx: Ctx) => {
  if (ctx.inbound.kind !== 'image') return false;
  const r = await openRequest(ctx.phone);
  if (!r) { await ctx.reply(ctx.t('photo_first')); return true; }
  const name = keepPhoto(ctx.inbound.file);
  const db = await getDb();
  await db.query('update requests set photo = $2, updated_at = $3 where id = $1', [r.id, name, clock.now()]);
  await db.query(`update messages set body = jsonb_build_object('kind', 'image', 'private', true, 'purpose', 'request_photo')
                  where phone = $1 and kind = 'image' and body->>'file' = $2`, [ctx.phone, name]);
  // those who said Available get the photo now; the others are told (a template) and get it when they tap Available
  const ms = await askedOf(r.id);
  for (const m of ms) {
    const lang = m.lang ?? 'en';
    if (m.response === 'available') await send(m.phone, { kind: 'image', file: name, caption: t(lang, 'photo_from_customer') });
    else await send(m.phone, templateMessage('job_update', lang, [lang === 'ta' ? m.name_ta : m.name_en, m.area ?? '-', t(lang, 'upd_photo')]));
  }
  await ctx.reply(ctx.t('photo_added', { n: ms.length }));
  return true;
});
