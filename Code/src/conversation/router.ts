// Conversation router. Order: global commands -> menu choices -> active flow -> free text -> menu.
// Later phases plug in with registerCommand / registerFlow / setFreeTextHandler.
import { inTurn, keepPrivate, seenUpTo } from './turn.js';
import { clock } from '../clock.js';
import { aiDecide, aiGuide, aiOn, looksLikeQuestion } from '../services/ai.js';
import { memoryOf } from '../memory.js';
import { greeting, whatWeKnow } from './brain.js';
import { findPlace } from '../services/places.js';
import { fromBefore } from './askWhere.js';
import { chatHistory, hideChatSoFar, PRIVATE_FLOWS, redactor } from './history.js';
import type { Understanding } from '../services/understand.js';
import type { PropertyRead } from '../property/readText.js';
import { floodCheck } from '../ops/flood.js';
import { NO, openQuestion, typedTap, YES } from './typedTap.js';
import { istHour, raiseTeamAlert } from '../ops/teamAlerts.js';
import { getDb } from '../db/index.js';
import { t, type Lang, type TextKey } from '../i18n.js';
import { type Contact, getContact, setLang } from '../messaging/contacts.js';
import { send } from '../messaging/outbox.js';
import type { Inbound, Outbound } from '../messaging/types.js';

export interface ConvState { flow: string | null; step: string | null; data: Record<string, any> }

export interface Ctx {
  phone: string;
  contact: Contact;
  lang: Lang;
  inbound: Inbound;
  state: ConvState;
  /** Text of the inbound message (text or chosen option title), trimmed. */
  text: string;
  t(key: TextKey, vars?: Record<string, string | number>): string;
  reply(msg: Outbound | string): Promise<void>;
  setState(flow: string, step: string, data?: Record<string, any>): Promise<void>;
  clearState(): Promise<void>;
  startFlow(name: string): Promise<void>;
  showMenu(prefix?: string): Promise<void>;
  /** The AI's own line goes in front of the next question. */
  said?: boolean;
  /** What was kept with the question they just answered yes to. */
  asked?: Record<string, any>;
}

export interface Flow {
  start(ctx: Ctx): Promise<void>;
  handle(ctx: Ctx): Promise<void>;
  /** Steps where a typed answer is expected (a price, an area, a description). At any other step a clear new
   *  request in typed words ("need 3 m PVC pipe") leaves this flow for the right one. Left out: never left. */
  typedSteps?: readonly string[];
  /** This flow is a conversation: the AI reads every typed message first, unless the words plainly answer the
   *  step ("Padi" at "which area?"). null: this step is plain data entry, as before. Left out: not a chat flow. */
  chat?: {
    plain(ctx: Ctx): boolean | null;
    /** What is collected so far, for the AI; the trade or shop type; and what the app is waiting for. */
    soFar(ctx: Ctx): Promise<{ text?: string; category?: string; waiting?: string }>;
    /** The button or location request to keep under the AI's words at this step. */
    under?(ctx: Ctx): { kind: 'location_request' } | { kind: 'buttons'; buttons: { id: string; title: string }[] } | undefined;
  };
  /** A typed answer a step cannot use is read by the AI before the fixed "please send ..." message. Not set
   *  where the answers are personal (joining: name, ID, reference). */
  aiOnRetry?: boolean;
  /** Every typed word goes to this flow as it is (writing to the team): no AI, and "ok" taps nothing. */
  raw?: boolean;
}

interface Command { match: (text: string) => boolean; run: (ctx: Ctx) => Promise<void>; beforeConsent: boolean }
interface ChoiceHandler { prefix: string; run: (ctx: Ctx, id: string) => Promise<void>; beforeConsent: boolean }
type Opts = { beforeConsent?: boolean };

const commands: Command[] = [];
const choices: ChoiceHandler[] = [];
const flows = new Map<string, Flow>();
let freeTextHandler: ((ctx: Ctx) => Promise<boolean>) | undefined;
let consentGate: ((ctx: Ctx) => Promise<boolean>) | undefined;

/** beforeConsent: also works for someone who has not accepted the privacy notice (e.g. DELETE MY DATA). */
export function registerCommand(match: Command['match'], run: Command['run'], opts: Opts = {}): void {
  commands.push({ match, run, beforeConsent: !!opts.beforeConsent });
}
/** A question that may be left out: a Skip button under it (typing - still works). */
export const skippable = (ctx: Ctx, text: string): Outbound => ({ kind: 'buttons', text, buttons: [{ id: 'skip:', title: ctx.t('btn_skip') }] });
/** Handles a tapped button/list row whose id starts with prefix, from any screen. */
export function registerChoice(prefix: string, run: ChoiceHandler['run'], opts: Opts = {}): void {
  choices.push({ prefix, run, beforeConsent: !!opts.beforeConsent });
}
const SKIP_STEPS = new Set(['service:describe', 'register:about', 'property:l_size', 'property:l_desc', 'appeal:note']);
registerChoice('skip:', async (ctx) => {
  const now = flows.get(ctx.state.flow ?? '');
  if (!SKIP_STEPS.has(`${ctx.state.flow}:${ctx.state.step}`)) return now ? now.handle(ctx) : ctx.showMenu(); // tapped twice, or an old question: the one waiting now is asked again
  await route({ phone: ctx.phone, channel: 'sim', kind: 'text', text: '-' });
});
const oldTaps: { prefix: string; run: (ctx: Ctx, id: string) => Promise<boolean> }[] = [];
/** A flow's own button that still means something later. False: treat it like any other tap. */
export function registerOldTap(prefix: string, run: (ctx: Ctx, id: string) => Promise<boolean>): void { oldTaps.push({ prefix, run }); }
export function registerFlow(name: string, flow: Flow): void { flows.set(name, flow); }
/** Things the agent can do when asked in words (conversation/actions.ts). */
export interface ActionHub {
  /** A plain-words instruction ("request again"): asked or done; true if it took the message. */
  byRule(ctx: Ctx): Promise<boolean>;
  /** What can be done for this person now, for the AI. */
  menu(ctx: Ctx): Promise<{ name: string; about: string }[]>;
  offer(ctx: Ctx, name: string, value?: string): Promise<boolean>;
  /** Yes / no to the question asked in words. */
  answer(ctx: Ctx, yes: boolean): Promise<boolean>;
}
/** Starts a need the AI read: a worker job or shop item, or a house search / listing. */
export interface NeedStarters {
  work(ctx: Ctx, u: Understanding): Promise<void>;
  property(ctx: Ctx, r: PropertyRead): Promise<boolean>;
  /** A job or items typed in their words, for a worker or a shop: kept and carried to the next step. */
  typed(ctx: Ctx, text: string, only: 'service' | 'shop'): Promise<boolean>;
}
const needStarters: Partial<NeedStarters> = {};
export function setNeedStarter<K extends keyof NeedStarters>(k: K, f: NeedStarters[K]): void { needStarters[k] = f; }
export const startTyped = (ctx: Ctx, text: string, only: 'service' | 'shop') => needStarters.typed?.(ctx, text, only) ?? Promise.resolve(false);
/** A photo sent outside any flow (e.g. of the problem, after the request started). True if handled. */
let imageHandler: ((ctx: Ctx) => Promise<boolean>) | undefined;
export function setImageHandler(h: typeof imageHandler): void { imageHandler = h; }
/** A voice note (conversation/voiceNotes.ts). */
let voiceHandler: ((ctx: Ctx) => Promise<void>) | undefined;
export function setVoiceHandler(h: typeof voiceHandler): void { voiceHandler = h; }
let actionHub: ActionHub | undefined;
export function setActionHub(h: ActionHub): void { actionHub = h; }
/** Runs a typed command as if the person had sent its word ("plan", "my listings"). False if none matches. */
export async function runCommand(ctx: Ctx, word: string): Promise<boolean> {
  const c = commands.find((x) => x.match(word));
  if (!c) return false;
  await c.run(ctx);
  return true;
}
/** Phase 3 hook: turn free text like "pipe leak, need plumber" into a request. Return true if handled. */
export function setFreeTextHandler(h: typeof freeTextHandler): void { freeTextHandler = h; }

// Requests clear from their words alone ("need house for rent", "pipe leak, need plumber"): read without the
// AI and started at once, before any AI call. Each returns true if it took the message.
// `owner`: the flow the handler starts; it is not asked while the person is already in that flow.
const directText: Array<{ h: (ctx: Ctx) => Promise<boolean>; owner?: string }> = [];
export function registerDirectText(h: (ctx: Ctx) => Promise<boolean>, owner?: string): void { directText.push({ h, owner }); }
// Words that mean one thing only ("I need a job", "do you cover Padi?", "stop messaging me", "washing machine repair"):
// answered by plain rules before the AI, at any step that is not waiting for a typed answer.
const sureText: Array<{ h: (ctx: Ctx) => Promise<boolean>; order: number }> = [];
export function registerSureText(h: (ctx: Ctx) => Promise<boolean>, order = 50): void { sureText.push({ h, order }); sureText.sort((a, b) => a.order - b.order); }
/** What to say when they want something we do not offer (flows/service.ts). */
let notOfferedReply: ((ctx: Ctx, thing: string) => Promise<void>) | undefined;
export function setNotOffered(h: typeof notOfferedReply): void { notOfferedReply = h; }
/** "How much does it cost?", "is it safe?": questions about the service itself, for the guide, not requests. */
const INFO_QUESTION = /\b(how much|cost|costs|price|fee|fees|charge|charges|(?<!\b(?:whenever|when|once|if|you|u|he|she|they|anyone|someone|worker|person|become|becomes|gets?) )free|pay|paid|commission|safe|trust|why|how does|how do|how to|what is|evlo|evvalavu|kaasu|panam)\b|எவ்வளவு|கட்டணம்|இலவசம்|பாதுகாப்பு/i;
/** The last resort for words nobody could use: a question that helps, never "I did not understand" (clarify.ts). */
let clarifier: ((ctx: Ctx) => Promise<void>) | undefined;
export function setClarifier(h: typeof clarifier): void { clarifier = h; }
/** Returns true if it stopped the message (person has not consented yet; it sent the notice). */
export function setConsentGate(g: typeof consentGate): void { consentGate = g; }

/** Lower-case, trimmed, trailing punctuation removed: for matching typed commands. */
export const norm = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').replace(/[!.?\s]+$/g, '').trim();

async function loadState(phone: string): Promise<ConvState> {
  const db = await getDb();
  const r = await db.query<ConvState>('select flow, step, data from conversation_state where phone = $1', [phone]);
  return r.rows[0] ?? { flow: null, step: null, data: {} };
}

async function saveState(phone: string, s: ConvState): Promise<void> {
  const db = await getDb();
  await db.query(
    `insert into conversation_state (phone, flow, step, data, updated_at) values ($1, $2, $3, $4, $5)
     on conflict (phone) do update set flow = excluded.flow, step = excluded.step, data = excluded.data, updated_at = excluded.updated_at`,
    [phone, s.flow, s.step, JSON.stringify(s.data), clock.now()],
  );
}

export const MENU = ['service', 'shop', 'property', 'jobs', 'register'] as const;

/** body: replaces the welcome line (an AI answer comes with the menu in one message, no repeated greeting). */
/** A worker, shop or broker: their menu also has "My profile". */
async function profileRole(phone: string): Promise<string | undefined> {
  return (await (await getDb()).query<{ role: string }>("select role from members where phone = $1 and role in ('worker', 'shop', 'broker') and status in ('verified', 'suspended') limit 1", [phone])).rows[0]?.role;
}
const HELLO = ['hi', 'hii', 'hiii', 'hai', 'hello', 'helo', 'hey', 'start', 'vanakkam', 'vanakam', 'வணக்கம்', 'good morning', 'good afternoon', 'good evening', 'காலை வணக்கம்', 'மாலை வணக்கம்'];
const isHello = (text: string) => HELLO.includes(norm(text));
/** We wrote to them in the last 3 hours: no second "good morning". */
const talkedLately = async (phone: string) => (await (await getDb()).query("select 1 from messages where phone = $1 and direction = 'out' and created_at > $2 limit 1",
  [phone, new Date(clock.now().getTime() - 3 * 3600_000)])).rows.length > 0;
/** The open question of the chat with three quick buttons; the rest (jobs, joining, our team) is typed, or in the Menu. */
function quickMenu(lang: Lang, text: string, role?: string): Outbound {
  const b = (id: string, title: TextKey) => ({ id, title: t(lang, title) });
  const worker = b('menu:service', 'menu_service'), item = b('menu:shop', 'menu_shop'), house = b('menu:property', 'menu_property'), mine = b('menu:profile', 'menu_profile');
  return { kind: 'buttons', text, buttons: !role ? [worker, item, house] : role === 'broker' ? [house, mine, worker] : [mine, worker, item] };
}
function menuMessage(lang: Lang, prefix?: string, body?: string, member = false): Outbound {
  const row = (id: string, title: TextKey, desc: TextKey) => ({ id, title: t(lang, title), description: t(lang, desc) });
  return {
    kind: 'list',
    text: body ?? (prefix ? `${prefix}\n\n${t(lang, 'menu_all')}` : t(lang, 'menu_all')),
    buttonLabel: t(lang, 'menu_button'),
    sections: [{
      rows: [
        row('menu:service', 'menu_service', 'menu_service_desc'),
        row('menu:shop', 'menu_shop', 'menu_shop_desc'),
        row('menu:property', 'menu_property', 'menu_property_desc'),
        row('menu:jobs', 'menu_jobs', 'menu_jobs_desc'),
        ...(member ? [row('menu:profile', 'menu_profile', 'menu_profile_desc')] : []),
        row('menu:register', 'menu_register', 'menu_register_desc'),
        row('sup:start', 'menu_support', 'menu_support_desc'),
        row(lang === 'en' ? 'lang:ta' : 'lang:en', 'menu_lang', 'menu_lang_desc'),
      ],
    }],
  };
}

/** A plain text that says "send MENU" gets a Menu button, so nobody has to type it. */
export function withMenuButton(lang: Lang, m: Outbound): Outbound {
  if (m.kind !== 'text' || !/\bMENU\b/.test(m.text) || [...m.text].length > 1024) return m;
  return { kind: 'buttons', text: m.text, buttons: [{ id: 'nav:menu', title: t(lang, 'btn_menu') }] };
}

/** "Only members can..." with the two ways on: join now, or the menu. */
export function joinOrMenu(lang: Lang, text: string): Outbound {
  return { kind: 'buttons', text, buttons: [{ id: 'menu:register', title: t(lang, 'menu_register') }, { id: 'nav:menu', title: t(lang, 'btn_menu') }] };
}

function buildCtx(contact: Contact, inbound: Inbound, state: ConvState): Ctx {
  const lang = contact.lang;
  const text = inbound.kind === 'text' ? inbound.text.trim() : inbound.kind === 'choice' ? inbound.title.trim() : '';
  const ctx: Ctx = {
    phone: contact.phone, contact, lang, inbound, state, text,
    t: (key, vars) => t(ctx.lang, key, vars),
    reply: async (msg) => {
      const m = withMenuButton(ctx.lang, typeof msg === 'string' ? { kind: 'text', text: msg } : msg);
      // the same question twice in a row reads like a machine: the second time it says why it asks again
      const asks = inbound.kind === 'text' && (m.kind === 'buttons' || m.kind === 'list' || m.kind === 'location_request');
      if (asks && (await lastBotText(contact.phone)) === m.text) return void (await send(contact.phone, { ...m, text: `${t(ctx.lang, 'still_need')} ${m.text}` }));
      await send(contact.phone, m);
    },
    setState: async (flow, step, data) => {
      ctx.state = { flow, step, data: data ?? ctx.state.data };
      await saveState(contact.phone, ctx.state);
    },
    clearState: async () => {
      ctx.state = { flow: null, step: null, data: {} };
      await saveState(contact.phone, ctx.state);
    },
    startFlow: async (name) => {
      const flow = flows.get(name);
      if (!flow) { await ctx.clearState(); await ctx.reply(ctx.t('coming_soon')); return; }
      ctx.state = { flow: name, step: 'start', data: {} };
      await saveState(contact.phone, ctx.state);
      await flow.start(ctx);
    },
    showMenu: async (prefix) => {
      await ctx.clearState();
      const role = await profileRole(ctx.phone);
      // "Menu" asked for: everything, as a list. Anything else is a chat: a greeting and an open question, with three quick buttons
      const asked = inbound.kind === 'choice' ? inbound.id === 'nav:menu' : inbound.kind === 'text' && ['menu', 'மெனு'].includes(norm(ctx.text));
      if (asked) return ctx.reply(menuMessage(ctx.lang, prefix, undefined, !!role));
      const text = isHello(ctx.text) || !(await talkedLately(ctx.phone)) ? await greeting(ctx.phone, ctx.lang) : ctx.t(ctx.contact.consent_version ? 'menu_more' : 'menu_first');
      await ctx.reply(quickMenu(ctx.lang, prefix ? `${prefix}\n\n${text}` : text, role));
    },
  };
  return ctx;
}

/** Does something for a person outside a message of theirs (their second need, once the first is settled). */
export async function withCtx(phone: string, run: (ctx: Ctx) => Promise<void>): Promise<void> {
  const contact = await getContact(phone);
  if (contact?.consented_at) await run(buildCtx(contact, { phone, channel: 'sim', kind: 'text', text: '' }, await loadState(phone)));
}

// Phase 1 global commands
const words = (...w: string[]) => (text: string) => w.includes(norm(text));
registerCommand(words('menu', 'மெனு', ...HELLO), (ctx) => ctx.showMenu());
registerCommand(words('help', 'உதவி'), (ctx) => ctx.reply(ctx.t('help')));
registerCommand(words('tamil', 'தமிழ்'), async (ctx) => { await setLang(ctx.phone, 'ta'); ctx.lang = 'ta'; await ctx.showMenu(); });
registerCommand(words('english', 'ஆங்கிலம்'), async (ctx) => { await setLang(ctx.phone, 'en'); ctx.lang = 'en'; await ctx.showMenu(); });

/** What the bot last said to this person (text and option titles), so the guide can lead them back to it. */
async function lastBotText(phone: string): Promise<string> {
  const db = await getDb();
  const raw = (await db.query<{ body: any }>("select body from messages where phone = $1 and direction = 'out' and kind <> 'audio' and id < $2 order by id desc limit 1", [phone, seenUpTo(phone)])).rows[0]?.body;
  if (!raw) return '';
  const o = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const opts = [...(o.buttons ?? []), ...(o.sections ?? []).flatMap((x: any) => x.rows ?? [])].map((x: any) => x.title).filter(Boolean);
  return `${o.text ?? o.fallbackText ?? o.caption ?? ''}${opts.length ? `\nOptions: ${opts.join(' | ')}` : ''}`.slice(0, 600);
}

/** Their further kinds of work, for the AI: ", also Electrician", ", asked to add Painter". */
const MORE_WORK = `coalesce((select string_agg(case x.status when 'verified' then ', also ' else ', waiting for our team to approve ' end || k.name_en, '' order by x.id)
  from member_trades x join categories k on k.id = x.category_id where x.member_id = m.id and x.status in ('pending', 'verified')), '')`;
/** A few lines on where this person stands (member role, latest request, the last messages), for the guide. */
async function situationOf(phone: string): Promise<string> {
  const db = await getDb();
  const roles = (await db.query<{ r: string }>(`select m.role || ' (' || m.status || coalesce(', ' || c.name_en, '') || ${MORE_WORK} || ')' as r
    from members m left join categories c on c.id = m.category_id where m.phone = $1 order by m.id`, [phone])).rows.map((x) => x.r);
  const req = (await db.query<{ r: string }>(`select coalesce(c.name_en, r.module) || ' request, ' || r.status || ', ' || to_char(r.created_at, 'DD Mon') as r
    from requests r left join categories c on c.id = r.category_id where r.seeker_phone = $1 order by r.id desc limit 1`, [phone])).rows[0]?.r;
  const msgs = (await db.query<{ direction: string; body: any }>(`select direction, body from messages where phone = $1 order by id desc limit 6`, [phone])).rows.reverse();
  const line = (b: any) => { const o = typeof b === 'string' ? JSON.parse(b) : b; return String(o?.text ?? o?.fallbackText ?? o?.caption ?? o?.title ?? o?.kind ?? '').replace(/\s+/g, ' ').slice(0, 110); };
  return [roles.length ? `Member: ${roles.join('; ')}` : 'A customer (not a member)', req ? `Latest request: ${req}` : '',
    'Recent chat (oldest first):', ...msgs.map((m) => `${m.direction === 'in' ? 'They' : 'Bot'}: ${line(m.body)}`)].filter(Boolean).join('\n');
}

/** Who they are and what is going on, in a few short lines for the AI's decision. No names, numbers or chat
 *  text, and coarse times, so the same words in the same situation reuse a saved decision. */
async function stateOf(phone: string): Promise<string> {
  const db = await getDb();
  const roles = (await db.query<{ r: string }>(`select m.role || ' (' || m.status || coalesce(', ' || c.name_en, '') || ${MORE_WORK} ||
      ', active strikes ' || (select count(*) from strikes s where s.member_id = m.id and s.status = 'active' and s.expires_at > $2) ||
      ', reports against them in 90 days ' || (select count(*) from reports x where x.member_id = m.id and x.status <> 'dismissed' and x.created_at > $2::timestamptz - interval '90 days') || ')' as r
    from members m left join categories c on c.id = m.category_id where m.phone = $1 and m.status <> 'draft' order by m.id`, [phone, clock.now()])).rows.map((x) => x.r);
  const q = (await db.query<any>(`select r.module, coalesce(c.name_en, r.module) as cat, r.status, r.outcome, r.stock_feedback,
      r.assigned_member_id is not null as matched, (extract(epoch from ($2::timestamptz - r.created_at)) / 86400)::int as days
    from requests r left join categories c on c.id = r.category_id where r.seeker_phone = $1 order by r.id desc limit 1`, [phone, clock.now()])).rows[0];
  const s = (await db.query<{ s: any }>('select last_property_search as s from contacts where phone = $1', [phone])).rows[0]?.s;
  const when = (d: number) => (d <= 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`);
  const lines = [roles.length ? `A MEMBER: ${roles.join('; ')}` : 'A customer (not a member)'];
  if (q) lines.push(`Latest request: ${q.module === 'shop' ? 'shop item' : 'worker'}, ${q.cat}, ${when(q.days)}, ${q.status}${q.matched ? ', matched with someone' : ''}` +
    `${q.outcome ? `, outcome ${q.outcome}` : ''}${q.stock_feedback ? `, shop feedback ${q.stock_feedback}` : ''}`);
  // their other requests this week, so a cancelled one is never spoken of as still booked
  const others = (await db.query<{ cat: string; status: string; n: number }>(`select coalesce(c.name_en, r.module) as cat, r.status, count(*)::int as n from requests r left join categories c on c.id = r.category_id
    where r.seeker_phone = $1 and r.created_at > $2::timestamptz - interval '7 days' and r.id < (select max(id) from requests where seeker_phone = $1)
    group by 1, 2 order by max(r.id) desc limit 4`, [phone, clock.now()])).rows;
  if (others.length) lines.push(`Earlier requests this week: ${others.map((o) => `${o.cat} ${o.status === 'assigned' ? 'booked' : o.status}`).join('; ')}`);
  const mem = await memoryOf(phone);
  if (mem.length) lines.push('What happened to them lately (newest first):', ...mem.map((m) => `- ${m}`));
  if (s) lines.push(`Last house search: ${s.purpose === 'sale' ? 'buy' : 'rent'}${s.bhk ? ` ${s.bhk} BHK` : ''} ${s.ptype ?? 'any type'} near ${s.area}${s.budget ? `, up to ${s.budget}` : ''}`);
  return lines.join('\n');
}

/** What is on their screen, in distances (conversation/howFar.ts). */
let placeFacts: (phone: string) => Promise<string> = async () => '';
export function setPlaceFacts(f: typeof placeFacts): void { placeFacts = f; }
/** Where they stand, what we know about them, and what is on their screen: the AI's memory for this message. Kept
 *  short, as every letter costs room for the reply. */
async function knownOf(phone: string): Promise<string> {
  const [state, know, places] = await Promise.all([stateOf(phone), whatWeKnow(phone), placeFacts(phone)]);
  return [state, know.length ? `What we remember: ${know.join('. ')}`.slice(0, 420) : '', places.slice(0, 420)].filter(Boolean).join('\n');
}

const RENT_OR_BUY = /\b(rent\w*|lease|tenant|to ?let|buy\w*|purchas\w*|sell\w*|sale|va+dag\w*|vaang\w*|vikk?a\w*|virk\w*)\b|வாடகை|லீஸ்|வாங்க|விற்/i;
/** The AI reads the message with the chat so far, and answers or gets it done. False: AI off, over a limit or
 *  failed, and the plain rules take over.
 *  held: the fixed message a data-entry step was about to send because it could not use their words; a reply
 *  keeps its buttons. */
async function decideFree(ctx: Ctx, held?: Outbound): Promise<boolean> {
  if (!aiOn()) return false; // no key: the word rules handle it
  const confirming = ctx.state.flow === 'confirm';
  const asked = confirming ? undefined : await openQuestion(ctx.phone); // a question with Yes / No buttons waits too
  const flow = ctx.state.flow && !confirming ? flows.get(ctx.state.flow) : undefined;
  const at = flow?.chat ? await flow.chat.soFar(ctx) : {};
  const redact = await redactor(ctx.phone);
  const history = await chatHistory(ctx.phone, redact);
  const last = redact(await lastBotText(ctx.phone));
  const d = await aiDecide({ text: ctx.text, lang: ctx.lang, who: ctx.contact.ref, flow: confirming ? null : ctx.state.flow,
    step: confirming ? null : ctx.state.step, pending: confirming || asked?.yes ? last : undefined,
    soFar: at.text, category: at.category, waiting: held ? `an answer to "${(held as any).text ?? ''}" (their words did not fit it)` : at.waiting,
    situation: await knownOf(ctx.phone), history, lastBot: last,
    // the forms are not offered here: the AI starts a need itself, with what was said
    actions: ((await actionHub?.menu(ctx)) ?? []).filter((a) => !['find_worker', 'find_item', 'property'].includes(a.name)).map((a) => ({ name: a.name, about: redact(a.about) })) });
  if (!d) return false;
  if ((d.kind === 'yes' || d.kind === 'no') && asked) { const o = d.kind === 'yes' ? asked.yes : asked.no; return !!o && (await tapped(ctx, o.id)); }
  if (d.kind === 'yes' || d.kind === 'no') return !!actionHub && (await actionHub.answer(ctx, d.kind === 'yes'));
  if (confirming) await ctx.clearState(); // anything else: the waiting question is dropped
  if (d.kind === 'action') return !!actionHub && (await actionHub.offer(ctx, d.action, d.value));
  if (d.kind === 'not_offered') { if (!notOfferedReply) return false; await notOfferedReply(ctx, d.thing); return true; }
  if (d.kind === 'need') {
    const theirs = `${ctx.text}\n${history.split('\n').filter((l) => l.startsWith('They: ')).map((l) => l.slice(6)).join('\n')}`;
    // an area they never said is dropped: it is asked, not guessed
    const place = d.need === 'property' ? d.place : d.u.place;
    if (place && !theirs.split('\n').some((l) => findPlace(l))) { if (d.need === 'property') d.place = undefined; else d.u.place = undefined; }
    const at = d.need === 'property' ? d.place : d.u.place; // one from an earlier request: "Is it Padi again?" first
    if (at && (await fromBefore(ctx, at.name))) { if (d.need === 'property') d.place = undefined; else d.u.place = undefined; }
    // its own line goes in front of whatever our code asks next, as one message
    const reply = ctx.reply;
    let say = d.say;
    ctx.said = !!say; // a step may then ask in fewer words: the AI's line already says what it is about
    ctx.reply = async (m) => {
      const o: Outbound = typeof m === 'string' ? { kind: 'text', text: m } : m;
      const full = say && 'text' in o ? `${say}\n\n${o.text}` : '';
      say = undefined;
      await reply(full && [...full].length <= 1024 ? ({ ...o, text: full } as Outbound) : o);
    };
    try {
      if (d.need === 'property') {
        const old = ctx.state.flow === 'property' ? ctx.state.data : {};
        // rent or buy is never guessed: their own words must say it
        const sure = RENT_OR_BUY.test(theirs);
        const want = (sure ? d.want : undefined) ?? (old.mode === 'search' && old.purpose ? (old.purpose === 'sale' ? 'buy' : 'rent') : undefined);
        if (!want) { // "a small house for my parents": rent or buy is asked, and the rest is kept
          await ctx.setState('clarify', 'house', { text: [ctx.text, d.bhk ? `${d.bhk} bhk` : '', d.ptype ?? 'house', d.budget ? `under ${d.budget}` : '', d.place?.name ?? ''].join(' ') });
          await ctx.reply({ kind: 'buttons', text: ctx.t('clr_house'), buttons: [
            { id: 'clr:rent', title: ctx.t('clr_rent') }, { id: 'clr:buy', title: ctx.t('clr_buy') }, { id: 'clr:list', title: ctx.t('clr_list') }] });
          return true;
        }
        return !!needStarters.property && (await needStarters.property(ctx, { want, ptype: d.ptype, bhk: d.bhk, budget: d.budget, place: d.place, change: !d.want || !sure || want === (old.purpose === 'sale' ? 'buy' : 'rent') }));
      }
      if (!needStarters.work) return false;
      await needStarters.work(ctx, d.u);
      return true;
    } finally { ctx.reply = reply; }
  }
  const under = held && (held.kind === 'buttons' || held.kind === 'list' || held.kind === 'location_request') ? held : flow?.chat?.under?.(ctx);
  await ctx.reply(under ? ({ ...under, text: d.reply } as Outbound) : d.reply);
  return true;
}

/** Runs a button as if it was tapped. */
async function tapped(ctx: Ctx, id: string): Promise<boolean> {
  const c = choices.find((x) => id.startsWith(x.prefix));
  if (!c) return false;
  await c.run(ctx, id);
  return true;
}

/** A typed answer at a data-entry step: the step uses it as always. If it could not (it would only ask again), the
 *  AI reads the words first, and the fixed message goes out only when the AI is off, over a limit or fails. */
async function answerStep(ctx: Ctx, flow: Flow): Promise<void> {
  const { flow: name, step } = ctx.state;
  const reply = ctx.reply;
  const held: Outbound[] = [];
  ctx.reply = async (m) => { held.push(typeof m === 'string' ? { kind: 'text', text: m } : m); };
  try { await flow.handle(ctx); } finally { ctx.reply = reply; }
  const stuck = held.length === 1 && ctx.state.flow === name && ctx.state.step === step;
  if (stuck && (await decideFree(ctx, held[0]))) return;
  for (const m of held) await ctx.reply(m);
}

/** Mostly Tamil letters, and more than a word or two typed by habit. */
function mostlyTamil(text: string): boolean {
  const ta = (text.match(/[\u0B80-\u0BFF]/g) ?? []).length, en = (text.match(/[a-z]/gi) ?? []).length;
  return ta >= 6 && ta > en;
}

export const route = (inbound: Inbound): Promise<void> => inTurn(inbound, () => handleTurn(inbound));

async function handleTurn(inbound: Inbound): Promise<void> {
  const contact = await getContact(inbound.phone);
  if (!contact) throw new Error(`No contact for ${inbound.phone}`);
  const ctx = buildCtx(contact, inbound, await loadState(inbound.phone));
  const wasPrivate = PRIVATE_FLOWS.has(ctx.state.flow ?? '');
  if (wasPrivate) keepPrivate();
  // someone who writes in Tamil letters is answered in Tamil from now on (LANGUAGE or "english" changes it back)
  if (inbound.kind === 'text' && ctx.lang === 'en' && contact.consented_at && !wasPrivate && mostlyTamil(ctx.text)) { ctx.lang = 'ta'; await setLang(ctx.phone, 'ta'); }
  try {
    if (inbound.channel === 'whatsapp') {
      const f = floodCheck(inbound.phone);
      if (f === 'drop') return;
      if (f === 'warn') return await ctx.reply(ctx.t('flood_slow'));
    }
    // "hi" to a person in our team is a greeting, not a call for the menu
    const greeting = inbound.kind === 'text' && !!flows.get(ctx.state.flow ?? '')?.raw && /^\W*(hi|hello|hey|vanakkam|வணக்கம்|help|உதவி)\W*$/i.test(ctx.text);
    const cmd = inbound.kind === 'text' && !greeting ? commands.find((c) => c.match(ctx.text)) : undefined;
    const choice = inbound.kind === 'choice' ? choices.find((c) => inbound.id.startsWith(c.prefix)) : undefined;
    // Privacy first: before consent only beforeConsent handlers run; everything else gets the notice.
    if (cmd?.beforeConsent) return await cmd.run(ctx);
    if (choice?.beforeConsent) return await choice.run(ctx, (inbound as { id: string }).id);
    if (consentGate && (await consentGate(ctx))) return;
    if (inbound.kind === 'audio' && voiceHandler) return await voiceHandler(ctx); // the step stays as it was
    if (cmd) return await cmd.run(ctx);
    // "yes", "no", the words on a button, "the second one": the same as tapping it
    const raw = inbound.kind === 'text' ? flows.get(ctx.state.flow ?? '') : undefined;
    const tap = inbound.kind === 'text' ? await typedTap(ctx) : null;
    // writing to the team: only an answer to a job alert is taken as a tap ("available"), the rest goes to the team
    if (raw?.raw && !(tap && (/^(job|eta):/.test(tap.id) || (/^act:(yes:leave_support:|no$)/.test(tap.id) && !!(await openQuestion(ctx.phone))?.yes?.id.startsWith('act:yes:leave_support:'))))) return await raw.handle(ctx);
    if (tap) return await route({ phone: inbound.phone, channel: 'sim', kind: 'choice', id: tap.id, title: tap.title });
    if (choice) return await choice.run(ctx, (inbound as { id: string }).id);
    if (inbound.kind === 'choice') {
      if (inbound.id === 'nav:menu') return await ctx.showMenu();
      if (inbound.id.startsWith('menu:')) return await ctx.startFlow(inbound.id.slice(5));
      if (inbound.id === 'lang:ta' || inbound.id === 'lang:en') {
        ctx.lang = inbound.id === 'lang:ta' ? 'ta' : 'en';
        await setLang(ctx.phone, ctx.lang);
        return await ctx.showMenu();
      }
    }
    // a button of an earlier question, tapped after all (they scrolled up and chose Electrician instead)
    const again = inbound.kind === 'choice' && !PRIVATE_FLOWS.has(ctx.state.flow ?? '') ? oldTaps.find((x) => inbound.id.startsWith(x.prefix)) : undefined;
    if (again && (await again.run(ctx, (inbound as { id: string }).id))) return;
    // Clear from its words: straight to the right step, no AI. Not in a flow, or in one at a step that is
    // not waiting for typed words (e.g. looking at property results and typing "need 3 m PVC pipe").
    // Actions also take statements that mention money ("he charged me double the price"); only a real question
    // about money ("how much is a plumber?") is left to the guide.
    // Every free message (no step is waiting for typed words): the AI decides what to do, with their situation;
    // saved decisions are reused at no cost. The word rules below are only the backup for when the AI is off,
    // over a limit or fails.
    const nowFlow = ctx.state.flow, nowDef = nowFlow ? flows.get(nowFlow) : undefined;
    if (nowFlow === 'confirm' && inbound.kind === 'text' && actionHub && (YES.test(ctx.text) || NO.test(ctx.text)) && (await actionHub.answer(ctx, YES.test(ctx.text)))) return;
    const freeStep = !nowFlow || (nowDef?.typedSteps !== undefined && !nowDef.typedSteps.includes(ctx.state.step ?? ''));
    // In a chat flow (finding a worker, an item, a place) the same goes for every step, unless the words plainly
    // answer it: that is used as it is, with no AI call.
    const plain = inbound.kind === 'text' && nowDef?.chat ? nowDef.chat.plain(ctx) : null;
    if (inbound.kind === 'text' && (freeStep || plain === false) && !PRIVATE_FLOWS.has(nowFlow ?? '')) for (const s of sureText) if (await s.h(ctx)) return;
    if (inbound.kind === 'text' && (freeStep || plain === false) && (await decideFree(ctx))) return;
    if (plain === true) return await nowDef!.handle(ctx);
    const info = inbound.kind === 'text' && INFO_QUESTION.test(ctx.text);
    if (inbound.kind === 'text' && !(info && looksLikeQuestion(ctx.text))) {
      const now = ctx.state.flow, inFlow = now ? flows.get(now) : undefined;
      const free = !now || (inFlow?.typedSteps !== undefined && !inFlow.typedSteps.includes(ctx.state.step ?? ''));
      if (free && actionHub && (await actionHub.byRule(ctx))) return; // "can you request again", "cancel it"
      if (free && !info) for (const d of directText) if ((!now || d.owner !== now) && (await d.h(ctx))) return;
    }
    // A question at any step ("is it free?", "epdi join panradhu?"): the AI guide answers it and says what
    // to reply to carry on; the step stays as it was. Not a question (or AI off / over a limit): as before.
    // The same one call may instead name something to do for them ("can you send it again?"): asked first.
    if (inbound.kind === 'text' && looksLikeQuestion(ctx.text)) {
      const out = await aiGuide({ text: ctx.text, lang: ctx.lang, who: contact.ref, flow: ctx.state.flow, step: ctx.state.step,
        lastBot: await lastBotText(ctx.phone), actions: await actionHub?.menu(ctx) });
      if (out && 'action' in out && actionHub && (await actionHub.offer(ctx, out.action, out.value))) return;
      if (out && 'reply' in out) {
        if (ctx.state.flow) await ctx.reply(out.reply);
        else { await ctx.clearState(); await ctx.reply(out.reply); }
        return;
      }
    }
    // A voice note nobody can listen to (no speech key, or it could not be fetched). The step stays as it was.
    if (inbound.kind === 'unsupported' && /^(audio|voice)/.test(inbound.type)) return await ctx.reply(ctx.t('voice_please_type'));
    const active = ctx.state.flow ? flows.get(ctx.state.flow) : undefined;
    if (active) {
      const typed = inbound.kind === 'text' && active.aiOnRetry && active.typedSteps?.includes(ctx.state.step ?? '') && aiOn() && plain === null;
      return await (typed ? answerStep(ctx, active) : active.handle(ctx));
    }
    if (inbound.kind === 'image' && imageHandler && (await imageHandler(ctx))) return;
    if (inbound.kind === 'text' && freeTextHandler && (await freeTextHandler(ctx))) return;
    // A first message of any kind gets the welcome menu; later unknown input gets "did not understand".
    const db = await getDb();
    const seen = await db.query("select 1 from messages where phone = $1 and direction = 'out' limit 1", [ctx.phone]);
    // Words the rules did not understand: with the AI key, one call that either names something to do for
    // them (asked first) or gives a short answer from the fact sheet, then the menu.
    if (seen.rows.length && inbound.kind === 'text' && ctx.text.length > 2) {
      const out = await aiGuide({ text: ctx.text, lang: ctx.lang, who: contact.ref, flow: null, step: null, purpose: 'answer',
        lastBot: await lastBotText(ctx.phone), actions: await actionHub?.menu(ctx), anyText: true, situation: await situationOf(ctx.phone) });
      if (out && 'action' in out && actionHub && (await actionHub.offer(ctx, out.action, out.value))) return;
      if (out && 'reply' in out) { await ctx.clearState(); return await ctx.reply(out.reply); }
    }
    if (seen.rows.length && inbound.kind === 'text' && clarifier) return await clarifier(ctx);
    await ctx.showMenu();
  } catch (e: any) {
    console.error(`Router error for ${contact.ref}:`, e);
    void raiseTeamAlert('error', `error:${istHour()}`, 'The chat hit an error', String(e?.message ?? e).slice(0, 200));
    await ctx.reply(ctx.t('error')).catch(() => {});
  } finally {
    // what was typed while joining as a member (name, ID, papers) is never part of a later chat with the AI
    if (wasPrivate || PRIVATE_FLOWS.has(ctx.state.flow ?? '')) await hideChatSoFar(ctx.phone).catch(() => {});
  }
}
