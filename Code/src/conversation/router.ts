// Conversation router. Order: global commands -> menu choices -> active flow -> free text -> menu.
// Later phases plug in with registerCommand / registerFlow / setFreeTextHandler.
import { clock } from '../clock.js';
import { aiDecide, aiGuide, aiOn, looksLikeQuestion } from '../services/ai.js';
import { getLimits } from '../services/aiUsage.js';
import { memoryOf } from '../memory.js';
import type { Understanding } from '../services/understand.js';
import type { PropertyRead } from '../property/readText.js';
import { floodCheck } from '../ops/flood.js';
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
}

export interface Flow {
  start(ctx: Ctx): Promise<void>;
  handle(ctx: Ctx): Promise<void>;
  /** Steps where a typed answer is expected (a price, an area, a description). At any other step a clear new
   *  request in typed words ("need 3 m PVC pipe") leaves this flow for the right one. Left out: never left. */
  typedSteps?: readonly string[];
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
/** Handles a tapped button/list row whose id starts with prefix, from any screen. */
export function registerChoice(prefix: string, run: ChoiceHandler['run'], opts: Opts = {}): void {
  choices.push({ prefix, run, beforeConsent: !!opts.beforeConsent });
}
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
/** "How much does it cost?", "is it safe?": questions about the service itself, for the guide, not requests. */
const INFO_QUESTION = /\b(how much|cost|costs|price|fee|fees|charge|charges|free|pay|paid|commission|safe|trust|why|how does|how do|how to|how long|what is|evlo|evvalavu|kaasu|panam)\b|எவ்வளவு|கட்டணம்|இலவசம்|பாதுகாப்பு/i;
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
function menuMessage(lang: Lang, prefix?: string, body?: string): Outbound {
  const row = (id: string, title: TextKey, desc: TextKey) => ({ id, title: t(lang, title), description: t(lang, desc) });
  return {
    kind: 'list',
    text: body ?? (prefix ? `${prefix}\n\n${t(lang, 'welcome')}` : t(lang, 'welcome')),
    buttonLabel: t(lang, 'menu_button'),
    sections: [{
      rows: [
        row('menu:service', 'menu_service', 'menu_service_desc'),
        row('menu:shop', 'menu_shop', 'menu_shop_desc'),
        row('menu:property', 'menu_property', 'menu_property_desc'),
        row('menu:jobs', 'menu_jobs', 'menu_jobs_desc'),
        row('menu:register', 'menu_register', 'menu_register_desc'),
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
    reply: async (msg) => { await send(contact.phone, withMenuButton(ctx.lang, typeof msg === 'string' ? { kind: 'text', text: msg } : msg)); },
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
    showMenu: async (prefix) => { await ctx.clearState(); await ctx.reply(menuMessage(ctx.lang, prefix)); },
  };
  return ctx;
}

// Phase 1 global commands
const words = (...w: string[]) => (text: string) => w.includes(norm(text));
registerCommand(words('hi', 'hello', 'hey', 'menu', 'start', 'vanakkam', 'வணக்கம்', 'மெனு'), (ctx) => ctx.showMenu());
registerCommand(words('help', 'உதவி'), (ctx) => ctx.reply(ctx.t('help')));
registerCommand(words('tamil', 'தமிழ்'), async (ctx) => { await setLang(ctx.phone, 'ta'); ctx.lang = 'ta'; await ctx.showMenu(); });
registerCommand(words('english', 'ஆங்கிலம்'), async (ctx) => { await setLang(ctx.phone, 'en'); ctx.lang = 'en'; await ctx.showMenu(); });

/** What the bot last said to this person (text and option titles), so the guide can lead them back to it. */
async function lastBotText(phone: string): Promise<string> {
  const db = await getDb();
  const raw = (await db.query<{ body: any }>("select body from messages where phone = $1 and direction = 'out' order by id desc limit 1", [phone])).rows[0]?.body;
  if (!raw) return '';
  const o = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const opts = [...(o.buttons ?? []), ...(o.sections ?? []).flatMap((x: any) => x.rows ?? [])].map((x: any) => x.title).filter(Boolean);
  return `${o.text ?? o.fallbackText ?? o.caption ?? ''}${opts.length ? `\nOptions: ${opts.join(' | ')}` : ''}`.slice(0, 600);
}

/** A few lines on where this person stands (member role, latest request, the last messages), for the guide. */
async function situationOf(phone: string): Promise<string> {
  const db = await getDb();
  const roles = (await db.query<{ r: string }>(`select m.role || ' (' || m.status || coalesce(', ' || c.name_en, '') || ')' as r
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
  const roles = (await db.query<{ r: string }>(`select m.role || ' (' || m.status || coalesce(', ' || c.name_en, '') ||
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
  const mem = await memoryOf(phone);
  if (mem.length) lines.push('What happened to them lately (newest first):', ...mem.map((m) => `- ${m}`));
  if (s) lines.push(`Last house search: ${s.purpose === 'sale' ? 'buy' : 'rent'}${s.bhk ? ` ${s.bhk} BHK` : ''} ${s.ptype ?? 'any type'} near ${s.area}${s.budget ? `, up to ${s.budget}` : ''}`);
  return lines.join('\n');
}

/** Every free message: one AI decision (saved for reuse), acted on. False: AI off, over a limit or failed. */
async function decideFree(ctx: Ctx): Promise<boolean> {
  if (!aiOn() || !(await getLimits()).enabled) return false; // no AI: the word rules handle it
  const pending = ctx.state.flow === 'confirm' ? await lastBotText(ctx.phone) : undefined;
  const d = await aiDecide({ text: ctx.text, lang: ctx.lang, who: ctx.contact.ref, flow: ctx.state.flow === 'confirm' ? null : ctx.state.flow,
    step: ctx.state.flow === 'confirm' ? null : ctx.state.step, pending, situation: await stateOf(ctx.phone),
    actions: (await actionHub?.menu(ctx)) ?? [], lastBot: await lastBotText(ctx.phone) });
  if (!d) return false;
  if (d.kind === 'yes' || d.kind === 'no') return !!actionHub && (await actionHub.answer(ctx, d.kind === 'yes'));
  if (ctx.state.flow === 'confirm') await ctx.clearState(); // anything else: the waiting question is dropped
  if (d.kind === 'action') return !!actionHub && (await actionHub.offer(ctx, d.action, d.value));
  if (d.kind === 'need') {
    if (d.need === 'property') return !!needStarters.property && (await needStarters.property(ctx, { want: d.want, ptype: d.ptype, bhk: d.bhk, budget: d.budget, place: d.place }));
    if (!needStarters.work) return false;
    await needStarters.work(ctx, d.u);
    return true;
  }
  if (ctx.state.flow) await ctx.reply(d.reply);
  else await ctx.reply(menuMessage(ctx.lang, undefined, d.reply));
  return true;
}

export async function route(inbound: Inbound): Promise<void> {
  const contact = await getContact(inbound.phone);
  if (!contact) throw new Error(`No contact for ${inbound.phone}`);
  const ctx = buildCtx(contact, inbound, await loadState(inbound.phone));
  try {
    if (inbound.channel === 'whatsapp') {
      const f = floodCheck(inbound.phone);
      if (f === 'drop') return;
      if (f === 'warn') return await ctx.reply(ctx.t('flood_slow'));
    }
    const cmd = inbound.kind === 'text' ? commands.find((c) => c.match(ctx.text)) : undefined;
    const choice = inbound.kind === 'choice' ? choices.find((c) => inbound.id.startsWith(c.prefix)) : undefined;
    // Privacy first: before consent only beforeConsent handlers run; everything else gets the notice.
    if (cmd?.beforeConsent) return await cmd.run(ctx);
    if (choice?.beforeConsent) return await choice.run(ctx, (inbound as { id: string }).id);
    if (consentGate && (await consentGate(ctx))) return;
    if (cmd) return await cmd.run(ctx);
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
    // Clear from its words: straight to the right step, no AI. Not in a flow, or in one at a step that is
    // not waiting for typed words (e.g. looking at property results and typing "need 3 m PVC pipe").
    // Actions also take statements that mention money ("he charged me double the price"); only a real question
    // about money ("how much is a plumber?") is left to the guide.
    // Every free message (no step is waiting for typed words): the AI decides what to do, with their situation;
    // saved decisions are reused at no cost. The word rules below are only the backup for when the AI is off,
    // over a limit or fails.
    const nowFlow = ctx.state.flow, nowDef = nowFlow ? flows.get(nowFlow) : undefined;
    const freeStep = !nowFlow || (nowDef?.typedSteps !== undefined && !nowDef.typedSteps.includes(ctx.state.step ?? ''));
    if (inbound.kind === 'text' && freeStep && (await decideFree(ctx))) return;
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
        else { await ctx.clearState(); await ctx.reply(menuMessage(ctx.lang, undefined, out.reply)); }
        return;
      }
    }
    // A voice note: not understood yet (no speech-to-text, no AI cost). The step stays as it was.
    if (inbound.kind === 'unsupported' && /^(audio|voice)/.test(inbound.type)) return await ctx.reply(ctx.t('voice_please_type'));
    const active = ctx.state.flow ? flows.get(ctx.state.flow) : undefined;
    if (active) return await active.handle(ctx);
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
      if (out && 'reply' in out) { await ctx.clearState(); return await ctx.reply(menuMessage(ctx.lang, undefined, out.reply)); }
    }
    await ctx.showMenu(seen.rows.length ? ctx.t('not_understood') : undefined);
  } catch (e: any) {
    console.error(`Router error for ${contact.ref}:`, e);
    void raiseTeamAlert('error', `error:${istHour()}`, 'The chat hit an error', String(e?.message ?? e).slice(0, 200));
    await ctx.reply(ctx.t('error')).catch(() => {});
  }
}
