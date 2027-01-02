// A customer says in their own words what went wrong with the person they were matched with ("he did not
// come", "not picking the phone", "charged double"). The person is the one named by name or trade (asked when it
// is not clear: safety/matches.ts), and the reason is read from the words. A complaint can cost someone their work,
// so it is always asked first, with their name: "Shall I record that Ravi did not come?". On yes it is recorded
// exactly as the Report button would, and the customer is asked whether to find someone else ("yes" starts it).
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import type { TextKey } from '../i18n.js';
import { registerSureText } from '../conversation/router.js';
import { askInText, offer, PROBE, registerAction, requestById, requestLike, reqVars } from '../conversation/actions.js';
import { openRequestOf } from '../services/engine.js';
import { raiseTeamAlert } from '../ops/teamAlerts.js';
import { complaintMatches, named, openMatches, whichMatch, whichOptions } from './matches.js';
import { fileReport, signal } from './reports.js';
import { REASONS, RULES } from './rules.js';

// "No response", "not receiving calls", typed fast on a phone: "resonpone", "rosponce", "revice", "recieve", "replay".
const RESP = String.raw`(?:r[eoi]s\w{0,3}p\w{0,2}n(?!sib)\w*|repon[sc]\w*|repl(?:y|ys|ies|ied|ying|ay\w*)|ans+w?e?r\w*)`;
const RECV = String.raw`(?:rec[ei]*v\w*|rev[ei]+c\w*|res[ei]+v\w*)`;
const CALLS = String.raw`(?:phone|fone|mobile|cal+s?|msgs?|mes+ages?|whatsapp)`;
const NOT = String.raw`(?:not|never|no|nt|didn'?t|doesn'?t|hasn'?t|haven'?t|isn'?t|aren'?t|won'?t)`;
const NO_REPLY = new RegExp([
  String.raw`\b${NOT}\b.{0,30}\b${RESP}`,
  String.raw`\b${NOT}\b.{0,20}\b${RECV}.{0,25}\b${CALLS}\b`,
  String.raw`\b${CALLS}\b.{0,20}\b${NOT}\b.{0,10}\b(?:${RECV}|connect\w*|going|reach\w*)`,
  String.raw`\b${NOT} pi(?:c|k|ck)\w{0,3} (?:up )?(?:the |my |our |any )?${CALLS}\b`,
  String.raw`\b(?:can'?t|cannot|can not|couldn'?t|could not|unable to|not able to) (?:reach|contact) (?:him|her|them|the)\b`,
  String.raw`\b(?:${RESP}|pathil) ?(?:ye|e|um)? (?:illa\w*|ila|varala\w*)\b|\bedukka ?m[aā]\w+`,
  'பதில் (?:இல்லை|இல்ல|வரல)|பதிலளிக்க|எடுக்க மாட்ட',
].join('|'));
/** The customer missed the worker's call: nothing the worker did wrong. */
const I_MISSED = /\b(i|we)\b.{0,12}\b(not|n'?t|didn'?t|couldn'?t)\b.{0,12}\b\w+ (up )?(his|her|their) (phone ?)?calls?\b/g;
/** The whole message is "no response" / "still not replying": about the person they have, though nobody is named. */
const NO_REPLY_ONLY = new RegExp(String.raw`^\W*(?:(?:still|but|there|is|was|sir|madam|hello|hi|till now|i|we|am|are|got|getting|have) )*${NOT} (?:(?:any|even|a|single|one|proper|get|got|getting|giving|give|given|yet) )*${RESP}(?: (?:yet|still|till now|until now|from|side|sir|madam|at all|also|so far|today|now|please))*\W*$`);

/** Reasons read from words, most serious first (a theft also "did not finish" is a theft). */
const WORDS: Array<[string, RegExp]> = [
  ['harassment', /\b(harass\w*|threat\w*|touched me|misbehav\w* with (me|my)|unsafe|scared|molest\w*|stalk\w*)\b/],
  ['theft', /\b(stole|stolen|steal\w*|theft|thief|missing (money|cash|phone|gold|jewel\w*|watch))\b|திருட/],
  ['fraud', /\b(fraud|cheat\w*|scam\w*|fake)\b|ஏமாற்/],
  ['advance_payment', /\b(advance|paid (him |her |them )?(in )?advance|asked (for )?(money|payment) (first|before))\b|முன்பணம்/],
  ['no_show', /\b(not|never|didn'?t|did not|doesn'?t|does not|hasn'?t|has not|haven'?t|won'?t|no)\b.{0,30}\b(come|came|coming|turn(ed)? up|show(ed)? up|arrive\w*|contact\w*|call(ed|ing)?|respond\w*|repl(y|ied|ying)|pick\w*|answer\w*|attend\w*|atting|atend\w*)\b|\bnot lift\w* (the )?(phone|call)|\b(no show|no-show|not reachable|unreachable|switched off|phone (is )?off|not picking|nobody came|no one came)\b|varala|varalai|varavillai|edukkala|edukala|வரவில்லை|வரல|எடுக்கவில்லை|எடுக்கல/],
  ['overcharged', /\b(over ?charg\w*|too (much|costly|expensive)|charged? (me )?(more|extra|double|too)|extra (money|charge)|(asked|asking|took|charged|wants?|demand\w*) (me )?(for )?(rs\.? ?)?\d+ (rs |rupees )?(extra|more)|more money|asked (for )?(more|extra|double))\b|அதிக (கட்டணம்|பணம்)/],
  ['unfinished', /\b(not (finish|complet)\w*|didn'?t (finish|complete)|half (done|work|finished)|incomplete|left (the )?(work|job|it) (half|incomplete|unfinished))\b|முடிக்கவில்லை|முடிக்கல/],
  ['late', /\b(late|kept (me )?waiting|very slow|hours late)\b|லேட்|தாமதம்/],
  ['rude', /\b(rude|shout\w*|scold\w*|abus\w*|disrespect\w*|bad behaviou?r|misbehav\w*|arrogant)\b|மரியாதை/],
  ['untidy', /\b(mess(ed|y)?|dirty|untidy|didn'?t clean|not clean\w*)\b|அசுத்தம்/],
  ['other', /\b(he|she|they|worker|plumber|electrician|carpenter|painter|mechanic|guy|person)\b.{0,12}\b(broke|broken|damaged|spoil\w*|spoilt|scratched|cracked|ruined)\b|உடைச்சு|உடைத்து/],
];
export function reasonFrom(text: string): string | undefined {
  const t = ` ${text.toLowerCase().replace(/’/g, "'")} `
    // praise with a "not" in it is not a complaint: "he was not rude", "never late", "did not ask extra money"
    .replace(NOT_BAD, ' ').replace(I_MISSED, ' ').replace(/\bnot (a |that )?bad\b/g, ' ').replace(/\bno (problems?|issues?|complaints?|need)( at all)?( with (him|her|them))?\b/g, ' ');
  const found = WORDS.find(([, re]) => re.test(t))?.[0];
  // a more serious word in the same message wins; the misspelt "no reply" comes before "late", "rude"...
  if ((!found || !BEFORE_NO_SHOW.has(found)) && NO_REPLY.test(t)) return 'no_show';
  return found;
}
const BEFORE_NO_SHOW = new Set(['harassment', 'theft', 'fraud', 'advance_payment']);
/** A "not" right before a bad word: the bad thing did not happen. */
const NOT_BAD = /\b(not|never|no|wasn'?t|isn'?t|didn'?t|did not|does not|doesn'?t|without( any)?|nothing( was)?)\s+((even|at all|very|too|so|a bit|any|come|came|coming|ask(ed|ing)?|charg(e|ed|ing)|take|took|demand(ed)?|for|me|be|been|make|made|leave|left)\s+){0,3}(rude|late|dirty|mess|messy|untidy|arrogant|fraud|cheat\w*|scam\w*|fake|thief|steal\w*|stole|stolen|theft|threat\w*|harass\w*|shout\w*|scold\w*|abus\w*|misbehav\w*|over ?charg\w*|extra( (money|charge))?|more money|too much|(in )?advance|double|expensive|costly)\b/g;
export const ABOUT_PERSON = /\b(he|she|they|him|her|them|his|nobody|no one|anyone|someone|phone|call|calls|avar|avaru|avan|aalu)\b|\b(the|that|your|this) (guy|man|person|shop|shopkeeper)\b|\b(worker|plumber|electrician|carpenter|painter|mechanic|technician)\b|அவர்|அவன்|போன்|யாரும்/;
/** Asking for something new ("water not coming, need plumber") is a request, not a complaint. */
export const NEW_NEED = /\b(need|needed|want|wanted|required|require|venum|venam|vendum|looking for|send (a|an|me))\b|வேண்டும்/;
/** Asking us, not telling us: "is it ok?", "is 800 fair", "sariya?". */
const ASKING = /[?？]\s*$|\bwhat (to|can i|should i|shall i|do i) ?(do)?\b|\benna (pann?a\w*|seiya\w*)\b|என்ன (செய்ய|பண்ண)|\b(is|was) (it|this|that|he|she|\d+)\b.*\b(ok|okay|fair|normal|right|correct|reasonable|too much|costly)\b|\b(sariya|correct ?ah|ok ?va|normal ?ah)\b|சரியா|நியாயமா/i;
const ASKING_LATE = /\bwhat (to|can i|should i|shall i) ?(do)?\b|\benna (pann?a\w*|seiya\w*)\b|என்ன (செய்ய|பண்ண)/i;
const CODES = new Set(['no_show', ...Object.keys(REASONS)]);

registerAction({
  name: 'complain',
  needs: 'text',
  about: 'They say what went wrong with the worker or shop they were matched with (did not come, not answering the phone, late, rude, overcharged, did not finish, theft...). They are asked yes or no first; never show them lists. Value: one of no_show, late, rude, untidy, overcharged, unfinished, theft, harassment, fraud, advance_payment, other.',
  // their words name a problem with a person ("water not coming" is a new need, not a complaint), and only
  // when they have a match to be about (else other rules go on)
  // "he is late, what to do?" is a question about the booking (safety/status.ts), not a complaint yet
  rule: (t) => !!reasonFrom(t) && !(reasonFrom(t) === 'late' && ASKING_LATE.test(t)) && (ABOUT_PERSON.test(` ${t} `) || NO_REPLY_ONLY.test(t)) && !NEW_NEED.test(t.replace(/\b(do not|don'?t|no longer) (want|need)\b/g, '')), // "I don't want him" is not a new need
  order: 15,
  plan: async (ctx, value, picked) => {
    const all = await complaintMatches(ctx.phone, ctx.text);
    if (!all.length) return null;
    if (value === PROBE) return { arg: '' };
    if (picked) return [...all, ...(await openMatches(ctx.phone, true))].some((m) => String(m.id) === picked) ? { arg: picked } : null;
    // "no response" while others are still being asked is about that request, not about someone they had before
    if (NO_REPLY_ONLY.test(ctx.text.toLowerCase().replace(/’/g, "'")) && (await openRequestOf(ctx.phone))) return null;
    const v = value.trim().toLowerCase();
    // their own words first: they say more than a one-word reason
    const reason = reasonFrom(ctx.text) ?? (CODES.has(v) ? v : reasonFrom(value));
    const w = whichMatch(ctx.text, all);
    if (w.many) return { arg: '', question: ctx.t('cmp_which'), which: whichOptions(ctx, w.many), value: reason ?? 'other' };
    if (!w.one) return null;
    const vars = { ...reqVars(ctx, w.one), name: w.one.name, reason: ctx.t(`rep_${reason ?? 'other'}` as TextKey).toLowerCase() };
    // a question ("he asked 800 for a tap, is it ok?") or no clear problem: they may only be asking
    const question = !reason || reason === 'other' || ASKING.test(ctx.text) ? ctx.t('cmp_ask_first', vars)
      : reason === 'no_show' ? ctx.t('cmp_ask_noshow', vars)
      : REASONS[reason] === 'critical' ? ctx.t('cmp_ask_critical', vars) : ctx.t('cmp_ask', vars);
    return { arg: String(w.one.id), question, value: reason ?? 'other' };
  },
  run: async (ctx, arg, value) => {
    const r = [...(await openMatches(ctx.phone)), ...(await openMatches(ctx.phone, true))].find((m) => String(m.id) === arg);
    if (!r) return;
    const v = value.trim().toLowerCase();
    const reason = CODES.has(v) ? v : reasonFrom(value) ?? reasonFrom(ctx.text) ?? 'other';
    const db = await getDb();
    const now = clock.now();
    const live = r.status === 'assigned'; // one already swapped for another person was closed then: only the complaint is recorded
    if (reason === 'no_show' && live) {
      await db.query("update requests set outcome = 'no_show', outcome_at = $2 where id = $1 and outcome is null", [r.id, now]);
      await signal('no_show', r.assigned_member_id ? Number(r.assigned_member_id) : null, {}, r.id);
    }
    const out = await fileReport(r.id, ctx.phone, reason, reason === 'no_show' ? 'followup' : 'report_button');
    if (out.kind === 'ok' && reason !== 'no_show' && live) {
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
    if (r.module === 'service' && r.status === 'assigned' && !(await openRequestOf(ctx.phone))) { // already swapped: they have someone
      return askInText(ctx, 'find_another', String(r.id), '', `${sorry}\n\n${ctx.t('cmp_offer', vars)}`);
    }
    await ctx.reply(sorry);
  },
});

// "Yes" to "Shall I find another carpenter?": the same need and place, without the person reported.
registerAction({
  name: 'find_another',
  about: 'After a problem with the person they were matched with: ask others nearby for the same need and place.',
  plan: async (ctx, _v, picked) => {
    if (await openRequestOf(ctx.phone)) return null;
    if (picked) return (await requestById(ctx.phone, Number(picked))) ? { arg: picked } : null;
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

// "I lied about him", "that complaint was a mistake": told to the team, who decide. The chat cannot undo it itself.
const TAKE_BACK = /\b(mistake|mistaken|lied|lying|not true|false|wrong(ly)?|by accident|accidentally)\b.*\b(complain\w*|report\w*|about (him|her|them))\b|\b(complain\w*|report\w*)\b.*\b(mistake|mistaken|lied|not true|false|wrong(ly)?|by accident|accidentally)\b|\b(take back|withdraw|undo|remove|cancel|delete) (the |my |that )?(complaint|report)\b|\bi lied\b/;
registerAction({
  name: 'take_back_complaint',
  about: 'They say a complaint they made was a mistake or not true, and want it taken back: our team is told.',
  rule: (t) => TAKE_BACK.test(t),
  order: 13,
  plan: async (ctx, _v, picked) => {
    const db = await getDb();
    const r = (await db.query<{ id: number; name: string }>(
      `select x.id, coalesce(m.business_name, m.full_name) as name from reports x join members m on m.id = x.member_id
       where x.reporter_phone = $1 and x.status <> 'dismissed' and x.created_at > $2 ${picked ? 'and x.id = $3' : ''} order by x.id desc limit 1`,
      [ctx.phone, new Date(clock.now().getTime() - RULES.reportDays * 86400_000), ...(picked ? [Number(picked)] : [])])).rows[0];
    return r ? { arg: String(r.id), question: ctx.t('cmp_back_q', { name: r.name }) } : null;
  },
  run: async (ctx, arg) => {
    const db = await getDb();
    const r = (await db.query<{ id: number }>(
      `update reports set review_note = 'The customer says this was a mistake' where id = $1 and reporter_phone = $2 and status <> 'dismissed' returning id`,
      [Number(arg), ctx.phone])).rows[0];
    if (r) await raiseTeamAlert('taken_back', `taken_back:${r.id}`, 'A customer took back a complaint', `Report ${r.id}: see Safety, All reports, and dismiss it if you agree`);
    await ctx.reply(ctx.t(r ? 'cmp_back_done' : 'act_expired'));
  },
});

// "Ravi was very rude to my mother": the name says who, so it is about that booking even with the AI off.
registerSureText(async (ctx) => {
  // only "no response": the AI took it for the customer having nothing to say ("no problem, take your time")
  if (NO_REPLY_ONLY.test(ctx.text.toLowerCase().replace(/’/g, "'"))) return offer(ctx, 'complain', 'no_show');
  if (!reasonFrom(ctx.text) || NEW_NEED.test(ctx.text) || ASKING.test(ctx.text)) return false;
  const all = await complaintMatches(ctx.phone, ctx.text);
  return all.some((m) => named(ctx.text, m.name)) && offer(ctx, 'complain', ctx.text);
}, 50);
