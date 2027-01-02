// What a worker says about a job they took: "I can't come", "30 minutes", "will be late", "on the way". The
// customer is told at once, so nobody waits at home for a person who is not coming.
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { t, type Lang } from '../i18n.js';
import { registerChoice, registerSureText, type Ctx } from '../conversation/router.js';
import { offer, PROBE, registerAction, requestById, requestLike } from '../conversation/actions.js';
import { send } from '../messaging/outbox.js';
import type { Outbound } from '../messaging/types.js';
import { raiseTeamAlert } from '../ops/teamAlerts.js';
import { releaseJob, respond, runRound } from '../services/engine.js';
import { lastOut, shownChoices } from '../conversation/typedTap.js';
import { openMatches } from '../safety/matches.js';
import { keywordUnderstander } from '../services/understand.js';
import { eveningGone, readWhen } from '../services/when.js';
import { named } from '../safety/matches.js';

interface MyJob { alert_id: number; request_id: number; status: string; module: string; description: string | null; area: string | null; cat_en: string; cat_ta: string; me: string; customer: string | null; seeker: string; lang: Lang; my_ref: string; eta: string | null; touched_at: Date; preferred_label: string | null }

/** Jobs they were chosen for, not answered for yet (7 days), and jobs they said Available to that are still open. */
async function myJobs(phone: string): Promise<MyJob[]> {
  const db = await getDb();
  return (await db.query<MyJob>(
    `select a.id as alert_id, q.id as request_id, q.status, q.module, q.description, q.location_name as area, c.name_en as cat_en, c.name_ta as cat_ta, q.preferred_label,
            coalesce(m.business_name, m.full_name) as me, k.display_name as customer, k.phone as seeker, k.lang, mk.ref as my_ref, a.eta, greatest(a.responded_at, case when q.assigned_alert_id = a.id then q.assigned_at end) as touched_at
     from alerts a join members m on m.id = a.member_id join contacts mk on mk.phone = m.phone
     join requests q on q.id = a.request_id join categories c on c.id = q.category_id join contacts k on k.phone = q.seeker_phone
     where m.phone = $1 and a.response = 'available' and q.outcome is null
       and ((q.status = 'assigned' and q.assigned_alert_id = a.id and q.assigned_at > $2) or q.status = 'offered')
     order by (q.status = 'assigned') desc, q.assigned_at desc nulls last, a.id desc limit 9`, [phone, new Date(clock.now().getTime() - 7 * 86400_000)])).rows
    .map((r) => ({ ...r, alert_id: Number(r.alert_id), request_id: Number(r.request_id) }));
}
const cat = (j: MyJob, lang: Lang) => (lang === 'ta' ? j.cat_ta : j.cat_en);
const label = (ctx: Ctx, j: MyJob) => ({ category: cat(j, ctx.lang), what: j.description || cat(j, ctx.lang), area: j.area ?? '' });

/** One job in a "which one?" list: the customer's name once they were chosen, else the trade and area. */
const jobRow = (ctx: Ctx, j: MyJob) => {
  const place = `${cat(j, ctx.lang)} ${j.area ?? ''}`.trim(), who = j.status === 'assigned' && j.customer;
  return { arg: String(j.request_id), title: who || place, about: `${who ? `${place}: ` : ''}${j.description ?? ''}`.slice(0, 72) };
};

// ---------------------------------------------------------------- "I can't come"
const CANT = /\b(can'?t|cannot|can not|cant|unable to|not able to|won'?t|wont|will not|not possible to|couldn'?t)\b.{0,20}\b(go|come|reach|attend|make it|do (it|this|that|the)( job| work)?|take (it|this|the))\b|\bnot (coming|going|possible)\b|\b(cancel|leave|drop) (this |the |that |my )?(job|work|visit)\b|\b(vara|varra|poga|poka|panna) ?(mudiya\w*|mudila\w*|mudiyathu|mudiyadhu)\b|(வர|போக|செய்ய) ?முடிய/i;
const REASON_ONLY = /\b(not coming home|cannot come (online|to the phone))\b/i;

registerAction({
  name: 'worker_cannot',
  about: 'Members: they can not go to a job they took ("I can\'t come", "not able to go today"): tells the customer at once.',
  rule: (x) => CANT.test(x) && !REASON_ONLY.test(x),
  order: 5, // their own job first: "can't go" must not be read as a complaint about someone
  plan: async (ctx, value, picked) => {
    if (AVAIL.test(ctx.text.trim())) return null;
    const jobs = await myJobs(ctx.phone);
    if (!jobs.length) return null;
    if (value === PROBE) return { arg: '' };
    if (picked) return jobs.some((j) => String(j.request_id) === picked) ? { arg: picked } : null;
    const said = jobs.filter((j) => (j.customer && named(ctx.text, j.customer)) || (j.area && ctx.text.toLowerCase().includes(j.area.toLowerCase())));
    const list = said.length ? said : jobs;
    if (list.length > 1) return { arg: '', question: ctx.t('wc_which'), which: list.map((j) => jobRow(ctx, j)) };
    const j = list[0]!;
    // said outright: the customer is told now, not after another question
    return { arg: String(j.request_id), ...(CANT.test(ctx.text) ? {} : { question: ctx.t('wc_q', label(ctx, j)) }) };
  },
  run: async (ctx, arg) => {
    const j = (await myJobs(ctx.phone)).find((x) => String(x.request_id) === arg);
    if (!j) return ctx.reply(ctx.t('job_closed'));
    const out = await releaseJob(j.request_id, j.alert_id);
    if (!out) return ctx.reply(ctx.t('job_closed'));
    await audit({ actor: j.my_ref, action: 'job.member_cannot_come', data: { request: j.request_id, was: j.status } });
    await ctx.reply(ctx.t('wc_done', label(ctx, j)));
    const vars = { name: j.me, category: cat(j, j.lang), what: j.description || cat(j, j.lang) };
    if (out === 'was_chosen') {
      const status = await send(j.seeker, { kind: 'buttons', text: t(j.lang, j.module === 'shop' ? 'wc_customer_shop' : 'wc_customer', vars), buttons: [
        { id: `act:yes:find_again:${j.request_id}`, title: t(j.lang, 'chg_btn_other') }, { id: 'act:no', title: t(j.lang, 'act_no') }] }, { aboutRef: j.my_ref });
      if (status !== 'sent') await raiseTeamAlert('worker_cannot', `worker_cannot:${j.request_id}`, 'A worker can not come and the customer could not be told', `Request ${j.request_id}: call the customer and find someone else`);
      return;
    }
    await send(j.seeker, { kind: 'text', text: t(j.lang, out === 'others_free' ? 'wc_not_free' : 'wc_not_free_search', vars) }, { aboutRef: j.my_ref });
    if (out === 'nobody_left') await runRound(j.request_id, await roundOf(j.request_id));
  },
});
const roundOf = async (id: number) => Number((await (await getDb()).query<{ round: number }>('select round from requests where id = $1', [id])).rows[0]?.round ?? 0);

// said outright by someone with a job: before anything else is read in the words ("bike puncture, can't come")
const saysCannot = async (ctx: Ctx) => CANT.test(ctx.text) && !REASON_ONLY.test(ctx.text) && (await myJobs(ctx.phone)).length > 0 && offer(ctx, 'worker_cannot', ctx.text);
registerSureText(saysCannot, 5);

const dropped = async (ctx: Ctx, picked?: string) => {
  const r = picked ? await requestById(ctx.phone, Number(picked)) : undefined;
  return r && r.status === 'cancelled' ? r : undefined;
};
registerAction({
  name: 'find_again', about: 'Find someone else after the worker could not come.', hidden: true,
  plan: async (ctx, _v, picked) => ((await dropped(ctx, picked)) ? { arg: picked! } : null),
  run: async (ctx, arg) => { const r = await dropped(ctx, arg); if (r) await requestLike(ctx, r); },
});

// ---------------------------------------------------------------- "30 minutes", "on the way", "will be late"
const IST = 5.5 * 3600_000;
const NUM: Record<string, number> = { one: 1, two: 2, three: 3, half: 0.5, a: 1, an: 1, 'half an': 0.5, 'one and half': 1.5, oru: 1, rendu: 2, arai: 0.5 };
const SPAN = /\b(\d{1,3}(?:\.5)?|one and half|half an|half|one|two|three|an|a|oru|rendu|arai)\s*(?:to\s*(\d{1,3})\s*)?(minutes?|mins?|min|nimisham|nimidam|hours?|hrs?|hr|mani ?neram|மணி ?நேர\S*|நிமிட\S*)/i;
const FILLER = /\b(between|from|and|or|this|i|we|will|ill|i'll|can|be|there|reach|come|coming|within|in|by|about|around|after|at|only|sir|madam|ok|okay|yes|late|vandhuduven|varen|varren|vandhu|kulla|la|more|take|it|takes|need|today|the|to|am|minimum|max|maximum|approximately|approx)\b/gi;

const clockLabel = (at: Date) => {
  const l = new Date(at.getTime() + IST), h = l.getUTCHours();
  return `${h % 12 || 12}:${String(l.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
};
/** "4 to 5", "between 10 and 11": the customer is told the later one, as that is a promise. */
const lastOfRange = (text: string) => text.replace(/(?:\b(?:between|from)\s+)?(?<![\d:.])(?:1[0-2]|[1-9])(?:[:.]\d{2})?\s*(?:am|pm)?\s*(?:-|–|to|or|and)\s*(?=\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm|mani|மணி)?\W*$)/i, ' at ');
/** The time a worker says they can reach, as a clock time that stays right when read later; or undefined. */
export function readEta(text: string, now = clock.now()): string | undefined {
  const s = SPAN.exec(text.toLowerCase());
  if (s) {
    const n = Number(s[2] ?? s[1]) || NUM[s[1]!] || 0, hours = /^(h|mani|மணி)/.test(s[3]!);
    const mins = Math.round(n * (hours ? 60 : 1));
    if (mins < 5 || mins > 12 * 60) return undefined;
    return clockLabel(new Date(Math.ceil((now.getTime() + mins * 60_000) / 300_000) * 300_000)); // to the next 5 minutes
  }
  return readWhen(lastOfRange(text), now)?.label;
}
/** "4:30" or "5" typed right after we asked when they can reach: the next such time in working hours. */
export function bareEta(text: string, now = clock.now()): string | undefined {
  const m = /^\W*(\d{1,2})(?:[:. ](\d{2}))?\W*$/.exec(text);
  if (!m || Number(m[1]) < 1 || Number(m[1]) > 23 || Number(m[2] ?? 0) > 59) return undefined;
  const h = Number(m[1]), at = `${h}:${m[2] ?? '00'}`;
  const today = h > 12 ? undefined : (h >= 6 && h < 12 && readWhen(`today ${at} am`, now)) || ((h <= 9 || h === 12) && readWhen(`today ${at} pm`, now)) || undefined;
  return today ? today.label : readEta(`at ${at}`, now);
}
const ON_WAY = /^\W*(i am |i'?m |im |i have |i )?(on (the|my) way|started|reached|arrived|coming now|leaving now|vandhutu iruk\w*|vandhuten|kilambit\w*|வந்துட்டு இருக்\S*|வந்துவிட்டேன்|கிளம்பி\S*)\W*(sir|madam)?\W*$/i;

async function tellEta(ctx: Ctx, j: MyJob, eta: string): Promise<void> {
  await (await getDb()).query('update alerts set eta = $2 where id = $1', [j.alert_id, eta.slice(0, 60)]);
  await ctx.reply(ctx.t('eta_thanks', { eta, ...label(ctx, j) }));
  const text = t(j.lang, 'act_st_eta', { name: j.me, eta });
  // not chosen yet: the time comes with the button to choose
  await send(j.seeker, j.status === 'offered' ? { kind: 'buttons', text, buttons: [{ id: `job:pick:${j.alert_id}`, title: t(j.lang, 'btn_choose') }] } : { kind: 'text', text }, { aboutRef: j.my_ref });
}

/** "late by 30 mins" is counted from the time they gave, never from now: that could tell the customer an earlier time. */
const LATE_BY = /\blate\s+(?:by|for|around|about)?\s*(?:\d|half|one|two|an?\b)|\b(?:minutes?|mins?|hours?|hrs?|hour)\s+(?:late|delay)/i;
export function laterThan(promised: string | null, text: string, now = clock.now()): string | undefined {
  const s = SPAN.exec(text.toLowerCase());
  if (!s) return undefined;
  const mins = (Number(s[2] ?? s[1]) || NUM[s[1]!] || 0) * (/^(h|mani|மணி)/.test(s[3]!) ? 60 : 1);
  if (mins < 5 || mins > 12 * 60) return undefined;
  const at = promised && /\d:\d\d/.test(promised) ? readWhen(promised, now)?.at : undefined, dated = promised?.includes(',');
  // a time without a day was for the same day: read as tomorrow, it has passed
  const from = at && (dated || at.getTime() - now.getTime() < 12 * 3600_000) ? at : now;
  const to = new Date(Math.ceil((from.getTime() + mins * 60_000) / 300_000) * 300_000), day = (d: Date) => Math.floor((d.getTime() + IST) / 86400_000);
  return day(to) === day(now) ? clockLabel(to) : `${new Date(to.getTime() + IST).toUTCString().replace(/^(\w+), 0?(\d+) (\w+).*$/, '$1 $2 $3')}, ${clockLabel(to)}`;
}
/** "running late", with no time: the customer needs one, so it is asked. */
const LATE_ONLY = /^\W*(?:(?:sorry|sir|madam|i|am|i'?m|im|will|i'?ll|be|is|getting|running|little|bit|a|may|might|today|ok)\W+)*(?:late|delay(?:ed)?)(?:\W+(?:sir|madam|sorry|today|aagum|agum|aaguthu|little|bit))*\W*$|^\W*(?:கொஞ்சம் )?(?:தாமதம்|லேட்)\S*(?: ஆகும்)?\W*$/i;
const askWhen = (ctx: Ctx, j: MyJob) => ctx.reply({ kind: 'buttons', text: ctx.t('eta_waiting', label(ctx, j)), buttons: [
  { id: `eta:${j.alert_id}:h1`, title: ctx.t('eta_h1') }, { id: `eta:${j.alert_id}:h2`, title: ctx.t('eta_h2') },
  eveningGone() ? { id: `eta:${j.alert_id}:h3`, title: ctx.t('eta_h3') } : { id: `eta:${j.alert_id}:eve`, title: ctx.t('eta_eve') }] });

registerChoice('eta:', async (ctx, id) => {
  const [, alertId, code] = id.split(':');
  const j = (await myJobs(ctx.phone)).find((x) => String(x.alert_id) === alertId);
  if (!j) return ctx.reply(ctx.t('job_closed'));
  const words: Record<string, string> = { h1: '1 hour', h2: '2 hours', h3: '3 hours', tmrw: 'tomorrow morning' };
  // "This evening" tapped after the evening began must not become tomorrow evening
  const eta = code === 'eve' ? readWhen('today evening')?.label : words[code!] && readEta(words[code!]!);
  if (eta) return tellEta(ctx, j, eta);
  if (code === 'eve') await askWhen(ctx, j);
});

/** "yes available", "i am free", "ok will come" to a job alert that still waits: the same as tapping [Available], even
 *  when we talked about something else in between. "not free", "busy": the same as [Not now]. */
const AVAIL = /^(?:(?:yes|yeah|ya|ok|okay|sure|aama|sari|seri|sir|madam)[\s,.!]*)*(?:(?:i am|i'?m|im|am|i|naan|we are|we|it is|it's)\s+)?(?:available|free|ready|interested|(?:have|got)(?: (?:it|this|that|stock|them))?|in stock|stock iruk\w*|(?:can|will)\s+(?:come|do|go|take|attend|give)|coming|varen|varren|varuven|vandhuduven|mudiyum|panren|pannuven|irukku|தயார்|வர்றேன்|வருகிறேன்|முடியும்|இருக்கு)(?:\s+(?:now|today|it|this|the|job|work|sir|madam|and|do|for|tomorrow|pannidren|ok))*[\s.!]*$/iu;
const BUSY = /^(?:(?:no|sorry|illa|sir|madam)[\s,.!]*)*(?:(?:i am|i'?m|im|am|i|naan|we are|we)\s+)?(?:not (?:available|free|possible|interested|today|now|in stock)|busy|on leave|out of station|(?:do not|don'?t|dont) have(?: it| this| stock)?|(?:can'?t|cannot|cant|will not|won'?t)(?: (?:come|do|go|take))?|mudiyadhu|mudiyathu|mudiyala|illai|stock illa\w*|முடியாது|இல்லை)(?:\s+(?:now|today|it|this|the|job|work|sir|madam))*[\s.!]*$/iu;
const SAYS_YES = /^(yes|yeah|ya|ok|okay|s|aama|aam|sari|seri|ஆம்|ஆமா|சரி)[\s.!]*(sir|madam)?[\s.!]*$/i, SAYS_NO = /^(no|illa|illai|vendam|இல்லை|வேண்டாம்)[\s.!]*(sir|madam)?[\s.!]*$/i;
async function waitingAlerts(phone: string): Promise<{ id: number; cat_en: string; cat_ta: string; area: string | null; description: string | null }[]> {
  return (await (await getDb()).query<any>(`select a.id, c.name_en as cat_en, c.name_ta as cat_ta, q.location_name as area, q.description from alerts a join members m on m.id = a.member_id
    join requests q on q.id = a.request_id join categories c on c.id = q.category_id
    where m.phone = $1 and a.response is null and a.delivery = 'sent' and q.status in ('searching', 'offered') order by a.id desc limit 3`, [phone])).rows.map((x) => ({ ...x, id: Number(x.id) }));
}
const askedLately = async (phone: string) => (await (await getDb()).query(`select 1 from alerts a join members m on m.id = a.member_id join messages x on x.phone = m.phone and x.direction = 'out'
  where m.phone = $1 and a.delivery = 'sent' and x.created_at > $2 and x.body::text like '%job:avail:' || a.id || '"%' limit 1`, [phone, new Date(clock.now().getTime() - 86400_000)])).rows.length > 0;

/** For a worker or shop whose words nothing else could use: the job in front of them, not a list of things to buy. */
export async function workNow(ctx: Ctx): Promise<Outbound | undefined> {
  const a = (await waitingAlerts(ctx.phone))[0];
  if (a) {
    const cat = ctx.lang === 'ta' ? a.cat_ta : a.cat_en;
    return { kind: 'buttons', text: ctx.t('wn_waiting', { category: cat, what: a.description || cat, area: a.area ?? '' }),
      buttons: [{ id: `job:avail:${a.id}`, title: ctx.t('wn_yes') }, { id: `job:no:${a.id}`, title: ctx.t('wn_no') }] };
  }
  const j = (await myJobs(ctx.phone))[0];
  if (!j) return undefined;
  return { kind: 'text', text: j.status === 'assigned' ? ctx.t('wn_job', { ...label(ctx, j), customer: j.customer ?? '', phone: '+' + j.seeker.replace(/^(\d{2})(\d{5})(\d+)$/, '$1 $2 $3') }) : ctx.t('av_already', label(ctx, j)) };
}

const saysAvailable = async (ctx: Ctx): Promise<boolean> => {
  const text = ctx.text.trim();
  if (/[?？]/.test(text) || text.split(/\s+/).length > 10) return false;
  // a bare yes or no counts only when that is what we just asked them
  const bare = SAYS_YES.test(text) || SAYS_NO.test(text);
  const eta = bare || CANT.test(text) ? undefined : onlyTime(text) ? readEta(text) : undefined;
  const yes = AVAIL.test(text) || SAYS_YES.test(text) || !!eta, no = BUSY.test(text) || SAYS_NO.test(text);
  if (!yes && !no) return false;
  const alerts = await waitingAlerts(ctx.phone);
  if (!alerts.length && AVAIL.test(text)) { // said once more: already noted, and never read as "cannot come"
    const j = (await myJobs(ctx.phone))[0];
    if (!j) { // the customer cancelled or chose someone while they typed: say so, never "what do you need help with?"
      if (!(await askedLately(ctx.phone))) return false;
      await ctx.reply({ kind: 'text', text: ctx.t('av_closed') });
      return true;
    }
    await ctx.reply({ kind: 'text', text: ctx.t(j.status === 'assigned' ? 'av_already_chosen' : 'av_already', label(ctx, j)) });
    return true;
  }
  if (!alerts.length || (eta && !AVAIL.test(text) && (await myJobs(ctx.phone)).length)) return false; // a time alone is for the job they have already
  if (bare && !/\bYES\b|\bavailable\b|take (it|this)|ஆம்|தயார/i.test(String((await lastOut(ctx.phone))?.text ?? ''))) return false;
  if (alerts.length > 1) {
    await ctx.reply({ kind: 'buttons', text: ctx.t(yes ? 'av_which' : 'av_which_no'), buttons: alerts.map((a) => ({
      id: `job:${yes ? 'avail' : 'no'}:${a.id}`, title: [...`${ctx.lang === 'ta' ? a.cat_ta : a.cat_en} ${a.area ?? ''}`.trim()].slice(0, 20).join('') })) });
    return true;
  }
  await respond(alerts[0]!.id, ctx.phone, yes ? 'available' : 'declined', !!eta);
  const j = eta ? (await myJobs(ctx.phone)).find((x) => x.alert_id === alerts[0]!.id) : undefined;
  if (j && eta) await tellEta(ctx, j, eta);
  return true;
};
registerSureText(saysAvailable, 4);

const DONE = /^(?:(?:the|my|all|ok|okay)\s+)*(?:work|job|velai)\s+(?:is\s+|has been\s+)?(?:finished|done|completed?|over|mudinj\w*|mudichi\w*)(?:\s+(?:sir|madam|now|here|there))*[\s.!]*$|^வேலை\s*முடி\S*[\s.!]*$/i;
registerSureText(async (ctx) => {
  if (!DONE.test(ctx.text.trim()) || !(await myJobs(ctx.phone)).some((j) => j.status === 'assigned') || (await openMatches(ctx.phone)).length) return false;
  await ctx.reply(ctx.t('wd_thanks'));
  return true;
}, 9);

const DAY_WORDS = /\b(tomorrow|tmrw|morning|afternoon|evening|night|naalaiku?|kaalai|maalai|(sun|mon|tues|wednes|thurs|fri|satur)day|\d{1,2}([:.]\d\d)?\s*(am|pm|mani|o'?clock)?)\b/gi;
const TIME_TA = /நாளைக்கு|நாளை|இன்றைக்கு|இன்று|காலை|மதியம்|மாலை|இரவு|மணிக்குள்|மணிக்கு|மணி|வருவேன்|வருகிறேன்|வர்றேன்|வர முடியும்/g;
/** Nothing but a time in the words; "plumber tomorrow 10am" from a worker is a need of their own. */
const onlyTime = (text: string): boolean => text.replace(SPAN, ' ').replace(FILLER, ' ').replace(DAY_WORDS, ' ').replace(TIME_TA, ' ').replace(/[^\p{L}\p{M}]+/gu, ' ').trim().split(' ').filter(Boolean).length <= 1;
const saysWhen = async (ctx: Ctx): Promise<boolean> => {
  const text = ctx.text.trim();
  if (/[?？]/.test(text) || text.split(/\s+/).length > 9 || CANT.test(text)) return false;
  const lateBy = LATE_BY.test(text) && onlyTime(text);
  if (lateBy || LATE_ONLY.test(text)) {
    const mine = (await myJobs(ctx.phone)).filter((j) => j.status === 'assigned'), j = mine[0];
    if (j) {
      const later = lateBy ? laterThan(j.eta, text) : undefined;
      await (later ? tellEta(ctx, j, later) : askWhen(ctx, j));
      return true;
    }
  }
  const way = ON_WAY.test(text);
  // just asked, or just told "we have told the customer: 5 pm" and now they correct it
  const asked = !way && ((await shownChoices(ctx.phone)).some((m) => m.options.some((o) => o.id.startsWith('eta:'))) || String((await lastOut(ctx.phone))?.text ?? '').startsWith(ctx.t('eta_thanks').slice(0, 25)));
  const bare = asked && /^\W*\d/.test(text) ? bareEta(text) : undefined;
  const eta = way ? undefined : bare ?? readEta(text);
  if (!way && !eta) {
    // a time we cannot use ("this evening", said at 10 pm): asked again, never guessed
    const j = asked && text.search(DAY_WORDS) >= 0 && onlyTime(text) ? (await myJobs(ctx.phone))[0] : undefined;
    if (j) await askWhen(ctx, j);
    return !!j;
  }
  if (!way && !bare && !onlyTime(text)) return false;
  const jobs = await myJobs(ctx.phone);
  if (!jobs.length || (await keywordUnderstander.understand(text))) return false;
  // the job talked about last: the one they were just asked about, or just chosen for
  const latest = [...jobs].sort((a, b) => new Date(b.touched_at).getTime() - new Date(a.touched_at).getTime())[0]!;
  if (eta) { await tellEta(ctx, latest, eta); return true; }
  return offer(ctx, 'worker_on_way', text);
};
registerSureText(saysWhen, 10);
/** Said while writing to our team (members/support.ts): a job they took still comes first. */
export const jobWords = async (ctx: Ctx): Promise<boolean> => (await saysAvailable(ctx)) || (await saysCannot(ctx)) || (await saysWhen(ctx));
registerAction({
  name: 'worker_on_way', about: 'Members: they are on the way to a job, or have reached it.', needs: 'text', hidden: true,
  plan: async (ctx, _value, picked) => {
    const mine = (await myJobs(ctx.phone)).filter((j) => j.status === 'assigned');
    if (picked) return mine.some((j) => String(j.request_id) === picked) ? { arg: picked } : null;
    if (mine.length < 2) return mine[0] ? { arg: String(mine[0].request_id) } : null;
    return { arg: '', question: ctx.t('way_which'), which: mine.map((j) => jobRow(ctx, j)) };
  },
  run: async (ctx, arg, value) => {
    const j = (await myJobs(ctx.phone)).find((x) => String(x.request_id) === arg && x.status === 'assigned');
    if (!j) return ctx.reply(ctx.t('job_closed'));
    await send(j.seeker, { kind: 'text', text: t(j.lang, /reached|arrived|vandhuten|வந்துவிட்டேன்/i.test(value) ? 'way_here' : 'way_coming', { name: j.me }) }, { aboutRef: j.my_ref });
    await ctx.reply({ kind: 'text', text: ctx.t('way_told') });
  },
});
