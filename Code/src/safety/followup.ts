// The behaviour gate (PDF p4, gate 2): 24 hours after every referral the customer is asked how it went
// (went well -> stars; a problem -> what; nobody came -> no-show). Plus an always-available
// "Report a problem" button and REPORT command, and APPEAL for members. Only the matched customer
// can answer, once per request (first answer wins), within the time limits in rules.ts.
import { openMatches, whichMatch, whichOptions, type Match } from './matches.js';
import { clock } from '../clock.js';
import { remember } from '../memory.js';
import { praise } from '../members/praise.js';
import { smallTalkOf } from '../conversation/smallTalk.js';
import { norm, registerChoice, registerCommand, registerFlow, skippable, type Ctx } from '../conversation/router.js';
import { getDb } from '../db/index.js';
import type { TextKey } from '../i18n.js';
import { send } from '../messaging/outbox.js';
import { templateMessage } from '../messaging/templates.js';
import { registerFollowup } from '../services/engine.js';
import { answerAppeal, fileAppeal, fileReport, setAppealNote, signal } from './reports.js';
import { REASON_ORDER, RULES } from './rules.js';
import { registerAction } from '../conversation/actions.js';
import { registerTypedTap, shownChoices } from '../conversation/typedTap.js';

const DAY = 86400_000;

/** The member's shown name for this request (shop name for shops). */
async function memberName(requestId: number): Promise<{ name: string; category: string } | undefined> {
  const db = await getDb();
  return (await db.query<any>(
    `select coalesce(m.business_name, m.full_name) as name, c.name_en as category
     from requests q join members m on m.id = q.assigned_member_id join categories c on c.id = q.category_id where q.id = $1`, [requestId])).rows[0];
}

registerFollowup('service', async (r) => {
  const db = await getDb();
  const lang = (await db.query<any>('select lang from contacts where phone = $1', [r.seeker_phone])).rows[0]?.lang ?? 'en';
  const who = await memberName(r.id);
  return send(r.seeker_phone, templateMessage('service_followup', lang, [who?.name ?? '-', who?.category ?? '-'],
    [`fu:ok:${r.id}`, `fu:prob:${r.id}`, `fu:noshow:${r.id}`]), { unasked: true });
});

/** Claims the outcome for the matched customer, first answer only, within the answer window. */
async function claimOutcome(requestId: number, phone: string, outcome: 'completed' | 'problem' | 'no_show'): Promise<boolean> {
  const db = await getDb();
  const now = clock.now();
  const r = (await db.query(
    `update requests set outcome = $3, outcome_at = $4 where id = $1 and seeker_phone = $2 and status = 'assigned' and outcome is null
       and assigned_at > $5 returning id`, [requestId, phone, outcome, now, new Date(now.getTime() - RULES.answerDays * DAY)])).rows;
  if (r.length === 1 && outcome === 'completed') await praise(requestId, 'confirmed');
  return r.length === 1;
}

async function askStars(ctx: Ctx, requestId: number): Promise<void> {
  const who = await memberName(requestId);
  await ctx.reply({ kind: 'list', text: ctx.t('fu_ask_stars', { name: who?.name ?? '' }), buttonLabel: ctx.t('menu_button'), sections: [{
    rows: [5, 4, 3, 2, 1].map((n) => ({ id: `fu:rate:${requestId}:${n}`, title: `${'★'.repeat(n)}${'☆'.repeat(5 - n)}` })),
  }] });
}

// "5", "4 stars", "five": the stars they were just asked for
const STARS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };
registerTypedTap(async (ctx) => {
  const m = /^\W*(?:give |gave |i give |i'?ll give )?([1-5]|one|two|three|four|five)\s*(?:stars?|\/\s*5|out of (?:5|five))?\W*$/i.exec(ctx.text) ?? /^\s*((?:⭐|★){1,5})\uFE0F?\s*$/u.exec(ctx.text);
  if (!m) return null;
  const n = STARS[m[1]!.toLowerCase()] ?? (Number(m[1]) || [...m[1]!].filter((c) => c === '⭐' || c === '★').length);
  const o = (await shownChoices(ctx.phone)).flatMap((x) => x.options).find((x) => new RegExp(`^fu:rate:\\d+:${n}$`).test(x.id));
  return o ?? null;
});

async function askReason(ctx: Ctx, requestId: number): Promise<void> {
  await ctx.reply({ kind: 'list', text: ctx.t('rep_ask'), buttonLabel: ctx.t('menu_button'), sections: [{
    rows: REASON_ORDER.map((code) => ({ id: `rep:${requestId}:${code}`, title: ctx.t(`rep_${code}` as TextKey) })),
  }] });
}

registerChoice('fu:', async (ctx, id) => {
  const [, action, raw, value] = id.split(':');
  const requestId = Number(raw);
  if (!Number.isInteger(requestId)) return;
  const db = await getDb();
  if (action === 'ok') {
    if (await claimOutcome(requestId, ctx.phone, 'completed')) return askStars(ctx, requestId);
    return ctx.reply(ctx.t('fu_closed'));
  }
  if (action === 'prob') {
    // The outcome is set when they choose what went wrong (only "did not finish" counts as not finished).
    const mine = (await db.query(
      `select 1 from requests where id = $1 and seeker_phone = $2 and status = 'assigned' and outcome is null and assigned_at > $3`,
      [requestId, ctx.phone, new Date(clock.now().getTime() - RULES.answerDays * DAY)])).rows.length;
    if (mine) return askReason(ctx, requestId);
    return ctx.reply(ctx.t('fu_closed'));
  }
  if (action === 'noshow') {
    if (!(await claimOutcome(requestId, ctx.phone, 'no_show'))) return ctx.reply(ctx.t('fu_closed'));
    const m = (await db.query<{ assigned_member_id: number }>('select assigned_member_id from requests where id = $1', [requestId])).rows[0];
    await signal('no_show', m ? Number(m.assigned_member_id) : null, {}, requestId);
    await fileReport(requestId, ctx.phone, 'no_show', 'followup');
    return ctx.reply(ctx.t('fu_noshow_thanks'));
  }
  if (action === 'rate') {
    const stars = Number(value);
    if (!(stars >= 1 && stars <= 5)) return;
    // Only after "went well" (or a shop that had the item), only once, only the matched customer.
    const ok = (await db.query(
      `update requests set rating = $3, rated_at = $4 where id = $1 and seeker_phone = $2 and outcome = 'completed' and rating is null returning id`,
      [requestId, ctx.phone, stars, clock.now()])).rows.length;
    if (ok) {
      const w = (await db.query<any>('select r.module, coalesce(c.name_en, r.module) as what from requests r left join categories c on c.id = r.category_id where r.id = $1', [requestId])).rows[0];
      await praise(requestId, 'rated', stars);
      await remember(ctx.phone, `They gave ${stars} star${stars === 1 ? '' : 's'} to the ${w?.module === 'shop' ? 'shop' : String(w?.what ?? 'worker').toLowerCase()} they were matched with.`);
    }
    return ctx.reply(ctx.t(ok ? 'fu_rated' : 'fu_closed'));
  }
});

// Reasons chosen from the list (after "Had a problem", or from the Report button / REPORT command).
registerChoice('rep:', async (ctx, id) => {
  const [, raw, code] = id.split(':');
  const requestId = Number(raw);
  if (!Number.isInteger(requestId)) return;
  if (code === 'start') return askReason(ctx, requestId);
  const r = await fileReport(requestId, ctx.phone, code, 'report_button');
  if (r.kind === 'duplicate') return ctx.reply(ctx.t('rep_duplicate'));
  if (r.kind === 'too_late') return ctx.reply(ctx.t('rep_too_late'));
  if (r.kind !== 'ok') return ctx.reply(ctx.t('fu_closed'));
  // Reliability counts only real failures: "did not finish" is a failed job; late, rude, untidy or
  // overcharged jobs were finished (the report's points and strikes already cover them).
  const db = await getDb();
  await db.query("update requests set outcome = coalesce(outcome, $3), outcome_at = coalesce(outcome_at, $2) where id = $1",
    [requestId, clock.now(), code === 'unfinished' ? 'problem' : 'completed']);
  const key: TextKey = r.level === 'critical' ? 'rep_thanks_critical' : r.status === 'open' ? 'rep_thanks_review' : 'rep_thanks';
  return ctx.reply(ctx.t(key));
});

// REPORT anytime: choose one of your matches from the last 30 days.
registerCommand((text) => ['report', 'report a problem', 'புகார்'].includes(norm(text)), async (ctx) => {
  const db = await getDb();
  const rows = (await db.query<any>(
    `select q.id, c.name_en as category, coalesce(m.business_name, m.full_name) as name, q.assigned_at
     from requests q join categories c on c.id = q.category_id join members m on m.id = q.assigned_member_id
     where q.seeker_phone = $1 and q.status = 'assigned' and q.assigned_at > $2 order by q.assigned_at desc limit 10`,
    [ctx.phone, new Date(clock.now().getTime() - RULES.reportDays * DAY)])).rows;
  // Brokers who got this customer's property lead can be reported too.
  const brokers = (await db.query<any>(
    `select l.id as lead_id, m.id as member_id, coalesce(m.business_name, m.full_name) as name, l.created_at as assigned_at
     from leads l join lead_recipients x on x.lead_id = l.id join members m on m.id = x.member_id
     where l.seeker_phone = $1 and x.delivery = 'sent' and l.created_at > $2 order by l.created_at desc, m.id limit 10`,
    [ctx.phone, new Date(clock.now().getTime() - RULES.reportDays * DAY)])).rows;
  if (!rows.length && !brokers.length) return ctx.reply(ctx.t('rep_none'));
  const day = (d: Date) => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
  const all = [
    ...rows.map((r) => ({ at: new Date(r.assigned_at).getTime(), row: { id: `rep:${r.id}:start`, title: [...`${r.name}`].slice(0, 24).join(''), description: `${r.category} · ${day(r.assigned_at)}` } })),
    ...brokers.map((b) => ({ at: new Date(b.assigned_at).getTime(), row: { id: `lr:${b.lead_id}:${b.member_id}:start`, title: [...`${b.name}`].slice(0, 24).join(''), description: `${ctx.t('role_broker')} · ${day(b.assigned_at)}` } })),
  ].sort((a, b) => b.at - a.at).slice(0, 10);
  // List rows need different titles: the same name twice becomes "Ravi (2)".
  const seen = new Map<string, number>();
  const rowsOut = all.map(({ row }) => {
    const n = (seen.get(row.title) ?? 0) + 1;
    seen.set(row.title, n);
    return n === 1 ? row : { ...row, title: `${[...row.title].slice(0, 19).join('')} (${n})` };
  });
  await ctx.reply({ kind: 'list', text: ctx.t('rep_which'), buttonLabel: ctx.t('menu_button'), sections: [{ rows: rowsOut }] });
});

// APPEAL: one tap on a notice, or typed. A person answers within 48 hours.
async function appeal(ctx: Ctx): Promise<void> {
  const a = await fileAppeal(ctx.phone);
  if (a.kind === 'nothing') return ctx.reply(ctx.t('appeal_nothing'));
  if (a.kind === 'already') return ctx.reply(ctx.t('appeal_already'));
  await ctx.setState('appeal', 'note', { appealId: a.id });
  await ctx.reply(skippable(ctx, ctx.t('appeal_filed')));
}
registerChoice('appeal:start', appeal);
registerCommand((text) => ['appeal', 'மேல்முறையீடு'].includes(norm(text)), appeal);
// The team asked something about an appeal: "Reply" (or simply their next message) is the answer.
registerChoice('apq:', async (ctx, id) => {
  const appealId = Number(id.split(':')[1]);
  if (!Number.isInteger(appealId)) return;
  await ctx.setState('appeal', 'answer', { appealId });
  await ctx.reply(ctx.t('appeal_answer_type'));
});
registerFlow('appeal', {
  start: appeal,
  handle: async (ctx) => {
    const text = ctx.inbound.kind === 'text' ? ctx.inbound.text.trim() : '';
    const appealId = Number(ctx.state.data.appealId);
    if (ctx.state.step === 'answer') {
      if (!text) return ctx.reply(ctx.t('appeal_answer_type'));
      await ctx.clearState();
      return ctx.reply(ctx.t(appealId && (await answerAppeal(appealId, ctx.phone, text)) ? 'appeal_answer_noted' : 'appeal_nothing'));
    }
    await ctx.clearState();
    if (text && text !== '-' && appealId) await setAppealNote(appealId, text);
    await ctx.reply(ctx.t('appeal_noted'));
  },
});

// ---- "yeah i got the items", "work is done", "he came and fixed it": the latest match went well, in their words.
// Recorded like the Went well / Yes, they had it buttons, then the stars. Plain rules; the guide may also pick it.
const WENT_WELL = /\b(got (the |my |all (the )?)?(items?|things|stuff|it|them|everything|materials?|order|parts?)|received (the |my )?(items?|it|them|order|parts?)|(work|job|repair|fixing|it) (is |was |got )?(done|finished|completed|over|fixed)|came and (finished|fixed|repaired|completed|did)|(he|she|they) (finished|fixed|did it|did the work)|all good|working (fine|now|well)|fixed (it|now)|had (it|the items?)|it went well|went well)\b|kidaich|kedach|mudinj|கிடைத்தது|கிடைச்சுது|முடிந்தது|முடிஞ்சுது/;
const NOT = /\b(not|never|didn'?t|did not|no|but|wasn'?t|isn'?t)\b|இல்லை|இல்ல/;
/** Bookings they can still say "it went well" about. */
const doneable = async (phone: string): Promise<Match[]> => {
  const db = await getDb();
  const answered = new Set((await db.query<{ id: number }>('select id from requests where seeker_phone = $1 and stock_feedback is not null', [phone])).rows.map((x) => Number(x.id)));
  const since = clock.now().getTime() - RULES.answerDays * DAY;
  return (await openMatches(phone)).filter((m) => !answered.has(m.id) && new Date(m.assigned_at ?? 0).getTime() > since);
};
/** "he came", "plumber reached": they are there, which is not yet "it went well". */
const ARRIVED = /^\W*(?:(?:yes|yeah|ok|okay|sir|madam|now|just)\W+)*(?:he|she|they|(?:the )?(?:plumber|electrician|carpenter|painter|mechanic|worker|person|guy))(?: (?:has|have|is|just|now))* (?:came|come|arrived|reached|here)(?: (?:now|home|sir|madam|just now|thanks|ok))*\W*$|^\W*(?:\S+ )?(?:vandh?utt?aa?r\w*|vanthutt?aa?r\w*|வந்துட்டார\S*|வந்துவிட்டார்)\W*$/iu;
registerAction({
  name: 'has_arrived',
  about: 'The worker they booked has come to their home (the work is not done yet).',
  rule: (t) => ARRIVED.test(t) && !NOT.test(t),
  order: 17,
  plan: async (ctx, _v, picked) => {
    const mine = (await doneable(ctx.phone)).filter((m) => m.module === 'service');
    const w = whichMatch(ctx.text, mine, picked);
    const r = w.one ?? mine[0]; // nothing is changed by this, so the newest will do
    return r ? { arg: String(r.id) } : null;
  },
  run: async (ctx, arg) => {
    const r = (await doneable(ctx.phone)).find((m) => String(m.id) === arg);
    if (r) await ctx.reply(ctx.t('arrived_ok', { name: r.name }));
  },
});
registerAction({
  name: 'went_well',
  about: 'They say their latest match went well (got the items, the work is done, the worker came and fixed it). Recorded, then they rate it.',
  rule: (t) => WENT_WELL.test(` ${t} `) && !NOT.test(t),
  order: 16,
  plan: async (ctx, _v, picked) => {
    if (smallTalkOf(ctx.text)) return null; // a plain "thanks" is not news that it went well (seen after "he is not coming")
    const w = whichMatch(ctx.text, await doneable(ctx.phone), picked);
    if (w.many) return { arg: '', question: ctx.t('which_done'), which: whichOptions(ctx, w.many) };
    return w.one ? { arg: String(w.one.id) } : null; // done at once: it is their own news
  },
  run: async (ctx, arg) => {
    const r = (await doneable(ctx.phone)).find((m) => String(m.id) === arg);
    if (!r) return;
    if (r.module === 'shop') {
      const db = await getDb();
      const now = clock.now();
      const ok = (await db.query(
        `update requests set stock_feedback = 'had_it', outcome = 'completed', outcome_at = $3 where id = $1 and seeker_phone = $2 and stock_feedback is null and outcome is null returning id`,
        [r.id, ctx.phone, now])).rows.length;
      if (!ok) return;
      await praise(r.id, 'confirmed');
      return ctx.reply({ kind: 'list', text: ctx.t('fu_ask_stars_shop'), buttonLabel: ctx.t('menu_button'), sections: [{
        rows: [5, 4, 3, 2, 1].map((n) => ({ id: `fu:rate:${r.id}:${n}`, title: `${'★'.repeat(n)}${'☆'.repeat(5 - n)}` })),
      }] });
    }
    if (await claimOutcome(r.id, ctx.phone, 'completed')) return askStars(ctx, r.id);
  },
});
