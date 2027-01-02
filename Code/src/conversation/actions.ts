// Things the agent can do for a person when they ask in their own words ("can you request again",
// "cancel it", "any update?", "change area to Padi", "tamil la pesu"). Plain word rules are tried first (no
// AI); otherwise the AI guide, in the one capped call it already makes, may name one of these (and the
// place, time or text it needs). Anything that changes something is asked as a Yes / No first; looking
// things up or opening a menu is done at once. Each action checks again, at the tap, that it still applies.
// Feature modules add their own actions with registerAction (waitlist, duty, weekly, property alerts...).
import { getDb } from '../db/index.js';
import type { TextKey } from '../i18n.js';
import { cancelOpen, createRequest, isSettled, openRequestOf } from '../services/engine.js';
import { oneLine, type Module, type Urgency } from '../services/understand.js';
import { REQUESTS_PER_DAY, requestsToday } from '../ops/flood.js';
import { notOffered } from '../services/understand.js';
import { NO, YES } from './typedTap.js';
import { registerChoice, registerFlow, route, runCommand, setActionHub, startTyped, type Ctx } from './router.js';

/** One of several things it could be about ("Ravi Kumar", Plumber). */
export interface Which { arg: string; title: string; about: string }
/** What would be done: arg identifies it (checked again at the tap); question = ask first, else done at once.
 *  which: the question is "which one?", with these to choose from. value: kept for the tap instead of their words. */
export interface Plan { arg: string; question?: string; which?: Which[]; value?: string }
export interface Action {
  name: string;
  /** For the AI: what it does, in one line (and what value it needs, if any). */
  about: string;
  /** It needs a value from the message: a place, a time, or free text (a question, details, a name). */
  needs?: 'place' | 'time' | 'text';
  /** Plain words that ask for it, matched without the AI (lower-case text). */
  rule?: (text: string) => boolean;
  /** null: not possible for this person now (or the value is missing / not understood). */
  /** picked: the arg of the button they tapped (or said yes to): that one, never another. */
  plan(ctx: Ctx, value: string, picked?: string): Promise<Plan | null>;
  run(ctx: Ctx, arg: string, value: string): Promise<void>;
  /** Rules are tried in this order (lower first); default 50. */
  order?: number;
  /** Only behind a button: not listed for the AI. */
  hidden?: boolean;
}

const ACTIONS: Action[] = [];
const byName = new Map<string, Action>();
export function registerAction(a: Action): void {
  ACTIONS.push(a);
  ACTIONS.sort((x, y) => (x.order ?? 50) - (y.order ?? 50));
  byName.set(a.name, a);
}

// ---------------------------------------------------------------- shared helpers
export interface LastRequest {
  id: number; module: Module; category_id: number; description: string | null; urgency: Urgency; status: string;
  location_name: string | null; lat: number; lng: number; name_en: string; name_ta: string; assigned_member_id: number | null;
  preferred_time: Date | null; preferred_label: string | null; photo: string | null; assigned_at: Date | null; address_note: string | null;
}
const REQ_COLS = `r.id, r.assigned_at, r.module, r.category_id, r.description, r.urgency, r.status, r.location_name, r.assigned_member_id,
  r.preferred_time, r.preferred_label, r.photo, r.address_note, ST_Y(r.location::geometry) as lat, ST_X(r.location::geometry) as lng, c.name_en, c.name_ta`;
export async function lastRequest(phone: string): Promise<LastRequest | undefined> {
  const db = await getDb();
  return (await db.query<LastRequest>(
    `select ${REQ_COLS} from requests r join categories c on c.id = r.category_id where r.seeker_phone = $1 order by r.id desc limit 1`, [phone])).rows[0];
}
export async function requestById(phone: string, id: number): Promise<LastRequest | undefined> {
  const db = await getDb();
  return (await db.query<LastRequest>(
    `select ${REQ_COLS} from requests r join categories c on c.id = r.category_id where r.seeker_phone = $1 and r.id = $2`, [phone, id])).rows[0];
}
/** The open request (still asking, or someone free), with its details. */
export async function openRequest(phone: string): Promise<LastRequest | undefined> {
  const open = await openRequestOf(phone);
  return open ? requestById(phone, Number(open.id)) : undefined;
}
export const reqVars = (ctx: Ctx, r: LastRequest) => ({
  category: ctx.lang === 'ta' ? r.name_ta : r.name_en,
  what: r.description ? oneLine(r.description, 60) : ctx.lang === 'ta' ? r.name_ta : r.name_en,
  area: r.location_name || (ctx.lang === 'ta' ? 'உங்கள் இடம்' : 'your place'),
});
/** Over today's request limit: says so and returns true. */
export async function overRequestLimit(ctx: Ctx): Promise<boolean> {
  if ((await requestsToday(ctx.phone)) < REQUESTS_PER_DAY) return false;
  await ctx.reply(ctx.t('too_many_requests', { n: REQUESTS_PER_DAY }));
  return true;
}
/** Starts a new request like an old one, with changes. */
export async function requestLike(ctx: Ctx, r: LastRequest, change: Partial<{ lat: number; lng: number; locationName: string; preferredMemberId: number }> = {}): Promise<void> {
  if (await overRequestLimit(ctx)) return;
  await ctx.clearState();
  const { existing } = await createRequest({
    module: r.module, seekerPhone: ctx.phone, categoryId: Number(r.category_id), description: r.description ?? '', urgency: r.urgency,
    lat: change.lat ?? Number(r.lat), lng: change.lng ?? Number(r.lng), locationName: change.locationName ?? r.location_name ?? undefined,
    preferredMemberId: change.preferredMemberId, photo: r.photo ?? undefined, addressNote: r.address_note ?? undefined,
    preferredTime: r.preferred_time && new Date(r.preferred_time) > new Date() ? new Date(r.preferred_time) : undefined,
    preferredLabel: r.preferred_time && new Date(r.preferred_time) > new Date() ? r.preferred_label ?? undefined : undefined,
  });
  if (existing) await ctx.reply(ctx.t('svc_already_open'));
}

// ---------------------------------------------------------------- requests
const AGAIN = /\b(request|ask|search|try|send|post|look|find|check|alert|message)(ing|ed|s)?\b.*\b(again|once more|one more time|another time)\b|^(again|retry|try again|repeat|resend|re-?request|re-?send|ask again|search again)\b|marupadi|marubadi|thirumba|innoru (thadava|thadavai|murai)|மறுபடி|மீண்டும்|திரும்ப/;
/** "i fixed it myself no need", "my husband repaired it", "no need now": asked first, like every cancel. */
const SOLVED = /^\W*(?:(?:ippo|ippa|ok|sari|sir|இப்போ|இப்போது) )*(?:vendam|vendaam|venaam|வேண்டாம்)(?: (?:sir|madam|ippo|thanks|nandri|நன்றி))*\W*$|\b(?:found|got|arranged) (?:some ?one|some ?body|another (?:person|guy|man|one|plumber|electrician|worker)|other person)(?: else| already| nearby| myself| now| sir| madam| thanks)*\W*$|\b(fixed|repaired|solved|sorted|managed)\b.{0,12}\b(it|that|this|myself|ourselves|himself|already)\b|\b(got|is|was|been) (fixed|repaired|solved|sorted)\b|\b(no need|not needed|not required|no longer (needed|required))( now| any ?more| sir| madam| thanks| thank you)*\W*$|\bsari (aa?yi(du)?chu|pannitt?(en|om))\b/i;
const NOT_SOLVED = /\b(not|never|isn'?t|wasn'?t|didn'?t|can|could|want|need|get|please|pls|should|to be) (\w+ ){0,3}(fixed|repaired|solved|sorted)\b|[?？]/i;
export const CANCEL = /\b(cancel|stop)\b.*\b(request|search|searching|looking|it|this|that|order|booking)\b|\b(do not|don'?t|no) (need|want)\b.*\b(any ?more|now|it|that)\b|ரத்து/;
const STATUS = /\b(status|any updates?|update on|what happened|where is my|how (long|much time)( more)?( will| is| does)?( it| he| she| they)?( be| take| come| to come| reach| wait)?(?=\W*$)|(evlo|evalavu|evvalavu) (neram|nerum|time)|where (is|r|are) (he|she|him|they|the (plumber|electrician|carpenter|painter|mechanic|worker|person|guy))|where'?s (he|she|my|the (plumber|electrician|carpenter|painter|mechanic|worker))|when (will|is) (he|she|they|the \w+) (come|coming|reach|arriv)\w*|(he|she|they|worker|\w+) (is|are) (still )?late\b.{0,12}\bwhat (to|can i|should i|shall i)|did anyone|has anyone|anyone (free|coming|available|replied)|is (someone|anyone) coming)\b|enna aachu|ennachu|என்ன ஆச்சு/;

registerAction({
  name: 'repeat_request',
  about: 'Ask nearby people again for their last request that nobody answered or that was cancelled (same need, same place).',
  rule: (t) => AGAIN.test(t),
  plan: async (ctx) => {
    if (await openRequestOf(ctx.phone)) return null;
    const r = await lastRequest(ctx.phone);
    if (!r || !['unanswered', 'cancelled'].includes(r.status)) return null;
    // "try again" says it outright; anything less clear is asked
    return { arg: String(r.id), ...(/^\W*((ok|yes|please|pls|just)\s+)*(try|ask|search|request|check|look|send)( it| them)? (again|once more)( now| please| pls)?\W*$|^\W*(again|retry|repeat|resend)\W*$/i.test(ctx.text) && ctx.inbound.kind === 'text' ? {} : { question: ctx.t('act_repeat_q', reqVars(ctx, r)) }) };
  },
  run: async (ctx, arg) => {
    const r = await lastRequest(ctx.phone);
    if (r && String(r.id) === arg) await requestLike(ctx, r);
  },
});

/** Do their words name a booking they already have, and not this open request? (safety/changePerson.ts) */
let bookingNamed: ((ctx: Ctx, open: LastRequest) => Promise<boolean>) | undefined;
export function setBookingNamed(f: typeof bookingNamed): void { bookingNamed = f; }

registerAction({
  name: 'cancel_request',
  about: 'Cancel their open request (people nearby stop being asked).',
  rule: (t) => CANCEL.test(t) || (SOLVED.test(t) && !NOT_SOLVED.test(t)),
  order: 40,
  plan: async (ctx, _v, picked) => {
    const r = await openRequest(ctx.phone);
    if (!r) return null;
    // "cancel the plumber" while an electrician is being looked for: they mean the booking, not this search
    if (!picked && bookingNamed && (await bookingNamed(ctx, r))) return null;
    return { arg: String(r.id), question: ctx.t('act_cancel_q', reqVars(ctx, r)) };
  },
  run: async (ctx, arg) => {
    const open = await openRequestOf(ctx.phone);
    if (!open || String(open.id) !== arg) return;
    await ctx.reply(ctx.t((await cancelOpen(ctx.phone)) ? 'svc_cancelled' : 'svc_nothing_to_cancel'));
    await isSettled(ctx.phone);
  },
});

export const isStatusQuestion = (t: string) => STATUS.test(t); // the answer itself: safety/status.ts

// ---------------------------------------------------------------- language, menus, commands
const TAMIL = /\b(talk|speak|reply|write|chat|message|pesu|pesunga|sollu|sollunga)\b.*\btamil\b|\btamil\s*(la|le|il|lae)\b|தமிழில்/;
const ENGLISH = /\b(talk|speak|reply|write|chat|message|pesu|pesunga|sollu|sollunga)\b.*\benglish\b|\benglish\s*(la|le|il|lae)\b|ஆங்கிலத்தில்/;
for (const lang of ['ta', 'en'] as const) registerAction({
  name: lang === 'ta' ? 'language_tamil' : 'language_english',
  about: lang === 'ta' ? 'Reply in Tamil from now on.' : 'Reply in English from now on.',
  rule: (t) => (lang === 'ta' ? TAMIL : ENGLISH).test(t),
  // "only a Tamil speaking person" is about the worker, not about this chat
  plan: async (ctx) => (ctx.lang === lang || /\b(person|worker|plumber|electrician|carpenter|painter|mechanic|technician|someone|guy|aal)\b/i.test(ctx.text) ? null : { arg: '' }),
  run: async (ctx) => { await runCommand(ctx, lang === 'ta' ? 'tamil' : 'english'); },
});

const flow = (name: string, flowName: string, about: string): Action => ({
  name, about, order: 90, plan: async () => ({ arg: '' }), run: (ctx) => ctx.startFlow(flowName),
});
// The same as typing the command word: each command already asks before anything final (DELETE MY DATA).
export const commandAction = (name: string, word: string, about: string, applies?: (ctx: Ctx) => Promise<boolean>): Action => ({
  name, about, order: 90, plan: async (ctx) => (!applies || (await applies(ctx)) ? { arg: '' } : null), run: async (ctx) => { await runCommand(ctx, word); },
});
// "Find an item" / "Find a worker" with what they already typed: the list or job is kept, never asked again
const startWith = (name: string, only: 'service' | 'shop', about: string): Action => ({
  name, about, needs: 'text', order: 90, plan: async () => ({ arg: '' }),
  run: async (ctx, _arg, value) => {
    const said = value.trim(), none = notOffered(said) ?? notOffered(ctx.text);
    if (none) return ctx.reply(ctx.t('svc_not_offered', { thing: none })); // "a lady cook": said plainly, not a list to choose from
    if (said.length >= 12 && (await startTyped(ctx, said, only))) return;
    await ctx.startFlow(only);
  },
});
for (const a of [
  startWith('find_worker', 'service', 'Start finding a worker. Value: the job in their words, if they said one.'),
  startWith('find_item', 'shop', 'Start asking nearby shops. Value: every item they listed, in their words, if any.'),
  flow('property', 'property', 'Open property: rent, buy or list a place.'),
  flow('join', 'register', 'Start joining as a member (worker, shop, broker or house owner).'),
  commandAction('my_listings', 'my listings', 'Show the properties they listed, with how many people chose each.'),
  commandAction('my_plan', 'plan', 'Show their member plan and fees (members).'),
  commandAction('wallet_balance', 'balance', 'Show their wallet balance (members).'),
  commandAction('top_up', 'topup', 'Send a link to top up their wallet (members).'),
  commandAction('my_score', 'my score', 'Show their member score (members).'),
  commandAction('profile_photo', 'photo', 'Add, change or remove the profile photo customers see on their "available" card (members).'),
  commandAction('report_problem', 'report', 'Show the list to report someone, ONLY when they ask to report but do not say what went wrong (if they say what went wrong, use complain).'),
  commandAction('appeal', 'appeal', 'Appeal a pause or rejection of their membership.'),
  commandAction('grievance', 'grievance', 'Raise a privacy or data grievance.'),
  { ...commandAction('delete_my_data', 'delete my data', 'Delete all their data (they are asked to confirm).'), rule: (x: string) => /\b(delete|erase|remove|clear)\b.{0,12}\bmy (data|account|details|info\w*|chats?|messages)\b/.test(x) },
  commandAction('help', 'help', 'Show help.'),
  commandAction('menu', 'menu', 'Show the main menu.'),
]) registerAction(a);

// ---------------------------------------------------------------- who each action is for
/** A member's own things (worker, shop, broker, house owner): offered only to members, and first. */
const MEMBER_ACTIONS = new Set(['edit_profile', 'duty_off', 'duty_on', 'my_plan', 'wallet_balance', 'top_up', 'my_score', 'profile_photo', 'appeal', 'my_week', 'my_account', 'my_listings', 'edit_listing',
  'find_employee', 'my_job_profile', 'job_looking']);
/** Help as a customer (finding a worker, item or house; their requests): a member gets it only when they ask. */
const CUSTOMER_ACTIONS = new Set(['repeat_request', 'cancel_request', 'request_status', 'change_search', 'property_alert', 'stop_property_alerts',
  'complain', 'change_person', 'cancel_match', 'find_another', 'has_arrived', 'went_well', 'shop_stock', 'more_shops', 'notify_me', 'book_again', 'set_time', 'make_urgent', 'change_area',
  'add_details', 'ask_shops', 'report_problem', 'find_worker', 'find_item', 'property', 'join_jobs']);

// ---------------------------------------------------------------- asking and doing
const pack = (arg: string, value: string) => `${arg}|${encodeURIComponent(value.slice(0, 120))}`;
const unpack = (s: string) => { const i = s.indexOf('|'); return i < 0 ? { arg: s, value: '' } : { arg: s.slice(0, i), value: decodeURIComponent(s.slice(i + 1)) }; };

/** Does it (or asks first). False if the action does not apply to this person now. */
export async function offer(ctx: Ctx, name: string, value = ''): Promise<boolean> {
  const a = byName.get(name);
  const v = a?.needs ? value || ctx.text : '';
  const p = a && (await a.plan(ctx, v));
  if (!a || !p) return false;
  const keep = p.value ?? v;
  if ((p.question || p.which) && ctx.state.flow === 'confirm') await ctx.clearState(); // this question takes the place of the one waiting
  const yesId = (arg: string) => `act:yes:${a.name}:${a.needs ? pack(arg, keep) : arg}`;
  if (p.which?.length) {
    // WhatsApp needs different titles: the same person booked twice is "Ravi Kumar", "Ravi Kumar (2)"
    const seen = new Map<string, number>();
    p.which = p.which.map((w) => { const n = (seen.get(w.title) ?? 0) + 1; seen.set(w.title, n); const cut = [...w.title].slice(0, 15).join(''); return n === 1 ? w : { ...w, title: `${cut} (${n})` }; });
    const cut = (s: string, n: number) => ([...s].length > n ? `${[...s].slice(0, n - 1).join('')}…` : s);
    const none = { id: 'act:no', title: ctx.t('act_none') };
    await ctx.reply(p.which.length <= 2
      ? { kind: 'buttons', text: p.question ?? ctx.t('act_which'), buttons: [...p.which.map((w) => ({ id: yesId(w.arg), title: cut(w.title, 20) })), none] }
      : { kind: 'list', text: p.question ?? ctx.t('act_which'), buttonLabel: ctx.t('menu_button'),
        sections: [{ rows: [...p.which.map((w) => ({ id: yesId(w.arg), title: cut(w.title, 24), description: w.about })), none] }] });
    return true;
  }
  if (!p.question) { await a.run(ctx, p.arg, keep); return true; }
  await ctx.reply({ kind: 'buttons', text: p.question, buttons: [
    { id: yesId(p.arg), title: ctx.t('act_yes') }, { id: 'act:no', title: ctx.t('act_no') },
  ] });
  return true;
}

// ---------------------------------------------------------------- asking in words: "Shall I ...?" -> "yes"
// A question asked as plain text (no buttons), as a person would: a typed yes / no answers it. Any other
// message drops the question and is handled as usual.
export async function askInText(ctx: Ctx, name: string, arg: string, value: string, question: string): Promise<void> {
  await ctx.setState('confirm', 'ask', { name, arg, value });
  await ctx.reply(question);
}
registerFlow('confirm', {
  start: async (ctx) => { await ctx.clearState(); await ctx.showMenu(); },
  handle: async (ctx) => {
    const d = ctx.state.data as { name: string; arg: string; value: string };
    await ctx.clearState();
    if (!d?.name) return;
    // anything else: the question is dropped and the message is handled as if it was not asked
    await route(ctx.inbound);
  },
  typedSteps: [], // free: plain rules and commands still work while the question waits
});
async function answerInText(ctx: Ctx): Promise<boolean> {
  if (ctx.state.flow !== 'confirm') return false;
  const said = ctx.text.trim();
  const yes = YES.test(said), no = NO.test(said);
  if (!yes && !no) return false;
  return answerWaiting(ctx, yes);
}
/** The person's yes / no to the question asked in words (read by the AI, or by the words when it is off). */
async function answerWaiting(ctx: Ctx, yes: boolean): Promise<boolean> {
  if (ctx.state.flow !== 'confirm') return false;
  const no = !yes;
  const d = ctx.state.data as { name: string; arg: string; value: string };
  ctx.asked = ctx.state.data;
  await ctx.clearState();
  if (no) { await ctx.reply(ctx.t('act_dropped')); return true; }
  const a = byName.get(d.name);
  const p = a && (await a.plan(ctx, d.value, d.arg));
  if (!a || !p || p.arg !== d.arg) { await ctx.reply(ctx.t('act_expired')); return true; }
  await a.run(ctx, d.arg, d.value);
  return true;
}

setActionHub({
  // only actions that apply now are offered; one that does not (e.g. nothing to cancel) lets the message go on
  byRule: async (ctx) => {
    if (await answerInText(ctx)) return true;
    const text = ctx.text.toLowerCase();
    for (const a of ACTIONS) if (a.rule?.(text) && (await offer(ctx, a.name, ctx.text))) return true;
    return false;
  },
  // what can be done now, tagged by role: a member's own things first; customer help only for non-members or
  // for a member who asks for a job, item or house for themselves
  menu: async (ctx) => {
    const db = await getDb();
    const member = (await db.query("select 1 from members where phone = $1 and status in ('pending_review', 'verified', 'rejected', 'suspended') limit 1", [ctx.phone])).rows.length > 0;
    const mine: { name: string; about: string }[] = [], other: { name: string; about: string }[] = [];
    for (const a of ACTIONS) {
      if (a.hidden || (!member && MEMBER_ACTIONS.has(a.name))) continue;
      // value actions are listed when they could apply at all (the AI supplies the value)
      const p = a.needs ? await a.plan(ctx, '\u0000probe') : await a.plan(ctx, '');
      if (!p) continue;
      const about = `${p.question && !a.needs ? p.question : a.about}${a.needs ? ` (needs a ${a.needs})` : ''}`;
      if (member && CUSTOMER_ACTIONS.has(a.name)) other.push({ name: a.name, about: `(as customer) ${about}` });
      else mine.push({ name: a.name, about: member && MEMBER_ACTIONS.has(a.name) ? `(member) ${about}` : about });
    }
    return [...mine, ...other];
  },
  offer,
  answer: answerWaiting,
});

/** For a value action, plan(ctx, PROBE) asks "could this apply to this person at all?" (no value yet). */
export const PROBE = '\u0000probe';

/** Does an action for this request at once (it was already said yes to). False: it no longer applies. */
export async function doNow(ctx: Ctx, name: string, id: string): Promise<boolean> {
  const a = byName.get(name), p = a && (await a.plan(ctx, '', id));
  if (!a || p?.arg !== id) return false;
  await ctx.clearState();
  await a.run(ctx, id, '');
  return true;
}

// "Yes, do it" / "No" on the question, and one-tap buttons on messages (the tap is the yes).
registerChoice('act:', async (ctx, id) => {
  const [, answer, name, ...rest] = id.split(':');
  if (answer !== 'yes') { if (ctx.state.flow === 'confirm') await ctx.clearState(); return void (await ctx.reply(ctx.t('act_dropped'))); }
  const a = byName.get(name ?? '');
  const { arg, value } = a?.needs ? unpack(rest.join(':')) : { arg: rest.join(':'), value: '' };
  const p = a && (await a.plan(ctx, value, arg));
  if (!a || !p || p.arg !== arg) return void (await ctx.reply(ctx.t('act_expired')));
  await a.run(ctx, arg, value);
});
