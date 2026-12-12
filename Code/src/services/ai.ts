// The AI side of the chat, used only when ANTHROPIC_API_KEY is set (Anthropic Messages API, Haiku only).
//  1. aiUnderstander: reads a free-text request (English, Tanglish, Tamil) into worker job / shop item,
//     category, urgency and place. Every answer is checked against our own category and place lists; any
//     error, timeout or invalid answer falls back to the keyword reader, so the chat never breaks.
//  2. aiGuide: a question asked at any step ("is it free?", "epdi join panradhu?") gets a short answer from a
//     fixed fact sheet plus what to reply now to carry on; the step stays as it was.
//  3. aiAnswer: a short reply to other text the menu does not cover. The menu is always shown after it.
// Every call goes through the limits in aiUsage.ts (cost per call, daily, monthly, per person) and is recorded.
// Only the message text is sent: never the phone number, name or location pin.
import { createHash } from 'node:crypto';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { aiModel, getLimits, HAIKU, planCall, recordCall } from './aiUsage.js';
import { findPlace, PLACES } from './places.js';
import { keywordUnderstander, oneLine, setUnderstander, type ReadResult, type Understanding, type Understander, type Urgency } from './understand.js';

const SERVICE = ['plumber', 'electrician', 'ac', 'carpenter', 'painter'] as const;
const SHOP = ['hardware', 'electrical', 'stationery', 'medical'] as const;

export const aiOn = () => !!config.anthropic.apiKey;

interface CallOpts { purpose: string; who?: string | null; wantOut: number; minOut: number; timeoutMs?: number }

/**
 * One Messages API call, inside the limits: the reply length (max_tokens) is cut so the call stays under the
 * cost-per-call cap, and it is skipped when a daily, monthly or per-person limit is reached. Returns null
 * when skipped or failed (the caller falls back). Thinking off and effort low: the cheapest answer.
 */
async function callAi(body: Record<string, unknown>, o: CallOpts): Promise<any | null> {
  if (!aiOn()) return null;
  const who = o.who ?? null;
  // Tamil script and other non-English letters take several times more tokens per character: counted 3x
  const raw = JSON.stringify(body);
  const plan = await planCall(who, raw.length + 2 * (raw.match(/[^\x00-\x7f]/g)?.length ?? 0), o.wantOut, o.minOut);
  if (!plan.ok) {
    if (plan.reason !== 'AI is switched off') await recordCall({ purpose: o.purpose, contactRef: who, status: 'blocked', note: plan.reason });
    return null;
  }
  const model = aiModel();
  const t0 = Date.now();
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': config.anthropic.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model, max_tokens: plan.maxTokens, thinking: { type: 'disabled' },
        ...(model === HAIKU ? { output_config: { effort: 'low' } } : {}), ...body,
        // the fixed instructions (tools + system) are cached for 5 minutes: later calls read them at 0.1x
        ...(typeof body.system === 'string' ? { system: [{ type: 'text', text: body.system, cache_control: { type: 'ephemeral' } }] } : {}),
      }),
      signal: AbortSignal.timeout(o.timeoutMs ?? 12000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j?.error?.message ?? `Anthropic API error ${r.status}`);
    const u = j.usage ?? {};
    await recordCall({
      purpose: o.purpose, contactRef: who, status: 'ok', ms: Date.now() - t0,
      inTok: u.input_tokens ?? 0, outTok: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0,
      note: j.stop_reason === 'max_tokens' ? 'Reply cut short by the cost-per-call limit' : j.stop_reason === 'refusal' ? 'The AI declined' : undefined,
    });
    return j.stop_reason === 'refusal' ? null : j;
  } catch (e) {
    const msg = (e as Error).message;
    await recordCall({ purpose: o.purpose, contactRef: who, status: 'error', note: msg, ms: Date.now() - t0 }).catch(() => {});
    console.warn(`AI ${o.purpose} unavailable: ${msg}`);
    return null;
  }
}

// ---------------------------------------------------------------- saved answers
const KEEP_DAYS = 7;
/** "Is it FREE??" and "is it free" are the same question. */
const sameWords = (text: string) => text.toLowerCase().replace(/[\s\u200b]+/g, ' ').replace(/[?？!.,।]+/g, '').trim();

/**
 * The same question in the same place gets the earlier answer, free, for 7 days. fresh() makes the real call:
 * a reply, '' (asked, nothing to say: remembered too) or null (failed or skipped: not remembered).
 */
async function remembered(purpose: string, who: string | null | undefined, parts: string[], fresh: () => Promise<string | null>): Promise<string | null> {
  if (!aiOn() || !(await getLimits()).enabled) return null;
  const key = createHash('sha256').update([purpose, aiModel(), ...parts].join('\u0001')).digest('hex');
  const db = await getDb();
  const now = clock.now();
  const since = new Date(now.getTime() - KEEP_DAYS * 86400_000);
  const hit = (await db.query<{ reply: string }>('select reply from ai_answers where key = $1 and created_at >= $2', [key, since])).rows[0];
  if (hit) {
    await db.query('update ai_answers set hits = hits + 1, last_hit_at = $2 where key = $1', [key, now]);
    await recordCall({ purpose, contactRef: who ?? null, status: 'reused', note: 'Saved answer reused (no AI call)' });
    return hit.reply;
  }
  const reply = await fresh();
  if (reply !== null) {
    await db.query('delete from ai_answers where created_at < $1', [since]);
    await db.query(`insert into ai_answers (key, purpose, reply, created_at) values ($1, $2, $3, $4)
                    on conflict (key) do update set reply = excluded.reply, created_at = excluded.created_at, hits = 0`, [key, purpose, reply, now]);
  }
  return reply;
}

const textOf = (j: any): string => (j?.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join(' ').trim();

// ---------------------------------------------------------------- job roles
export interface RoleChoice { slug: string; name: string; words: string }
const ROLES_RULES = `You map what a person typed to job roles from a fixed list, for a jobs service in Chennai.
The words may be English, Tanglish or Tamil, with spelling mistakes, plurals and filler ("i need", "looking for", "staffs", "venum").
Pick only roles the words mean (for example "IT staffs" = it, "computer typing" = data_entry, "watchman" = security, "accounts" = accountant).
not_listed: each separate job they named that fits no role on the list, in a few words. Leave it empty when every job they named fits.`;
/**
 * The job roles in typed words, as slugs from our list (in the order they were named), plus the jobs that fit no
 * role. one: a company hiring for a single role (the best one first). Saved by the words for 7 days.
 * null: AI off, over a limit or failed (the word reader takes over).
 */
export async function aiPickRoles(text: string, roles: RoleChoice[], who?: string | null, one = false): Promise<{ slugs: string[]; notListed: string[] } | null> {
  const list = roles.map((r) => `${r.slug}: ${r.name} (${r.words})`).join('\n');
  const system = `${ROLES_RULES}\n${one ? 'A company is saying which job it is hiring for: give the single best role.' : 'A person is saying which jobs they want: give every role they named, at most 5.'}\nRoles:\n${list}`;
  const raw = await remembered('roles', who, [system, sameWords(text)], async () => {
    const j = await callAi({
      system, tool_choice: { type: 'tool', name: 'pick_roles' },
      tools: [{ name: 'pick_roles', description: 'Record the job roles.', input_schema: { type: 'object', required: ['roles', 'not_listed'], properties: {
        roles: { type: 'array', items: { type: 'string', enum: roles.map((r) => r.slug) }, maxItems: one ? 1 : 5 },
        not_listed: { type: 'array', items: { type: 'string' }, maxItems: 5 } } } }],
      messages: [{ role: 'user', content: `They typed: """${text.slice(0, 300)}"""` }],
    }, { purpose: 'roles', who, wantOut: 90, minOut: 40 });
    const out = j?.content?.find((c: any) => c.type === 'tool_use')?.input;
    return out ? JSON.stringify(out) : null;
  });
  if (!raw) return null;
  try {
    const o = JSON.parse(raw);
    const slugs = [...new Set<string>((Array.isArray(o.roles) ? o.roles : []).map(String))].filter((s) => roles.some((r) => r.slug === s)).slice(0, one ? 1 : 5);
    const notListed = (Array.isArray(o.not_listed) ? o.not_listed : []).map((x: unknown) => String(x).trim().slice(0, 40)).filter(Boolean).slice(0, 5);
    return slugs.length || notListed.length ? { slugs, notListed } : null;
  } catch { return null; }
}

// ---------------------------------------------------------------- 1. request reader
const READ_TOOL = {
  name: 'read_request',
  description: 'Record what the person is asking for.',
  input_schema: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['service', 'shop', 'property', 'ambiguous', 'none'],
        description: 'service = they need a worker to do a job; shop = they want to buy/find an item in a local shop; property = a house, flat, plot, room or office to rent, buy, rent out or sell; ambiguous = worker or item, could honestly be either; none = none of these.' },
      property_want: { type: 'string', enum: ['rent', 'buy', 'rent_out', 'sell'], description: 'When kind is property: rent = they want to rent a place; buy = buy one; rent_out / sell = their own place.' },
      service_category: { type: 'string', enum: [...SERVICE, 'other'], description: 'The trade, when kind is service or ambiguous. ac = AC and fridge mechanic.' },
      shop_category: { type: 'string', enum: [...SHOP, 'other'], description: 'The shop type, when kind is shop or ambiguous. electrical = bulbs, switches, wires; hardware = pipes, screws, cement, paint.' },
      urgency: { type: 'string', enum: ['now', 'today', 'flexible', 'unsaid'] },
      place: { type: 'string', description: `The locality they mention, exactly as one of: ${PLACES.map((p) => p.name).join(', ')}. Empty if none.` },
      description: { type: 'string', description: 'The problem, or every item they listed, in one English line (max 300 characters), keeping sizes and quantities.' },
    },
    required: ['kind', 'urgency', 'description'],
  },
};
const READ_SYSTEM = `You read WhatsApp messages sent to a household services agent in Ambattur, Chennai.
People write in English, Tanglish (Tamil in Latin letters, e.g. "venum" = need, "odala" = not working, "inniki" = today) or Tamil.
A JOB needs a worker (plumber, electrician, AC mechanic, carpenter, painter). An ITEM is something to buy from a local shop (hardware, electrical, stationery, medical). PROPERTY is a place to rent or buy, or their own place to rent out or sell ("veedu vaadagaiku venum" = house to rent).
"2 metre PVC pipe venum" is an ITEM (hardware). "pipe leak, need plumber" is a JOB (plumber). "fan odala" is a JOB (electrician).
Always answer with the read_request tool.`;

export const aiUnderstander: Understander = {
  async understand(text, only, who) {
    const j = await callAi({
      system: READ_SYSTEM, tools: [READ_TOOL], tool_choice: { type: 'tool', name: 'read_request' },
      messages: [{ role: 'user', content: `${only ? `They already chose: ${only === 'shop' ? 'find an ITEM' : 'find a WORKER'}.\n` : ''}Message: ${text.slice(0, 500)}` }],
    }, { purpose: 'reader', who, wantOut: 250, minOut: 110 });
    const out = j?.content?.find((c: any) => c.type === 'tool_use')?.input;
    const r = out ? toResult(out, text, only) : undefined;
    if (r !== undefined) return r;
    return keywordUnderstander.understand(text, only);
  },
};

/** Validates the AI's answer against our own lists. undefined = not usable (fall back to keywords). */
function toResult(o: any, text: string, only?: 'service' | 'shop'): ReadResult | undefined {
  const urgency: Urgency | undefined = ['now', 'today', 'flexible'].includes(o.urgency) ? o.urgency : undefined;
  const place = (o.place && PLACES.find((p) => p.name.toLowerCase() === String(o.place).toLowerCase())) || findPlace(text);
  const description = oneLine(String(o.description || text));
  const svc: Understanding | undefined = (SERVICE as readonly string[]).includes(o.service_category) ? { module: 'service', categorySlug: o.service_category, urgency, place, description } : undefined;
  const shop: Understanding | undefined = (SHOP as readonly string[]).includes(o.shop_category) ? { module: 'shop', categorySlug: o.shop_category, urgency, place, description } : undefined;
  if (only === 'service') return svc ?? null;
  if (only === 'shop') return shop ?? null;
  if (o.kind === 'property') return ['rent', 'buy', 'rent_out', 'sell'].includes(o.property_want) ? { property: o.property_want } : { property: 'rent' };
  if (o.kind === 'none') return null;
  if (o.kind === 'service') return svc;
  if (o.kind === 'shop') return shop;
  if (o.kind === 'ambiguous') return svc && shop ? { ambiguous: [svc, shop] } : svc ?? shop;
  return undefined;
}

// ---------------------------------------------------------------- 2. short answers
function facts(): string {
  return `You are ${config.agentName}, a WhatsApp assistant for households in ${config.launchArea}, Chennai.
What you can do (only these): find a verified local worker (plumber, electrician, AC mechanic, carpenter, painter); ask nearby shops if they have an item (hardware, electrical, stationery, medical); property to rent, buy or list; JOBS: people looking for work list the job roles they want (driver, delivery, security, office assistant, machine operator, accountant and more) and approved companies nearby find them; let workers, shops, brokers, house owners, job seekers and companies that hire join as ID-verified members.
How it works: the customer describes the need; 3 verified members nearby are alerted; members reply Available; the customer picks one; only then are contact details shared. Usually under 2 minutes.
Money: customers NEVER pay, for anything. Members (workers, shops, brokers) are free now; any member fee comes only with 30 days' notice. Job seekers and companies are free. Never quote other prices.
Areas served: ${PLACES.map((p) => p.name).join(', ')}.
How to use it: send MENU for the options "Find a worker", "Find an item", "Property" and "Join as a member", or just type the need in one line (for example "pipe leak in kitchen, need plumber today", "2 metre PVC pipe venum" or "2BHK flat for rent in Padi"); a typed need goes straight to the next question. To join as a worker, shop, broker or house owner: choose "Join as a member" and answer the questions; an ID check is done before any work is sent. Jobs: a job seeker joins with an ID check like other members and picks up to 5 job roles; a company registers with at least 2 company certificates (COI, PAN, TAN, MSME/Udyam or GSTIN) and is approved by our team; then it gets candidates' names and profile links, and a candidate's number only after the candidate says yes. Members answer job alerts with the Available button. Menu options and buttons are tapped, not typed.
Also: if nobody was free they can be told when someone is (Notify me); book a worker they had before again; give a time ("tomorrow 10am"); make a request urgent, change its area or add details; send a photo of the problem; ask the shops that replied a question; get told when a matching house is listed; members send OFF / ON for days they cannot work, PHOTO for their photo, MY WEEK for a summary.
Commands people can send: MENU, HELP, TAMIL, ENGLISH, REPORT, APPEAL, GRIEVANCE, DELETE MY DATA, PLAN, OFF, ON, PHOTO, MY WEEK (members), JOBS (job seekers), HIRE (companies).
When to act instead of explaining: if the person asks for something listed under "Can do now", pick that action, even when their words are informal or misspelt. If they complain about someone they were matched with (did not come, not answering, rude, charged too much...), pick complain with the reason; never send them to the menu or a list. Only explain when they ask how something works.
Rules: reply in 1 to 3 short sentences, in the same language and style the person used (English, Tanglish or Tamil script). Be warm and plain. Do not invent workers, shops, prices, timings, discounts or phone numbers. If you cannot help, say so kindly. If they say what they need (a job, an item, a place to rent or buy) but it was not clear enough to start, ask them to type it again in one line with the area (for example "pipe leak in kitchen, need plumber today" or "2BHK flat for rent in Padi"); the chat then starts it by itself. Never walk them through the menu, buttons or a form, never repeat a greeting and never list the options: the options are shown with your reply. Mention MENU only if they ask how to start or where an option is. Never ask for personal details. No markdown.`;
}

// ---------------------------------------------------------------- 3. guide for questions at any step
const QUESTION_WORDS = new Set(('what whats how why when where who whom whose which can could is are am do does did will would should may shall ' +
  'enna ennaa ena epdi eppadi epadi evlo evvalavu evalo ethuku ethukku edhukku yen yaaru yaar yar enga engae engey eppo epo ennachu').split(' '));
/** A cheap first check (no AI): does this look like a question? Only these go to the guide. */
export function looksLikeQuestion(text: string): boolean {
  const t = text.trim();
  if (t.length < 3 || t.length > 500) return false;
  if (/[?？]/.test(t)) return true;
  const first = (t.split(/\s+/)[0] ?? '').toLowerCase().replace(/[^\p{L}\p{M}']/gu, '');
  return QUESTION_WORDS.has(first) || /^(என்ன|எப்படி|எப்பிடி|ஏன்|எங்க|எப்ப|எவ்வளவு|எத்தனை|யார்)/.test(first);
}

const GUIDE_TOOL = {
  name: 'guide_reply',
  description: 'Your reply to the person.',
  input_schema: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['action', 'question', 'not_question'],
        description: 'action = they ask you to DO something that one of the listed "Can do now" actions does (ask again, cancel, check status, switch language, show their plan...). question = they ask how something works, what to do, what it costs, whether it is safe, how long it takes, etc. (at the main menu also: anything else you can reply to helpfully, such as thanks or a remark). not_question = they are answering what the bot asked (a name, number, place, choice) or describing a job or item they need, even if it ends with a question mark (e.g. "can you send a plumber?").' },
      action: { type: 'string', description: 'Only when kind is action: the name of exactly one action from "Can do now". Never one they did not ask for.' },
      value: { type: 'string', description: 'Only for an action marked "needs a place / time / text": that part of their message, in their words (e.g. "Padi", "tomorrow 10am", "do they have it in 1 inch?").' },
      reply: { type: 'string', description: 'Only when kind is question: 1 to 3 short sentences that answer, then one short line telling them exactly what to reply now to carry on (from the bot\'s last message). Same language and style they used. Plain text, no markdown.' },
    },
    required: ['kind'],
  },
};
const FLOW_NAMES: Record<string, string> = { service: 'finding a worker or an item', register: 'joining as a member', property: 'property (rent, buy or list)' };

export interface GuideInput {
  text: string; lang: 'en' | 'ta'; who?: string; flow: string | null; step: string | null; lastBot: string; purpose?: string;
  /** What can be done for this person now (name, what exactly it would do): the AI may pick one. */
  actions?: { name: string; about: string }[];
  /** At the main menu, words the rules did not understand: any helpful reply, not only answers to questions. */
  anyText?: boolean;
  /** Free chat only: their situation (role, latest request, the last messages), so the reply fits what is going on.
   *  Part of the saved-answer key, so questions (sent without it) still reuse saved answers. */
  situation?: string;
}
/** A reply to send, or the name of an action to offer (the person confirms before anything is done). */
export type GuideOut = { reply: string } | { action: string; value?: string };
const ACT = '[[act]]'; // a remembered action pick, told apart from a remembered reply (replies never start so)

/** The answer to a question asked at any step, an action to offer, or null (nothing to say, AI off, over a limit, or failed). */
export async function aiGuide(g: GuideInput): Promise<GuideOut | null> {
  const where = g.flow ? `${FLOW_NAMES[g.flow] ?? g.flow} (step: ${g.step ?? 'start'})` : g.anyText ? 'free chat (no step is waiting; the rules found no request in it). Reply to it the way a kind helper would, fitting their situation: thanks, an update, a remark, a worry, a complaint, small talk. Use kind question (or action), never not_question' : 'the main menu';
  const system = `${facts()}\nYou are also a guide: when the person asks a question in the middle of a step, answer it and lead them back to that step. You can also act for them: when their message asks you to do something that one of the "Can do now" actions does, answer with kind action and its name; the person is asked to confirm before anything is done, so never tell them it is done and never ask them to start over for something an action does. Always answer with the guide_reply tool.`;
  const can = (g.actions ?? []).map((a) => `- ${a.name}: ${a.about.slice(0, 160)}`).join('\n');
  const purpose = g.purpose ?? 'guide';
  const ask = async (): Promise<string | null> => {
    const j = await callAi({
      system, tools: [GUIDE_TOOL], tool_choice: { type: 'tool', name: 'guide_reply' },
      messages: [{ role: 'user', content: `${g.lang === 'ta' ? '(The person chose Tamil.)\n' : ''}Where they are in the chat: ${where}\n${g.situation ? `Their situation:\n${g.situation.slice(0, 700)}\n` : ''}Can do now:\n${can || '(nothing)'}\nThe bot's last message to them: """${g.lastBot.slice(0, 500)}"""\nTheir message: """${g.text.slice(0, 500)}"""` }],
    }, { purpose, who: g.who, wantOut: 220, minOut: 80 });
    const out = j?.content?.find((c: any) => c.type === 'tool_use')?.input;
    if (!out) return null; // failed or skipped: nothing to remember
    if (out.kind === 'action') return (g.actions ?? []).some((a) => a.name === out.action) ? `${ACT}${out.action}|${String(out.value ?? '').slice(0, 200)}` : '';
    const r = String(out.reply ?? '').trim().slice(0, 700);
    if (g.anyText) return r || null; // free chat always gets a reply; an empty answer is not remembered
    return out.kind === 'question' ? r : '';
  };
  // the team's "Try the chat guide" box always asks the AI; people's questions reuse a saved answer (the same
  // words in the same situation, what can be done included)
  const reply = purpose === 'test' ? await ask() : await remembered(purpose, g.who, [system, g.lang, where, can, g.lastBot.slice(0, 500), g.situation ?? '', sameWords(g.text)], ask);
  if (!reply) return null;
  if (!reply.startsWith(ACT)) return { reply };
  const [action, ...v] = reply.slice(ACT.length).split('|');
  return { action: action!, value: v.join('|') || undefined };
}

/** Called at start-up: with a key, the AI reader replaces the keyword reader (which stays as its fallback). */
export function useAiIfConfigured(): void {
  if (aiOn()) setUnderstander(aiUnderstander);
}

// ---------------------------------------------------------------- 4. one decision for every free message
// Every message typed where no step is waiting for typed words goes here first: the AI reads it with the
// person's situation and decides (an action from "Can do now", a new need with its details, yes/no to the
// question waiting, or a reply). The decision is saved: the same words in the same situation reuse it, free.
const DECIDE_TOOL = {
  name: 'decide',
  description: 'What to do with their message.',
  input_schema: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['action', 'need', 'yes', 'no', 'reply'],
        description: 'action = do one "Can do now" action. need = a NEW job, item or place they want now. yes / no = their answer to the question waiting. reply = anything else (thanks, a question, a remark, a worry, small talk): answer it.' },
      action: { type: 'string', description: 'kind action: one name from "Can do now".' },
      value: { type: 'string', description: 'kind action, when the action needs a place / time / text: that part, in their words.' },
      need: { type: 'string', enum: ['service', 'shop', 'property'], description: 'kind need: service = a worker for a job; shop = an item from a local shop; property = a place to rent/buy or their own to rent out/sell.' },
      category: { type: 'string', enum: [...SERVICE, ...SHOP], description: 'need service or shop. ac = AC/fridge mechanic. hardware = pipes, taps, screws, cement, paint; electrical = bulbs, switches, wires.' },
      description: { type: 'string', description: 'need service or shop: the job, or EVERY item they listed with its size and quantity (never drop one), in English, one line.' },
      urgency: { type: 'string', enum: ['now', 'today', 'flexible', 'unsaid'] },
      place: { type: 'string', description: 'need: the area they name, as written in "Areas served"; empty if none.' },
      want: { type: 'string', enum: ['rent', 'buy', 'rent_out', 'sell'], description: 'need property.' },
      ptype: { type: 'string', enum: ['house', 'flat', 'plot', 'commercial'], description: 'need property, if said (commercial = shop or office space).' },
      bhk: { type: 'number', description: 'need property: bedrooms, if said.' },
      budget: { type: 'number', description: 'need property: their maximum in rupees, if said (15k = 15000, 50 lakh = 5000000).' },
      reply: { type: 'string', description: 'kind reply: 1 to 3 short warm sentences that fit their situation, in their language and style; then, if a step or question is waiting, one line on what to reply. Plain text.' },
    },
    required: ['kind'],
  },
};
const DECIDE_RULES = `Decide what to do with the person's message (use the decide tool).
- Treat them by who they are (the Situation's first line). A member (worker, shop, broker, house owner) is helped as that member: "my status", "my report", "my jobs", "my score", "my payment" mean their member account, so pick a (member) action. Pick an (as customer) action or a need only when they clearly ask for a job, item or house for themselves; their next message is again treated as a member.
- Prefer doing over asking. If a "Can do now" action fits, pick it (complaints about their match: complain; the shop had only some or none of the items: shop_stock; the match went well: went_well; changing their last house search: change_search).
- A new job, item or place: kind need, with every detail they gave (a list of items: all of them, in description). Never ask "worker or item?": decide from the words (a size or quantity of a thing = shop item; something broken, leaking or to be fixed = service).
- A service we do not offer: kind reply, say so kindly.
- A question is waiting: an answer to it is yes / no; anything else is handled as a new message.
- Use "What happened to them lately" like a person who remembers: let it shape the reply. After an appeal granted with a warning, a thank-you gets a warm reply plus a gentle reminder not to repeat it; after a complaint or a shop that lacked items, show you remember and say it was noted. Never reveal other people's details.`;

export interface DecideInput {
  text: string; lang: 'en' | 'ta'; who?: string; flow: string | null; step: string | null;
  /** The question waiting for a typed yes / no, if any. */
  pending?: string;
  /** Who they are and what is going on, in a few short lines (no names, numbers or exact places). */
  situation: string;
  actions: { name: string; about: string }[];
  lastBot: string;
}
export type Decision =
  | { kind: 'action'; action: string; value?: string }
  | { kind: 'yes' } | { kind: 'no' }
  | { kind: 'reply'; reply: string }
  | { kind: 'need'; need: 'service' | 'shop'; u: Understanding }
  | { kind: 'need'; need: 'property'; want: 'rent' | 'buy' | 'rent_out' | 'sell'; ptype?: import('../property/listings.js').PType; bhk?: number; budget?: number; place?: import('./places.js').Place };

/** The decision, or null (AI off, over a limit, failed, or an answer we cannot use): the plain rules take over. */
export async function aiDecide(g: DecideInput): Promise<Decision | null> {
  const where = g.flow ? `${FLOW_NAMES[g.flow] ?? g.flow} (step: ${g.step ?? 'start'})` : 'no step waiting';
  const can = g.actions.map((a) => `- ${a.name}: ${a.about.slice(0, 100)}`).join('\n');
  const system = `${facts()}\n${DECIDE_RULES}`;
  // saved by the situation, not by the exact chat: the same words in the same situation get the same decision
  const key = [system, g.lang, where, g.pending ?? '', g.situation, g.actions.map((a) => a.name).join(','), g.flow ? g.lastBot.slice(0, 300) : '', sameWords(g.text)];
  const raw = await remembered('decide', g.who, key, async () => {
    const j = await callAi({
      system, tools: [DECIDE_TOOL], tool_choice: { type: 'tool', name: 'decide' },
      messages: [{ role: 'user', content: `${g.lang === 'ta' ? '(The person chose Tamil.)\n' : ''}Where: ${where}\n${g.pending ? `Question waiting: ${g.pending}\n` : ''}Situation:\n${g.situation}\nCan do now:\n${can || '(nothing)'}\nBot's last message: """${g.lastBot.slice(0, 300)}"""\nTheir message: """${g.text.slice(0, 400)}"""` }],
    }, { purpose: 'decide', who: g.who, wantOut: 220, minOut: 90 });
    const out = j?.content?.find((c: any) => c.type === 'tool_use')?.input;
    return out ? JSON.stringify(out) : null;
  });
  if (!raw) return null;
  let o: any;
  try { o = JSON.parse(raw); } catch { return null; }
  return toDecision(o, g);
}

function toDecision(o: any, g: DecideInput): Decision | null {
  const place = (o.place && PLACES.find((p) => p.name.toLowerCase() === String(o.place).toLowerCase())) || undefined;
  switch (o.kind) {
    case 'action': return g.actions.some((a) => a.name === o.action) ? { kind: 'action', action: o.action, value: o.value ? String(o.value).slice(0, 200) : undefined } : null;
    case 'yes': case 'no': return g.pending ? { kind: o.kind } : null;
    case 'reply': { const r = String(o.reply ?? '').trim().slice(0, 700); return r ? { kind: 'reply', reply: r } : null; }
    case 'need': {
      if (o.need === 'property') {
        const want = ['rent', 'buy', 'rent_out', 'sell'].includes(o.want) ? o.want : 'rent';
        const ptype = ['house', 'flat', 'plot', 'commercial'].includes(o.ptype) ? o.ptype as import('../property/listings.js').PType : undefined;
        const bhk = Number.isInteger(o.bhk) && o.bhk > 0 ? Math.min(4, o.bhk) : undefined;
        const budget = Number(o.budget) > 0 ? Math.round(Number(o.budget)) : undefined;
        return { kind: 'need', need: 'property', want, ptype, bhk, budget, place };
      }
      const module = o.need === 'shop' ? 'shop' : o.need === 'service' ? 'service' : null;
      const list: readonly string[] = module === 'shop' ? SHOP : SERVICE;
      if (!module || !list.includes(o.category)) return null;
      const urgency: Urgency | undefined = ['now', 'today', 'flexible'].includes(o.urgency) ? o.urgency : undefined;
      return { kind: 'need', need: module, u: { module, categorySlug: o.category, urgency, place, description: oneLine(String(o.description || g.text)) } };
    }
  }
  return null;
}
