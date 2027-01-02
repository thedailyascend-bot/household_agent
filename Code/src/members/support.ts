// SUPPORT: anyone writes to the team, and a person answers from the dashboard: members (worker, shop, broker,
// house owner...) in its "Worker support" window, customers in "Customer support". While it is open here, their words go to the team, not to the AI; only
// something said about a job they took ("I can't come", "30 minutes") still reaches the customer at once.
import { alertAdmins } from '../admin/alerts.js';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { offer, registerAction } from '../conversation/actions.js';
import { smallTalkOf } from '../conversation/smallTalk.js';
import { lastOut } from '../conversation/typedTap.js';
import { keywordUnderstander } from '../services/understand.js';
import { norm, registerChoice, registerCommand, registerFlow, registerSureText, route, type Ctx } from '../conversation/router.js';
import { privacyLink } from '../privacy/consent.js';
import { jobWords } from '../flows/workerSays.js';
import { t, type Lang } from '../i18n.js';
import { send, type SendStatus } from '../messaging/outbox.js';
import { templateMessage } from '../messaging/templates.js';

/** Quiet for this long: their next message is an ordinary one again (the team's answer opens it once more). */
const OPEN_MS = 6 * 3600_000;

export async function isMember(phone: string): Promise<boolean> {
  return (await (await getDb()).query('select 1 from members where phone = $1 limit 1', [phone])).rows.length > 0; // joining counts: they get stuck too
}

/** words: what they already said about it, passed on so they never have to type it again. */
export async function startSupport(ctx: Ctx, change = false, words = ''): Promise<void> {
  await ctx.setState('support', 'talk', { at: clock.now().getTime() });
  if (words) await fromMember(ctx.phone, words, false);
  await ctx.reply({ kind: 'buttons', text: ctx.t(change ? 'sup_start_change' : words ? 'sup_got' : (await isMember(ctx.phone)) ? 'sup_start' : 'sup_start_customer'), buttons: [{ id: 'sup:end', title: ctx.t('sup_btn_end') }] });
}

/** The open chat of this person, made if there is none. */
async function openChat(phone: string): Promise<{ id: number; waiting: boolean }> {
  const db = await getDb(), now = clock.now();
  const r = (await db.query<{ id: number; waiting_team: boolean }>(
    `insert into support_chats (phone, created_at, last_at) values ($1, $2, $2)
     on conflict (phone) where status = 'open' do update set last_at = excluded.last_at returning id, waiting_team`, [phone, now])).rows[0]!;
  return { id: Number(r.id), waiting: r.waiting_team };
}

/** Their words or photo, kept for the team. True: nobody was waiting before, so they are told it arrived. */
async function fromMember(phone: string, body: string, photo: boolean): Promise<boolean> {
  const db = await getDb();
  const chat = await openChat(phone);
  const msg = photo ? (await db.query<{ id: number }>("select id from messages where phone = $1 and direction = 'in' order by id desc limit 1", [phone])).rows[0]?.id : null;
  await db.query("insert into support_messages (chat_id, sender, body, message_id, created_at) values ($1, 'member', $2, $3, $4)", [chat.id, body.slice(0, 1000), msg ?? null, clock.now()]);
  await db.query('update support_chats set waiting_team = true where id = $1', [chat.id]);
  if (!chat.waiting) await alertAdmins((await isMember(phone)) ? 'support' : 'customer').catch(() => 0);
  return !chat.waiting;
}

/** Something they did elsewhere in the chat that the team must look at (a new kind of work): kept in their chat. */
export async function noteForTeam(phone: string, body: string): Promise<void> {
  const chat = await openChat(phone); // it waits for a decision, not for an answer: WAITING_SQL below
  await (await getDb()).query("insert into support_messages (chat_id, sender, body, created_at) values ($1, 'member', $2, $3)", [chat.id, body.slice(0, 1000), clock.now()]);
  await alertAdmins('support').catch(() => 0);
}
/** Somebody in the team must do something here: they wrote last, or a new kind of work waits for a decision. */
export const TRADE_WAITING_SQL = (phone: string) => `exists (select 1 from member_trades w join members wm on wm.id = w.member_id where wm.phone = ${phone} and w.status = 'pending')`;
/** A member's chat belongs to Worker support, everyone else's to Customer support. */
export const MEMBER_SQL = (phone: string) => `exists (select 1 from members sm where sm.phone = ${phone})`;
export const WAITING_SQL = (s: string) => `(${s}.status = 'open' and (${s}.waiting_team or ${TRADE_WAITING_SQL(`${s}.phone`)}))`;

const HOUSE_OR_JOB = /வீடு.{0,20}(வாடகை|வேணும்|வேண்டும்|வாங்க)|வேலைக்கு\s*சேர|\b(house|flat|home|veedu)\b.{0,15}\b(for rent|rent|vadagai|venum)\b/i;
const NEW_NEED = /\b(need|want|looking for|find|send|venum|vendum)\b|வேண்டும்|வேணும்/i;
/** Still about what went wrong: never offered as a new job. */
const OLD_TROUBLE = /\b(he|she|him|her|they|money|refund|back|paid|pay|complain\w*|broke|damage\w*|account|profile|score|customer)\b/i;
registerAction({
  name: 'leave_support', about: 'Look for what they need while the team answers.', hidden: true, needs: 'text',
  plan: async (ctx) => ({ arg: '', question: ctx.t('sup_need_q') }),
  run: async (ctx, _arg, value) => { await ctx.clearState(); await route({ phone: ctx.phone, channel: 'sim', kind: 'text', text: value }); },
});

registerFlow('support', {
  start: (ctx) => startSupport(ctx),
  raw: true,
  typedSteps: ['talk'],
  handle: async (ctx) => {
    if (clock.now().getTime() - Number((ctx.state.data as any).at ?? 0) > OPEN_MS) { await ctx.clearState(); return route(ctx.inbound); }
    if (ctx.inbound.kind === 'text' && (await jobWords(ctx))) return;
    const photo = ctx.inbound.kind === 'image';
    const body = ctx.inbound.kind === 'text' ? ctx.text.trim() : ctx.inbound.kind === 'image' ? ctx.inbound.caption?.trim() || ctx.t('sup_photo')
      : ctx.inbound.kind === 'location' ? `${ctx.inbound.name ?? ctx.inbound.address ?? 'Location'} (${ctx.inbound.lat.toFixed(5)}, ${ctx.inbound.lng.toFixed(5)})`
      : ctx.inbound.kind === 'contact' ? `${ctx.inbound.name}: ${ctx.inbound.number}` : '';
    if (!body) return ctx.reply(ctx.t('sup_only'));
    const end = [{ id: 'sup:end', title: ctx.t('sup_btn_end') }];
    await ctx.setState('support', 'talk', { at: clock.now().getTime() });
    const answered = (await (await getDb()).query<{ sender: string }>('select x.sender from support_messages x join support_chats s on s.id = x.chat_id where s.phone = $1 order by x.id desc limit 1', [ctx.phone])).rows[0]?.sender === 'team';
    const fresh = await fromMember(ctx.phone, body, photo);
    if (answered && !photo && smallTalkOf(body)) return ctx.reply({ kind: 'buttons', text: ctx.t('sup_welcome'), buttons: end }); // "ok thank you" to our answer: nobody has to answer that
    if (fresh) return ctx.reply({ kind: 'buttons', text: ctx.t('sup_got'), buttons: end });
    if (photo) return ctx.reply({ kind: 'buttons', text: ctx.t('sup_added'), buttons: end });
    // told once, then quiet; but a need of its own is offered at once, thanks are answered, and a question is told
    // that it has reached the team
    if (smallTalkOf(body) === 'thanks') return ctx.reply({ kind: 'buttons', text: ctx.t('sup_thanks'), buttons: end });
    if (/\bprivacy (policy|link|page)\b|தனியுரிமைக்? கொள்கை/i.test(body) && privacyLink(ctx)) return ctx.reply({ kind: 'text', text: ctx.t('sup_privacy', { link: privacyLink(ctx) }) });
    const u = NEW_NEED.test(body) && !OLD_TROUBLE.test(body) ? await keywordUnderstander.understand(body) : null;
    if (((u && !('ambiguous' in u)) || HOUSE_OR_JOB.test(body)) && (await offer(ctx, 'leave_support', body))) return;
    const quiet = !!smallTalkOf(body) || /^\W*(ok\w*|hi|hello|hmm+|yes|no|seri|sari|சரி)\W*$/i.test(body);
    if (!quiet) await ctx.reply({ kind: 'buttons', text: ctx.t((await lastOut(ctx.phone))?.text === ctx.t('sup_added') ? 'sup_more' : 'sup_added'), buttons: end });
  },
});

registerChoice('sup:', async (ctx, id) => {
  if (id !== 'sup:end') return startSupport(ctx);
  if (ctx.state.flow === 'support') await ctx.clearState(); // what they wrote stays with the team until it is answered
  await ctx.reply({ kind: 'buttons', text: ctx.t('sup_ended'), buttons: [{ id: 'nav:menu', title: ctx.t('btn_menu') }] });
});

const WORDS = new Set(['support', 'contact support', 'worker support', 'customer support', 'customer care', 'customer service', 'helpline', 'help line', 'talk to team', 'talk to your team', 'talk to support', 'contact team', 'உதவி குழு', 'குழுவிடம் பேசு']);
/** Members: what only our team can change or settle. It is written down for them, never just promised. */
const TEAM_ONLY = /\b(change|changed|update|correct|new)\b.{0,12}\b(my )?(phone |mobile |whatsapp |shop |work )?(number|name|area|location|address|place)\b|\bcustomers?\b.{0,25}\b(bad(ly)?|rude(ly)?|abus\w*|shout\w*|scold\w*|threat\w*|cheat\w*|insult\w*|hit|touch\w*|(did ?n[o']?t|not|never|no|refus\w*) (pay\w*|paid|give|gave)|not (at|in) (the )?(home|house))\b/i;
registerSureText(async (ctx) => {
  if (!TEAM_ONLY.test(ctx.text) || /[?？]/.test(ctx.text) || ctx.text.split(/\s+/).length > 30) return false;
  const db = await getDb();
  const member = (await db.query("select 1 from members where phone = $1 and status in ('verified', 'suspended')", [ctx.phone])).rows.length > 0;
  if (!member || (await db.query("select 1 from requests where seeker_phone = $1 and status in ('searching', 'offered')", [ctx.phone])).rows.length) return false;
  return offer(ctx, 'talk_to_team', ctx.text);
}, 15);
export const HUMAN = /\b(customer care|help ?line|toll ?free|complaint number|(your|office|support|contact) (phone )?number)\b|\b(talk|speak|chat|contact|connect|pesa\w*|pesan\w*)\b.{0,25}\b(team|support|human|real person|staff|office|admin|manager|customer (care|support|service))\b|\b(team|support|human|office|admin|manager|customer care)\b.{0,15}\b(pesa\w*|pesan\w*)\b|(குழுவிடம்|ஆளுகிட்ட|ஆள்கிட்ட|ஆளிடம்|மனிதரிடம்|மனுஷங்க\S*).{0,10}பேச/i;
/** "i want to talk to your team" says nothing more; "the customer did not pay me" is the message itself. */
const saysMore = (x: string) => x.replace(HUMAN, ' ').replace(/\b(i|we|want|need|to|please|can|could|you|your|the|a|with|someone|me|my|in|is|there|any|how|do|sir|madam|now)\b/gi, ' ').split(/[^\p{L}\p{M}]+/u).filter(Boolean).length >= 2;
registerCommand((x) => WORDS.has(norm(x)), (ctx) => startSupport(ctx));
registerAction({
  name: 'talk_to_team',
  about: 'Write to a person in our team, when they ask for a person or have a question or problem this chat cannot solve. What went wrong with a worker or shop they booked is "complain", unless they ask for a person. Members also: their account, payment or jobs, a customer who did not pay or was not at home, or a change only the team can make (name, kind of work, phone number).',
  rule: (x) => HUMAN.test(x),
  order: 33,
  plan: async () => ({ arg: '' }),
  run: (ctx) => startSupport(ctx, false, ctx.inbound.kind === 'text' && saysMore(ctx.text) ? ctx.text.trim() : ''),
});

// ---------------------------------------------------------------- the team's side (dashboard)
/** Their next words come to the team, unless they are in the middle of something else (then: the Reply button). */
async function listen(phone: string): Promise<void> {
  await (await getDb()).query(
    `insert into conversation_state (phone, flow, step, data, updated_at) values ($1, 'support', 'talk', $2, $3)
     on conflict (phone) do update set flow = excluded.flow, step = excluded.step, data = excluded.data, updated_at = excluded.updated_at
     where conversation_state.flow is null or conversation_state.flow = 'support'`, [phone, JSON.stringify({ at: clock.now().getTime() }), clock.now()]);
}

/** The team writes to a member or a customer. What was not delivered is not kept as said. */
export async function teamReply(phone: string, admin: string, text: string): Promise<SendStatus | 'unknown'> {
  const db = await getDb();
  // someone who never agreed to the privacy notice is not written to
  const c = (await db.query<{ ref: string; lang: Lang }>(`select ref, lang from contacts where phone = $1 and (consent_version is not null or ${MEMBER_SQL('$1')})`, [phone])).rows[0];
  if (!c) return 'unknown';
  text = text.replace(/\s+/g, ' ').trim(); // Meta: a template's words are one line
  const status = await send(phone, templateMessage('support_reply', c.lang, [text], ['sup:start']), { aboutRef: c.ref });
  if (status !== 'sent') return status;
  const chat = await openChat(phone);
  await db.query("insert into support_messages (chat_id, sender, body, created_by, created_at) values ($1, 'team', $2, $3, $4)", [chat.id, text, admin, clock.now()]);
  await db.query('update support_chats set waiting_team = false where id = $1', [chat.id]);
  await audit({ actor: admin, action: 'support.replied', subjectRef: c.ref });
  await listen(phone);
  return status;
}

/** undefined: nothing was open; else whether they could be told (WhatsApp's 24 hours). */
export async function closeSupport(phone: string, admin: string): Promise<{ told: boolean } | 'undecided' | undefined> {
  const db = await getDb();
  if ((await db.query(`select 1 where ${TRADE_WAITING_SQL('$1')}`, [phone])).rows.length) return 'undecided';
  const r = (await db.query<{ id: number }>(
    "update support_chats set status = 'closed', waiting_team = false, closed_at = $2, closed_by = $3 where phone = $1 and status = 'open' returning id", [phone, clock.now(), admin])).rows[0];
  if (!r) return undefined;
  await db.query("delete from conversation_state where phone = $1 and flow = 'support'", [phone]);
  const c = (await db.query<{ ref: string; lang: Lang }>('select ref, lang from contacts where phone = $1', [phone])).rows[0]!;
  await audit({ actor: admin, action: 'support.closed', subjectRef: c.ref });
  return { told: (await send(phone, { kind: 'text', text: t(c.lang, 'sup_closed') }, { aboutRef: c.ref })) === 'sent' };
}
