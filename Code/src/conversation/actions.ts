// Things the agent can do for a person when they ask in their own words ("can you request again",
// "cancel it", "any update?", "change area to Padi", "tamil la pesu"). Plain word rules are tried first (no
// AI); otherwise the AI guide, in the one capped call it already makes, may name one of these (and the
// place, time or text it needs). Anything that changes something is asked as a Yes / No first; looking
// things up or opening a menu is done at once. Each action checks again, at the tap, that it still applies.
// Feature modules add their own actions with registerAction (waitlist, duty, weekly, property alerts...).
import { getDb } from '../db/index.js';
import type { TextKey } from '../i18n.js';
import { cancelOpen, createRequest, openRequestOf } from '../services/engine.js';
import { oneLine, type Module, type Urgency } from '../services/understand.js';
import { REQUESTS_PER_DAY, requestsToday } from '../ops/flood.js';
import { registerChoice, registerFlow, route, runCommand, setActionHub, startTyped, type Ctx } from './router.js';

/** What would be done: arg identifies it (checked again at the tap); question = ask first, else done at once. */
export interface Plan { arg: string; question?: string }
export interface Action {
  name: string;
  /** For the AI: what it does, in one line (and what value it needs, if any). */
  about: string;
  /** It needs a value from the message: a place, a time, or free text (a question, details, a name). */
  needs?: 'place' | 'time' | 'text';
  /** Plain words that ask for it, matched without the AI (lower-case text). */
  rule?: (text: string) => boolean;
  /** null: not possible for this person now (or the value is missing / not understood). */
  plan(ctx: Ctx, value: string): Promise<Plan | null>;
  run(ctx: Ctx, arg: string, value: string): Promise<void>;
  /** Rules are tried in this order (lower first); default 50. */
  order?: number;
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
  preferred_time: Date | null; preferred_label: string | null; photo: string | null;
}
const REQ_COLS = `r.id, r.module, r.category_id, r.description, r.urgency, r.status, r.location_name, r.assigned_member_id,
  r.preferred_time, r.preferred_label, r.photo, ST_Y(r.location::geometry) as lat, ST_X(r.location::geometry) as lng, c.name_en, c.name_ta`;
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
    preferredMemberId: change.preferredMemberId, photo: r.photo ?? undefined,
    preferredTime: r.preferred_time && new Date(r.preferred_time) > new Date() ? new Date(r.preferred_time) : undefined,
    preferredLabel: r.preferred_time && new Date(r.preferred_time) > new Date() ? r.preferred_label ?? undefined : undefined,
  });
  if (existing) await ctx.reply(ctx.t('svc_already_open'));
}

// ---------------------------------------------------------------- requests
const AGAIN = /\b(request|ask|search|try|send|post|look|find|check|alert|message)(ing|ed|s)?\b.*\b(again|once more|one more time|another time)\b|^(again|retry|try again|repeat|resend|re-?request|re-?send|ask again|search again)\b|marupadi|marubadi|thirumba|innoru (thadava|thadavai|murai)|மறுபடி|மீண்டும்|திரும்ப/;
const CANCEL = /\b(cancel|stop)\b.*\b(request|search|searching|looking|it|this|that|order|booking)\b|\b(do not|don'?t|no) (need|want)\b.*\b(any ?more|now|it|that)\b|ரத்து/;
const STATUS = /\b(status|any updates?|update on|what happened|where is my|did anyone|has anyone|anyone (free|coming|available|replied)|is (someone|anyone) coming)\b|enna aachu|ennachu|என்ன ஆச்சு/;

registerAction({
  name: 'repeat_request',
  about: 'Ask nearby people again for their last request that nobody answered or that was cancelled (same need, same place).',
  rule: (t) => AGAIN.test(t),
  plan: async (ctx) => {
    if (await openRequestOf(ctx.phone)) return null;
    const r = await lastRequest(ctx.phone);
    if (!r || !['unanswered', 'cancelled'].includes(r.status)) return null;
    return { arg: String(r.id), question: ctx.t('act_repeat_q', reqVars(ctx, r)) };
  },
  run: async (ctx, arg) => {
    const r = await lastRequest(ctx.phone);
    if (r && String(r.id) === arg) await requestLike(ctx, r);
  },
});

registerAction({
  name: 'cancel_request',
  about: 'Cancel their open request (people nearby stop being asked).',
  rule: (t) => CANCEL.test(t),
  order: 40,
  plan: async (ctx) => {
    const r = await openRequest(ctx.phone);
    return r ? { arg: String(r.id), question: ctx.t('act_cancel_q', reqVars(ctx, r)) } : null;
  },
  run: async (ctx, arg) => {
    const open = await openRequestOf(ctx.phone);
    if (!open || String(open.id) !== arg) return;
    await ctx.reply(ctx.t((await cancelOpen(ctx.phone)) ? 'svc_cancelled' : 'svc_nothing_to_cancel'));
  },
});

registerAction({
  name: 'request_status',
  about: 'Tell them where their latest request stands (still asking, someone free, matched, nobody answered, cancelled).',
  rule: (t) => STATUS.test(t),
  plan: async (ctx) => ((await lastRequest(ctx.phone)) ? { arg: '' } : null), // nothing asked yet: not theirs to check
  run: async (ctx) => {
    const r = await lastRequest(ctx.phone);
    if (!r) return ctx.reply(ctx.t('act_st_none'));
    await ctx.reply(ctx.t(`act_st_${r.status}` as TextKey, reqVars(ctx, r)));
  },
});

// ---------------------------------------------------------------- language, menus, commands
const TAMIL = /\b(talk|speak|reply|write|chat|message|pesu|pesunga|sollu|sollunga)\b.*\btamil\b|\btamil\s*(la|le|il|lae)\b|தமிழில்/;
const ENGLISH = /\b(talk|speak|reply|write|chat|message|pesu|pesunga|sollu|sollunga)\b.*\benglish\b|\benglish\s*(la|le|il|lae)\b|ஆங்கிலத்தில்/;
for (const lang of ['ta', 'en'] as const) registerAction({
  name: lang === 'ta' ? 'language_tamil' : 'language_english',
  about: lang === 'ta' ? 'Reply in Tamil from now on.' : 'Reply in English from now on.',
  rule: (t) => (lang === 'ta' ? TAMIL : ENGLISH).test(t),
  plan: async (ctx) => (ctx.lang === lang ? null : { arg: '' }),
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
    const said = value.trim();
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
  commandAction('delete_my_data', 'delete my data', 'Delete all their data (they are asked to confirm).'),
  commandAction('help', 'help', 'Show help.'),
  commandAction('menu', 'menu', 'Show the main menu.'),
]) registerAction(a);

// ---------------------------------------------------------------- who each action is for
/** A member's own things (worker, shop, broker, house owner): offered only to members, and first. */
const MEMBER_ACTIONS = new Set(['duty_off', 'duty_on', 'my_plan', 'wallet_balance', 'top_up', 'my_score', 'profile_photo', 'appeal', 'my_week', 'my_account', 'my_listings', 'edit_listing',
  'find_employee', 'my_job_profile', 'job_looking']);
/** Help as a customer (finding a worker, item or house; their requests): a member gets it only when they ask. */
const CUSTOMER_ACTIONS = new Set(['repeat_request', 'cancel_request', 'request_status', 'change_search', 'property_alert', 'stop_property_alerts',
  'complain', 'find_another', 'went_well', 'shop_stock', 'more_shops', 'notify_me', 'book_again', 'set_time', 'make_urgent', 'change_area',
  'add_details', 'ask_shops', 'report_problem', 'find_worker', 'find_item', 'property', 'join_jobs']);

// ---------------------------------------------------------------- asking and doing
const pack = (arg: string, value: string) => `${arg}|${encodeURIComponent(value.slice(0, 120))}`;
const unpack = (s: string) => { const i = s.indexOf('|'); return i < 0 ? { arg: s, value: '' } : { arg: s.slice(0, i), value: decodeURIComponent(s.slice(i + 1)) }; };

/** Does it (or asks first). False if the action does not apply to this person now. */
async function offer(ctx: Ctx, name: string, value = ''): Promise<boolean> {
  const a = byName.get(name);
  const v = a?.needs ? value || ctx.text : '';
  const p = a && (await a.plan(ctx, v));
  if (!a || !p) return false;
  if (!p.question) { await a.run(ctx, p.arg, v); return true; }
  await ctx.reply({ kind: 'buttons', text: p.question, buttons: [
    { id: `act:yes:${a.name}:${a.needs ? pack(p.arg, v) : p.arg}`, title: ctx.t('act_yes') }, { id: 'act:no', title: ctx.t('act_no') },
  ] });
  return true;
}

// ---------------------------------------------------------------- asking in words: "Shall I ...?" -> "yes"
// A question asked as plain text (no buttons), as a person would: a typed yes / no answers it. Any other
// message drops the question and is handled as usual.
const YES = /^(yes|yeah|yep|ya|yah|s|ok|okay|okey|sure|please|please do|yes please|do it|go ahead|fine|haan|ha|aama|aamaa|aam|sari|seri|seringa|sariya|podunga|pannunga|ஆமா|ஆம்|சரி|சரிங்க)\b[\s.!]*$/i;
const NO = /^(no|nope|nah|not now|no thanks|no thank you|leave it|vendam|vendaam|venam|venaam|illa|illai|வேண்டாம்|இல்லை)\b[\s.!]*$/i;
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
  await ctx.clearState();
  if (no) { await ctx.reply(ctx.t('act_dropped')); return true; }
  const a = byName.get(d.name);
  const p = a && (await a.plan(ctx, d.value));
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
      if (!member && MEMBER_ACTIONS.has(a.name)) continue;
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

// "Yes, do it" / "No" on the question, and one-tap buttons on messages (the tap is the yes).
registerChoice('act:', async (ctx, id) => {
  const [, answer, name, ...rest] = id.split(':');
  if (answer !== 'yes') return void (await ctx.reply(ctx.t('act_dropped')));
  const a = byName.get(name ?? '');
  const { arg, value } = a?.needs ? unpack(rest.join(':')) : { arg: rest.join(':'), value: '' };
  const p = a && (await a.plan(ctx, value));
  if (!a || !p || p.arg !== arg) return void (await ctx.reply(ctx.t('act_expired')));
  await a.run(ctx, arg, value);
});
