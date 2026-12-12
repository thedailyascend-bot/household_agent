// A customer says in their own words what went wrong with the person they were matched with ("he did not
// come", "not picking the phone", "charged double"). No lists and no "which one?": the match is their latest
// one not yet answered for, the reason is read from the words (plain rules first; otherwise the one capped AI
// call that already runs names it). It is recorded exactly as the Report button would, the customer hears
// sorry in plain words, and is asked, in text, whether to find someone else ("yes" starts it).
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import type { TextKey } from '../i18n.js';
import { askInText, PROBE, registerAction, requestById, requestLike, reqVars, type LastRequest } from '../conversation/actions.js';
import { openRequestOf } from '../services/engine.js';
import { fileReport, signal } from './reports.js';
import { REASONS, RULES } from './rules.js';

const DAY = 86400_000;

/** Reasons read from words, most serious first (a theft also "did not finish" is a theft). */
const WORDS: Array<[string, RegExp]> = [
  ['harassment', /\b(harass\w*|threat\w*|touched me|misbehav\w* with (me|my)|unsafe|scared|molest\w*|stalk\w*)\b/],
  ['theft', /\b(stole|stolen|steal\w*|theft|thief|missing (money|cash|phone|gold|jewel\w*|watch))\b|திருட/],
  ['fraud', /\b(fraud|cheat\w*|scam\w*|fake)\b|ஏமாற்/],
  ['advance_payment', /\b(advance|paid (him |her |them )?(in )?advance|asked (for )?(money|payment) (first|before))\b|முன்பணம்/],
  ['no_show', /\b(not|never|didn'?t|did not|doesn'?t|does not|hasn'?t|has not|haven'?t|won'?t|no)\b.{0,30}\b(come|came|coming|turn(ed)? up|show(ed)? up|arrive\w*|contact\w*|call(ed|ing)?|respond\w*|repl(y|ied|ying)|pick\w*|answer\w*|attend\w*|atting|atend\w*)\b|\bnot lift\w* (the )?(phone|call)|\b(no show|no-show|not reachable|unreachable|switched off|phone (is )?off|not picking|nobody came|no one came)\b|varala|varalai|varavillai|edukkala|edukala|வரவில்லை|வரல|எடுக்கவில்லை|எடுக்கல/],
  ['overcharged', /\b(over ?charg\w*|too (much|costly|expensive)|charged? (me )?(more|extra|double|too)|extra (money|charge)|more money|asked (for )?(more|extra|double))\b|அதிக (கட்டணம்|பணம்)/],
  ['unfinished', /\b(not (finish|complet)\w*|didn'?t (finish|complete)|half (done|work|finished)|incomplete|left (the )?(work|job|it) (half|incomplete|unfinished))\b|முடிக்கவில்லை|முடிக்கல/],
  ['late', /\b(late|kept (me )?waiting|very slow|hours late)\b|லேட்|தாமதம்/],
  ['rude', /\b(rude|shout\w*|scold\w*|abus\w*|disrespect\w*|bad behaviou?r|misbehav\w*|arrogant)\b|மரியாதை/],
  ['untidy', /\b(mess(ed|y)?|dirty|untidy|didn'?t clean|not clean\w*)\b|அசுத்தம்/],
];
export function reasonFrom(text: string): string | undefined {
  const t = ` ${text.toLowerCase()} `;
  return WORDS.find(([, re]) => re.test(t))?.[0];
}
const ABOUT_PERSON = /\b(he|she|they|him|her|them|his|nobody|no one|anyone|someone|phone|call|calls|avar|avaru|avan|aalu)\b|\b(the|that|your|this) (guy|man|person|worker|plumber|electrician|carpenter|painter|mechanic|technician|shop|shopkeeper)\b|அவர்|அவன்|போன்|யாரும்/;
/** Asking for something new ("water not coming, need plumber") is a request, not a complaint. */
const NEW_NEED = /\b(need|needed|want|wanted|required|require|venum|venam|vendum|looking for|send (a|an|me))\b|வேண்டும்/;
const CODES = new Set(['no_show', ...Object.keys(REASONS)]);

/** Their latest match not yet answered for (no outcome, not reported), within the report window. */
async function latestMatch(phone: string): Promise<(LastRequest & { name: string }) | undefined> {
  const db = await getDb();
  const row = (await db.query<{ id: number; name: string }>(
    `select q.id, coalesce(m.business_name, m.full_name) as name from requests q join members m on m.id = q.assigned_member_id
     where q.seeker_phone = $1 and q.status = 'assigned' and q.assigned_at > $2 and q.outcome is null
       and not exists (select 1 from reports x where x.request_id = q.id and x.reporter_phone = $1)
     order by q.assigned_at desc limit 1`, [phone, new Date(clock.now().getTime() - RULES.reportDays * DAY)])).rows[0];
  if (!row) return undefined;
  const r = await requestById(phone, Number(row.id));
  return r && { ...r, name: row.name };
}

registerAction({
  name: 'complain',
  needs: 'text',
  about: 'They say what went wrong with the worker or shop they were matched with (did not come, not answering the phone, late, rude, overcharged, did not finish, theft...). Recorded at once, with a sorry; never show them lists. Value: one of no_show, late, rude, untidy, overcharged, unfinished, theft, harassment, fraud, advance_payment, other.',
  // their words name a problem with a person ("water not coming" is a new need, not a complaint), and only
  // when they have a match to be about (else other rules go on)
  rule: (t) => !!reasonFrom(t) && ABOUT_PERSON.test(` ${t} `) && !NEW_NEED.test(t),
  order: 15,
  plan: async (ctx, value) => {
    const r = await latestMatch(ctx.phone);
    if (!r) return null;
    if (value === PROBE) return { arg: '' };
    return { arg: String(r.id) }; // done at once: telling us is the customer's own decision
  },
  run: async (ctx, arg, value) => {
    const r = await latestMatch(ctx.phone);
    if (!r || String(r.id) !== arg) return;
    const v = value.trim().toLowerCase();
    const reason = CODES.has(v) ? v : reasonFrom(value) ?? reasonFrom(ctx.text) ?? 'other';
    const db = await getDb();
    const now = clock.now();
    if (reason === 'no_show') {
      await db.query("update requests set outcome = 'no_show', outcome_at = $2 where id = $1 and outcome is null", [r.id, now]);
      await signal('no_show', r.assigned_member_id ? Number(r.assigned_member_id) : null, {}, r.id);
    }
    const out = await fileReport(r.id, ctx.phone, reason, reason === 'no_show' ? 'followup' : 'report_button');
    if (out.kind === 'ok' && reason !== 'no_show') {
      await db.query('update requests set outcome = coalesce(outcome, $3), outcome_at = coalesce(outcome_at, $2) where id = $1',
        [r.id, now, reason === 'unfinished' ? 'problem' : 'completed']);
    }
    const vars = { ...reqVars(ctx, r), name: r.name, reason: ctx.t(`rep_${reason}` as TextKey).toLowerCase() };
    const said: TextKey = out.kind === 'duplicate' ? 'cmp_already'
      : out.kind !== 'ok' ? 'cmp_noted'
      : out.level === 'critical' ? 'cmp_critical'
      : reason === 'no_show' ? 'cmp_noshow' : reason === 'other' ? 'cmp_other' : 'cmp_noted';
    const sorry = ctx.t(said, vars);
    // someone else for the same need and place, if nothing is open now
    if (r.module === 'service' && !(await openRequestOf(ctx.phone))) {
      return askInText(ctx, 'find_another', String(r.id), '', `${sorry}\n\n${ctx.t('cmp_offer', vars)}`);
    }
    await ctx.reply(sorry);
  },
});

// "Yes" to "Shall I find another carpenter?": the same need and place, without the person reported.
registerAction({
  name: 'find_another',
  about: 'After a problem with the person they were matched with: ask others nearby for the same need and place.',
  plan: async (ctx) => {
    if (await openRequestOf(ctx.phone)) return null;
    const db = await getDb();
    const r = (await db.query<{ id: number }>(
      `select q.id from requests q where q.seeker_phone = $1 and q.status = 'assigned'
         and exists (select 1 from reports x where x.request_id = q.id and x.reporter_phone = $1) order by q.assigned_at desc limit 1`, [ctx.phone])).rows[0];
    return r ? { arg: String(r.id) } : null;
  },
  run: async (ctx, arg) => {
    const r = await requestById(ctx.phone, Number(arg));
    if (r) await requestLike(ctx, r);
  },
});
