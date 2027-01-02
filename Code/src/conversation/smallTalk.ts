// Thanks, ok, bye, "super": a short warm reply by plain rules (no AI, no menu, never "did not understand").
// Runs only at a free step (nothing is waiting for typed words), after the actions, so a typed "ok" still
// answers a yes/no question the chat asked.
import { getDb } from '../db/index.js';
import { openRequestOf } from '../services/engine.js';
import { registerDirectText, registerSureText } from './router.js';
import { seenUpTo } from './turn.js';

const TAIL = String.raw`(\s+(so much|a lot|very much|again|sir|madam|mam|maam|bro|anna|akka|ji|da|pa|team|dear))*`;
const THANKS = new RegExp(String.raw`^((ok(ay|ey)?|k|kk|fine|super|great|good|nice|cool|sure|alright|got it|noted|sari|seri)[\s,.!]*)?(thanks?|thank\s*(you|u)|thx|tq|ty|tnx|thanku|nandri|nanri|romba nandri)${TAIL}[\s.!]*$|^(நன்றி|ரொம்ப நன்றி)[\s.!]*$`, 'i');
const BYE = new RegExp(String.raw`^((ok(ay)?|thanks?|thank\s*(you|u))[\s,.!]*)?(bye|bye bye|good ?night|gn|see you|take care|tata)${TAIL}[\s.!]*$`, 'i');
const OKAY = new RegExp(String.raw`^(ok(ay|ey)?|k|kk|okie|hmm+|alright|fine|got it|noted|understood|sari|seri|saringa|seringa|done|super|great|good|nice|cool|perfect|wow)${TAIL}[\s.!]*$|^(சரி|சரிங்க|புரிந்தது)[\s.!]*$`, 'i');

const TWICE = /^(ok(ay)?|k|fine|sari|seri|good|super|great)[\s,]+(ok(ay)?|fine|sir|sari|seri|good|super|got it|no problem)[\s.!]*$/i;
/** "no leave it", "never mind", with nothing waiting for an answer: they are done, so no list of choices. */
const LEAVE = /^((ok(ay)?|no|nah)[\s,]*)*(leave it|never ?mind|nothing( now| else)?|no problem|that'?s all|vidunga|paravaill?a|paravala)[\s.!]*(thanks?|sir|madam)?[\s.!]*$|^(பரவாயில்லை|விடுங்க)[\s.!]*$/i;

export function smallTalkOf(text: string): 'thanks' | 'bye' | 'ok' | null {
  const t = text.trim().replace(/\s+/g, ' ').replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '').trim();
  if (!t) return /^\s*(👍|👌|🙏|😊|🙂|❤|✅)/u.test(text) ? 'ok' : null; // only a thumbs up
  if (t.length > 60) return null;
  if (THANKS.test(t)) return 'thanks';
  if (BYE.test(t)) return 'bye';
  if (OKAY.test(t) || TWICE.test(t)) return 'ok';
  return null;
}

registerDirectText(async (ctx) => {
  const kind = smallTalkOf(ctx.text) ?? (LEAVE.test(ctx.text.trim()) && !(await openRequestOf(ctx.phone)) ? 'ok' : null);
  if (!kind) return false;
  if (LEAVE.test(ctx.text.trim())) await ctx.clearState(); // the search or question on screen is over too
  await ctx.reply(ctx.t(kind === 'thanks' ? 'st_thanks' : kind === 'bye' ? 'st_bye' : 'st_ok'));
  return true;
});

// "thanks" right after "he is not coming": the two ways out stay under our answer, they may still need them.
registerSureText(async (ctx) => {
  const kind = smallTalkOf(ctx.text);
  if (!kind || kind === 'bye') return false;
  const last = (await (await getDb()).query<{ body: any }>("select body from messages where phone = $1 and direction = 'out' and kind <> 'audio' and id < $2 order by id desc limit 1", [ctx.phone, seenUpTo(ctx.phone)])).rows[0]?.body;
  if (last?.kind !== 'buttons' || !last.buttons?.some((b: any) => /^act:yes:change_person(_go)?:/.test(b.id)) || !last.buttons.some((b: any) => /^rep:/.test(b.id))) return false;
  await ctx.reply({ kind: 'buttons', text: ctx.t('st_still_there'), buttons: last.buttons });
  return true;
}, 2);
