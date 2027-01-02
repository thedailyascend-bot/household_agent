// Voice notes. The words are written down, and we ask "I heard: ... Is this correct?" with Yes / No, in writing and as a
// voice note, in the language they spoke. Yes: the words go on as if they were typed, and the answer is spoken too.
// No: they say it again. Not while joining, writing to our team or about jobs: those words stay with us (history.ts).
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { t, type Lang } from '../i18n.js';
import { setLang } from '../messaging/contacts.js';
import { setAfterReply } from '../messaging/outbox.js';
import type { Inbound } from '../messaging/types.js';
import { emergencyOf } from '../safety/emergency.js';
import { listen, speak, voiceOn } from '../services/voice.js';
import { PRIVATE_FLOWS, redactor } from './history.js';
import { registerChoice, route, setVoiceHandler, type Ctx } from './router.js';
import { speakTurn, turnOf } from './turn.js';
import { NO, openQuestion, registerTypedTap, shownChoices, YES, type Tap } from './typedTap.js';

/** Said about "is this correct?", besides the usual yes and no. */
const RIGHT = /^\W*((yes|yeah|ok|ஆமா|ஆமாம்|ஆம்)[\s,]+)?(that'?s |that is |it'?s |it is )?(right|correct|ஆமாங்க|ஆமாம்ங்க|கரெக்ட்|கரெக்ட்டு|எஸ்|ஓகே|yes)\W*$/iu;
const WRONG = /^\W*((no|நோ|இல்லை|இல்ல)[\s,]+)?(that'?s |that is |it'?s |it is )?(wrong|incorrect|not (right|correct)|தப்பு|தவறு|நோ|இல்லைங்க|இல்லங்க|no)\W*$/iu;
const yesNo = (s: string): 'yes' | 'no' | undefined => { const x = s.trim(); return YES.test(x) || RIGHT.test(x) ? 'yes' : NO.test(x) || WRONG.test(x) ? 'no' : undefined; };

/** The Yes or No of "is this correct?", if that is what they were just asked. */
async function checkTap(phone: string, said: string): Promise<Tap | undefined> {
  const a = yesNo(said);
  return a && (await shownChoices(phone))[0]?.options.find((o) => o.id.startsWith(`voice:${a}:`));
}
registerTypedTap(async (ctx) => (await checkTap(ctx.phone, ctx.text)) ?? null);

const DAY = 24 * 3600_000;
interface Note { id: number; body: any; at: Date }
async function noteOf(phone: string, file: string): Promise<Note | undefined> {
  const r = (await (await getDb()).query<Note>("select id, body, created_at as at from messages where phone = $1 and direction = 'in' and kind = 'audio' and body->>'file' = $2 order by id desc limit 1", [phone, file])).rows[0];
  return r && { ...r, body: typeof r.body === 'string' ? JSON.parse(r.body) : r.body };
}
/** Kept with the voice note itself: what we heard, and whether they said it was right. */
async function mark(phone: string, file: string, more: Record<string, string>): Promise<void> {
  const n = await noteOf(phone, file);
  if (n) await (await getDb()).query('update messages set body = $2 where id = $1', [n.id, JSON.stringify({ ...n.body, ...more })]);
}

const asText = (ctx: Ctx, text: string): Inbound => ({ phone: ctx.phone, channel: 'sim', kind: 'text', text });
/** The words go on as if they were typed, and what we answer is spoken too. */
async function goOn(ctx: Ctx, text: string, note?: number): Promise<void> {
  const inbound = asText(ctx, text);
  speakTurn(inbound, note);
  await route(inbound);
}

setVoiceHandler(async (ctx) => {
  if (ctx.inbound.kind !== 'audio') return;
  if (PRIVATE_FLOWS.has(ctx.state.flow ?? '')) return ctx.reply(ctx.t('voice_private'));
  const { file } = ctx.inbound;
  // the language of the chat is tried first; the first time, or when we just heard them wrong, both are
  const last = (await (await getDb()).query<{ a: string | null }>("select body->>'answer' as a from messages where phone = $1 and direction = 'in' and kind = 'audio' and body->>'file' <> $2 order by id desc limit 1", [ctx.phone, file])).rows[0];
  const heard = await listen(file, ctx.contact.ref, ctx.lang, last?.a !== 'yes');
  if ('problem' in heard) return ctx.reply(ctx.t(heard.problem === 'long' ? 'voice_long' : 'voice_please_type'));
  const { text } = heard;
  if (!/[\p{L}\p{N}]/u.test(text)) { speakTurn(ctx.inbound); return ctx.reply(ctx.t('voice_unclear')); }
  await mark(ctx.phone, file, { heard: text });
  // a gas leak does not wait for a yes
  if (emergencyOf(text)) return goOn(ctx, text);
  // "yes" or "no" said to a question on their screen is its answer, in the language of the chat
  const a = yesNo(text), asked = a ? await openQuestion(ctx.phone) : undefined;
  const tap = a && ((await checkTap(ctx.phone, text)) ?? (a === 'yes' ? asked?.yes : asked?.no));
  if (tap) { speakTurn(asText(ctx, text)); return route({ phone: ctx.phone, channel: 'sim', kind: 'choice', id: tap.id, title: tap.title }); }
  speakTurn(ctx.inbound);
  // answered in the language they spoke; one or two English words ("plumber") do not make a Tamil chat English
  const lang: Lang = heard.lang === 'en' && ctx.lang === 'ta' && text.split(/\s+/).length < 3 ? 'ta' : heard.lang;
  if (lang !== ctx.lang) { await setLang(ctx.phone, lang); ctx.lang = lang; }
  await ctx.reply({ kind: 'buttons', text: ctx.t('voice_check', { heard: text }), buttons: [
    { id: `voice:yes:${file}`, title: ctx.t('voice_yes') }, { id: `voice:no:${file}`, title: ctx.t('voice_no') }] });
});

registerChoice('voice:', async (ctx, id) => {
  const [, answer, ...rest] = id.split(':');
  const file = rest.join(':');
  const n = await noteOf(ctx.phone, file);
  if (n?.body.answer) return ctx.reply(ctx.t('voice_done')); // tapped twice: nothing is asked for a second time
  const old = !n?.body.heard || clock.now().getTime() - new Date(n.at).getTime() > DAY;
  if (answer === 'yes' && !old && PRIVATE_FLOWS.has(ctx.state.flow ?? '')) return ctx.reply(ctx.t('voice_private')); // they are joining now
  if (n) await mark(ctx.phone, file, { answer: answer === 'yes' ? 'yes' : 'no' });
  if (answer === 'yes' && !old) return goOn(ctx, n!.body.heard, Number(n!.id));
  speakTurn();
  await ctx.reply(ctx.t('voice_again'));
});

/** In a turn that came by voice, each written answer is followed by the same words spoken. Nothing about another person,
 *  no names or numbers, and nothing from a private step goes to the speech service. */
setAfterReply(async (phone, msg, aboutOther) => {
  const turn = turnOf(phone);
  if (!turn?.voice || turn.private || aboutOther || !voiceOn() || !('text' in msg)) return undefined;
  const r = (await (await getDb()).query<{ ref: string; flow: string | null }>(
    'select c.ref, s.flow from contacts c left join conversation_state s on s.phone = c.phone where c.phone = $1', [phone])).rows[0];
  if (!r || PRIVATE_FLOWS.has(r.flow ?? '') || (await redactor(phone))(msg.text.replace(/https?:\/\/\S+/g, '')) !== msg.text.replace(/https?:\/\/\S+/g, '')) return undefined;
  const options = msg.kind === 'buttons' ? `\n${msg.buttons.map((b) => b.title).join(', ')}.` : '';
  const said = await speak(msg.text + options, r.ref);
  return said ? { kind: 'audio', file: said, voice: true } : undefined;
});
