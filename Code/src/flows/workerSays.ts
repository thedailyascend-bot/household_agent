// What a worker says about a job they took: "I can't come", "30 minutes", "will be late", "on the way". The
// customer is told at once, so nobody waits at home for a person who is not coming.
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { t, type Lang } from '../i18n.js';
import { registerChoice, registerSureText, type Ctx } from '../conversation/router.js';
import { offer, PROBE, registerAction, requestById, requestLike } from '../conversation/actions.js';
import { send } from '../messaging/outbox.js';
import { raiseTeamAlert } from '../ops/teamAlerts.js';
import { releaseJob, runRound } from '../services/engine.js';
import { keywordUnderstander } from '../services/understand.js';
import { readWhen } from '../services/when.js';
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
const FILLER = /\b(i|we|will|ill|i'll|can|be|there|reach|come|coming|within|in|by|about|around|after|at|only|sir|madam|ok|okay|yes|late|vandhuduven|varen|varren|vandhu|kulla|la|more|take|it|takes|need|today|the|to|am|minimum|max|maximum|approximately|approx)\b/gi;

const clockLabel = (at: Date) => {
  const l = new Date(at.getTime() + IST), h = l.getUTCHours();
  return `${h % 12 || 12}:${String(l.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
};
/** The time a worker says they can reach, as a clock time that stays right when read later; or undefined. */
export function readEta(text: string, now = clock.now()): string | undefined {
  const s = SPAN.exec(text.toLowerCase());
  if (s) {
    const n = Number(s[2] ?? s[1]) || NUM[s[1]!] || 0, hours = /^(h|mani|மணி)/.test(s[3]!);
    const mins = Math.round(n * (hours ? 60 : 1));
    if (mins < 5 || mins > 12 * 60) return undefined;
    return clockLabel(new Date(Math.ceil((now.getTime() + mins * 60_000) / 300_000) * 300_000)); // to the next 5 minutes
  }
  return readWhen(text, now)?.label;
}
const ON_WAY = /^\W*(i am |i'?m |im )?(on (the|my) way|started|reached|arrived|coming now|leaving now|vandhutu iruk\w*|vandhuten|kilambit\w*|வந்துட்டு இருக்\S*|வந்துவிட்டேன்|கிளம்பி\S*)\W*(sir|madam)?\W*$/i;

async function tellEta(ctx: Ctx, j: MyJob, eta: string): Promise<void> {
  await (await getDb()).query('update alerts set eta = $2 where id = $1', [j.alert_id, eta.slice(0, 60)]);
  await ctx.reply(ctx.t('eta_thanks', { eta, ...label(ctx, j) }));
  const text = t(j.lang, 'act_st_eta', { name: j.me, eta });
  // not chosen yet: the time comes with the button to choose
  await send(j.seeker, j.status === 'offered' ? { kind: 'buttons', text, buttons: [{ id: `job:pick:${j.alert_id}`, title: t(j.lang, 'btn_choose') }] } : { kind: 'text', text }, { aboutRef: j.my_ref });
}

registerChoice('eta:', async (ctx, id) => {
  const [, alertId, code] = id.split(':');
  const j = (await myJobs(ctx.phone)).find((x) => String(x.alert_id) === alertId);
  if (!j) return ctx.reply(ctx.t('job_closed'));
  const words: Record<string, string> = { h1: '1 hour', h2: '2 hours', h3: '3 hours', eve: 'evening', tmrw: 'tomorrow morning' };
  const eta = words[code!] && readEta(words[code!]!);
  if (eta) await tellEta(ctx, j, eta);
});

const saysWhen = async (ctx: Ctx): Promise<boolean> => {
  const text = ctx.text.trim();
  if (/[?？]/.test(text) || text.split(/\s+/).length > 9 || CANT.test(text)) return false;
  const way = ON_WAY.test(text), eta = way ? undefined : readEta(text);
  if (!way && !eta) return false;
  // "plumber tomorrow 10am" from a worker is a need of their own
  const rest = text.replace(SPAN, ' ').replace(FILLER, ' ').replace(/\b(tomorrow|tmrw|morning|afternoon|evening|night|naalaiku?|kaalai|maalai|(sun|mon|tues|wednes|thurs|fri|satur)day|\d{1,2}([:.]\d\d)?\s*(am|pm|mani|o'?clock)?)\b/gi, ' ').replace(/[^\p{L}]+/gu, ' ').trim();
  if (!way && rest.split(' ').filter(Boolean).length > 1) return false;
  const jobs = await myJobs(ctx.phone);
  if (!jobs.length || (await keywordUnderstander.understand(text))) return false;
  // the job talked about last: the one they were just asked about, or just chosen for
  const latest = [...jobs].sort((a, b) => new Date(b.touched_at).getTime() - new Date(a.touched_at).getTime())[0]!;
  if (eta) { await tellEta(ctx, latest, eta); return true; }
  return offer(ctx, 'worker_on_way', text);
};
registerSureText(saysWhen, 10);
/** Said while writing to our team (members/support.ts): a job they took still comes first. */
export const jobWords = async (ctx: Ctx): Promise<boolean> => (await saysCannot(ctx)) || (await saysWhen(ctx));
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
    await ctx.reply(ctx.t('way_told'));
  },
});
