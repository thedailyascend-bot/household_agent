// "I don't want him", "someone else please", "I don't need it any more", said after the chat matched them with a
// person (or while one is waiting to be chosen). No reason is asked and nothing is held against that person:
// the customer taps "Find someone else" or "Just cancel", the person is told, and they are not asked again for
// this customer for a week (services/engine.ts: CHANGED_PERSON).
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { CANCEL, doNow, lastRequest, openRequest, overRequestLimit, registerAction, requestLike, reqVars, setBookingNamed, type LastRequest } from '../conversation/actions.js';
import { registerSureText, type Ctx } from '../conversation/router.js';
import { lastOut, NO, registerTypedTap, shownChoices, YES } from '../conversation/typedTap.js';
import { dropForAnother, midSentence, othersNear } from '../services/engine.js';
import { findPlace } from '../services/places.js';
import { oneLine, tradesIn } from '../services/understand.js';
import { reasonFrom } from './complain.js';
import { openMatches, pointsAt, whichMatch, whichOptions, type Match } from './matches.js';

const WHO = String.raw`(him|her|them|he|she|(this|that) (one|guy|man|lady|person|worker|plumber|electrician|carpenter|painter|mechanic|technician|shop))`;
const NOT_WANTED = new RegExp(String.raw`\b(do ?n[o']?t|don'?t|dont|didn'?t|did not|no longer|not) (want|need|like|prefer|interested in|happy with|ok with|okay with)\b.*\b${WHO}\b|\bnot ${WHO}\b|\b(change|replace|reject|remove|cancel|avoid) ${WHO}\b`);
export const ANOTHER = /\b(someone|somebody|anyone|anybody|some one) else\b|\b(another|other|different|change( the)?|replace( the)?) (one|guy|man|person|worker|plumber|electrician|carpenter|painter|mechanic|technician|shop)\b|\b(vera|vere|veru) (aal|aalu|oruthar|oruthan|plumber|electrician|carpenter|painter|mechanic|kadai)\b|\b(avar|ivar|avan|ivan|avaru|ivaru)\b.*\b(vendam|vendaam|venam|venaam)\b|வேறு (ஆள்|ஒருவர்|பிளம்பர்|எலக்ட்ரீஷியன்|கடை)|வேற ஆள்|(அவர்|இவர்|அவன்|இவன்).*வேண்டாம்/;

/** Who it is about: the person waiting to be chosen, or a booking; several when their words do not say which. */
async function about(ctx: Ctx, picked?: string): Promise<{ one?: Named; many?: Match[] }> {
  const open = await openRequest(ctx.phone);
  const all = await openMatches(ctx.phone);
  const db = await getDb();
  const waiting = open?.status === 'offered' ? (await db.query<{ name: string }>(
    `select coalesce(m.business_name, m.full_name) as name from alerts a join members m on m.id = a.member_id
     where a.request_id = $1 and a.response = 'available' order by a.id`, [open.id])).rows : [];
  const offered: Named | undefined = open && waiting.length ? { ...open, name: waiting.map((r) => r.name).join(', ') } : undefined;
  if (picked) return { one: offered && String(offered.id) === picked ? offered : all.find((m) => String(m.id) === picked) };
  if (!open) return whichMatch(ctx.text, all);
  // someone is waiting to be chosen, or still being looked for: that is what they mean, unless they name a booking
  if (await namesBooking(ctx, open)) return whichMatch(ctx.text, all);
  return { one: offered };
}
type Named = LastRequest & { name: string };

/** "cancel the plumber" while an electrician is being looked for: the words name a booking, not the open request. */
async function namesBooking(ctx: Ctx, open: LastRequest): Promise<boolean> {
  const db = await getDb();
  const slug = (await db.query<{ slug: string }>('select slug from categories where id = $1', [open.category_id])).rows[0]?.slug ?? '';
  return pointsAt(ctx.text, await openMatches(ctx.phone)).length > 0 && !pointsAt(ctx.text, [{ name: '', slug, module: open.module }]).length;
}
setBookingNamed(namesBooking);

registerAction({
  name: 'change_person',
  about: 'They do not want the person or shop they were given ("I don\'t want him", "someone else", "another plumber") and say nothing went wrong: offers to find someone else or just cancel.',
  // a problem they name ("don't want him, he is rude") is a complaint; a new area is a new request
  rule: (t) => (NOT_WANTED.test(t) || ANOTHER.test(t)) && !reasonFrom(t) && !findPlace(t),
  order: 14,
  plan: async (ctx, _v, picked) => {
    const w = await about(ctx, picked);
    if (w.many) return { arg: '', question: ctx.t('which_change'), which: whichOptions(ctx, w.many) };
    return w.one ? { arg: String(w.one.id) } : null;
  },
  run: async (ctx, arg) => {
    const r = (await about(ctx, arg)).one;
    if (!r) return;
    await askChange(ctx, r, await othersNear(Number(r.id)));
  },
});
const askChange = (ctx: Ctx, r: Named, others: boolean) => ctx.reply({ kind: 'buttons', text: ctx.t(others ? 'chg_q' : 'chg_q_none', { ...reqVars(ctx, r), name: r.name }), buttons: [
  ...(others ? [{ id: `act:yes:change_person_go:${r.id}`, title: ctx.t('chg_btn_other') }] : []),
  { id: `act:yes:cancel_match:${r.id}`, title: ctx.t('chg_btn_cancel') },
  { id: 'act:no', title: ctx.t('chg_btn_keep') },
] });

// "no i need some other person" just after "Just cancel" (seen live: the chat started over, with those words as the job):
// is it the same kind of worker again, or something else? Nobody is asked before they say.
const SOMEONE = /\b(need|want|send|find|get|give|arrange|venum)\b.{0,20}\b(someone|somebody|(some|new|any) ?(person|one|body|guy|worker))\b( (now|please|pls|sir|madam|fast|urgent(ly)?))*\W*$/i;
const LATELY_MS = 2 * 86400_000;
registerAction({
  name: 'another_person',
  about: 'Their last request was cancelled or nobody came, and now they want another person without saying which kind: asks if it is the same kind again or something else.',
  rule: (t) => (ANOTHER.test(t) || SOMEONE.test(t)) && !reasonFrom(t) && !findPlace(t) && !tradesIn(t).length,
  order: 15, // after change_person: someone booked or waiting comes first
  plan: async (ctx) => {
    if (await openRequest(ctx.phone)) return null;
    const r = await lastRequest(ctx.phone);
    if (!r || !['cancelled', 'unanswered'].includes(r.status)) return null;
    const at = (await (await getDb()).query<{ at: Date }>('select updated_at as at from requests where id = $1', [r.id])).rows[0]?.at;
    return at && clock.now().getTime() - new Date(at).getTime() < LATELY_MS ? { arg: String(r.id) } : null;
  },
  run: async (ctx, arg) => {
    const r = await lastRequest(ctx.phone);
    if (!r || String(r.id) !== arg) return;
    const v = reqVars(ctx, r), what = r.module === 'shop' && r.description ? oneLine(r.description, 50) : midSentence(v.category);
    const yes = ctx.t('same_btn_yes', { category: v.category });
    await ctx.setState('clarify', 'need', { text: '' });
    await ctx.reply({ kind: 'buttons', text: ctx.t(r.module === 'shop' ? 'same_q_shop' : 'same_q', { ...v, what }), buttons: [
      { id: `act:yes:repeat_request:${r.id}`, title: [...yes].length > 20 ? [...yes].slice(0, 19).join('') + '…' : yes }, { id: 'clr:new', title: ctx.t('clr_btn_new') }] });
  },
});
/** That question answered in words: "yes", "no". */
registerTypedTap(async (ctx) => {
  if (ctx.state.flow !== 'clarify') return null;
  const shown = (await shownChoices(ctx.phone))[0]?.options ?? [], same = shown.find((o) => o.id.startsWith('act:yes:repeat_request:')), other = shown.find((o) => o.id === 'clr:new');
  if (!same || !other) return null;
  return YES.test(ctx.text.trim()) || /^\W*(yes )?(the )?same\b.{0,12}$/i.test(ctx.text) ? same : NO.test(ctx.text.trim()) ? other : null;
});

// The two taps. Not offered in the AI's list on their own words: change_person comes first and asks.
registerAction({
  name: 'change_person_go',
  about: 'Find someone else instead of the person they were given, at once.',
  hidden: true,
  plan: async (ctx, _v, picked) => { const r = (await about(ctx, picked)).one; return r ? { arg: String(r.id) } : null; },
  run: async (ctx, arg) => {
    const r = (await about(ctx, arg)).one;
    if (!r) return;
    // nobody else near: the person they have is never dropped for no one
    if (!(await othersNear(Number(r.id)))) return askChange(ctx, r, false);
    if (await overRequestLimit(ctx)) return;
    if (!(await dropForAnother(Number(arg), ctx.phone))) return;
    if (r.status === 'assigned') await ctx.reply(ctx.t('chg_going', { name: r.name }));
    await requestLike(ctx, r);
  },
});

// "yes pls fast", "ok do it", "aama seekiram" under [Find someone else]: that is what they say yes to. A plain "ok"
// or "fast" alone may only mean "okay, I will call": then nobody is dropped (small talk or the AI answers it).
const YES_WORDS = new Set('yes yeah yep yup ya yah s haan aama aamaa aam ama sure do ahead find arrange venum pannunga podunga ஆமா ஆமாம் ஆம் வேணும் பண்ணுங்க செய்யுங்கள் தேடுங்கள் தேடுங்க'.split(' '));
const WITH_YES = new Set('ok okay okey sari seri seringa saringa fine it that go please pls plz fast quick quickly soon now right immediately asap urgent urgently seekiram sikiram sir madam anna akka bro pa someone somebody another other else one person vera aal சரி சீக்கிரம் உடனே வேறு ஒருவர் ஒருவரை'.split(' '));
registerSureText(async (ctx) => {
  const said = ctx.text.toLowerCase().replace(/[^\p{L}\p{M}\p{N} ]+/gu, ' ').split(/\s+/).filter(Boolean);
  if (!said.length || said.length > 8 || !said.some((w) => YES_WORDS.has(w)) || !said.every((w) => YES_WORDS.has(w) || WITH_YES.has(w))) return false;
  const buttons: { id: string }[] = (await lastOut(ctx.phone))?.buttons ?? [];
  const to = buttons.map((b) => /^act:yes:(change_person(?:_go)?):(\d+)$/.exec(b.id)).find(Boolean);
  if (!to || !buttons.some((b) => b.id.startsWith('rep:'))) return false;
  return doNow(ctx, to[1]!, to[2]!);
}, 1);

registerAction({
  name: 'cancel_match',
  about: 'They no longer need the person or shop they were matched with: cancel it and tell that person.',
  rule: (t) => CANCEL.test(t) || /\b(no need|not needed|cancel)\b|\bvendam\b|வேண்டாம்/.test(t),
  order: 42, // after cancel_request: an open request is the one they mean
  plan: async (ctx, _v, picked) => {
    const w = await about(ctx, picked);
    if (w.many) return { arg: '', question: ctx.t('which_cancel'), which: whichOptions(ctx, w.many) };
    const r = w.one;
    // "cancel" in words a week later is not about an old match
    if (!r || clock.now().getTime() - new Date(r.assigned_at ?? clock.now()).getTime() > 3 * 86400_000) return null;
    return { arg: String(r.id), question: ctx.t('chg_cancel_q', { ...reqVars(ctx, r), name: r.name }) };
  },
  run: async (ctx, arg) => {
    const r = (await about(ctx, arg)).one;
    if (r && (await dropForAnother(Number(arg), ctx.phone))) await ctx.reply(ctx.t('chg_cancelled', { name: r.name }));
  },
});
