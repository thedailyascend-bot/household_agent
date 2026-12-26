// Before any answer goes out, the AI reads what the person just wrote or tapped and the fixed message we prepared
// for it. It sends that message as it is, or says the same thing in better words (the buttons stay). What it may
// never touch goes out exactly as written: safety, prices, links, phone numbers, the privacy notice, anything
// about another person, and everything while joining or writing to the team (none of that reaches the AI).
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { setBeforeReply } from '../messaging/outbox.js';
import type { Outbound } from '../messaging/types.js';
import { aiBetterWords, aiOn } from '../services/ai.js';
import { PLACES } from '../services/places.js';
import { tradesIn } from '../services/understand.js';
import { chatHistory, PRIVATE_FLOWS, redactor } from './history.js';
import { turnOf } from './turn.js';

/** Urgent: sent at once, word for word. */
const URGENT = /⚠️|\b(112|108|101|181|1098|1906|14416)\b/;
const FIXED = /₹|https?:|\d{7,}|[✅📞•]|\b(privacy|verified|report|complaint|strike|appeal|delete|payment|refund|plan)\b|தனியுரிமை|புகார்|சரிபார்/iu;
const LONGEST = 320;
const words = (s: string) => s.match(/"[^"]+"|\d+|\b[A-Z]{2,}(?: [A-Z]{2,})*\b/g) ?? [];

/** The AI's words are used only if they say the same: nothing dropped, nothing made up. */
export function saysTheSame(better: string, ours: string, known: string): boolean {
  const all = `${ours}\n${known}`, low = better.toLowerCase();
  if (better.length < 3 || better.length > Math.max(260, ours.length * 1.3)) return false;
  if (URGENT.test(better) || FIXED.test(better)) return false;
  if (ours.includes('?') !== better.includes('?')) return false;
  if ((better.match(/\b(until|(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:mon|tue|wed|thu|fri|sat|sun) \d)/gi) ?? []).some((w) => !ours.toLowerCase().includes(w.toLowerCase()))) return false; // a day we did not say
  if (/\btold\b/i.test(ours) && !/\btold\b|\b(have|has) (let|informed)\b/i.test(better)) return false; // what was done stays said as done
  if (words(ours).some((w) => !better.includes(w)) || (better.match(/\d+/g) ?? []).some((n) => !all.includes(n))) return false;
  if (/\blike\b|for example|உதாரணம்/i.test(ours) && !/\blike\b|for example|உதாரணம்|போல/i.test(better)) return false; // the example helps them write
  const places = PLACES.map((p) => p.name.toLowerCase());
  if (places.some((p) => ours.toLowerCase().includes(p) && !low.includes(p)) || places.some((p) => low.includes(p) && !all.toLowerCase().includes(p))) return false;
  if (tradesIn(better).some((x) => !tradesIn(all).includes(x))) return false;
  const tamil = (s: string) => /[\u0B80-\u0BFF]/.test(s);
  return tamil(better) === tamil(ours);
}

async function better(phone: string, msg: Outbound, said: string): Promise<Outbound> {
  if (!('text' in msg) || msg.text.length > LONGEST || FIXED.test(msg.text)) return msg;
  const c = (await (await getDb()).query<{ consented_at: Date | null; ref: string; lang: 'en' | 'ta'; flow: string | null }>(
    'select k.consented_at, k.ref, k.lang, s.flow from contacts k left join conversation_state s on s.phone = k.phone where k.phone = $1', [phone])).rows[0];
  if (!c?.consented_at || PRIVATE_FLOWS.has(c.flow ?? '')) return msg;
  const redact = await redactor(phone);
  if (redact(msg.text) !== msg.text) return msg;
  const history = (await chatHistory(phone, redact)).split('\n').slice(-5).join('\n');
  const theirs = redact(said).slice(0, 400);
  const buttons = msg.kind === 'buttons' ? msg.buttons.map((b) => b.title) : msg.kind === 'list' ? [msg.buttonLabel] : [];
  const text = await aiBetterWords({ said: theirs, ours: msg.text, history, buttons, lang: c.lang, who: c.ref });
  return text && saysTheSame(text, msg.text, `${history}\n${theirs}`) ? { ...msg, text } : msg;
}

setBeforeReply(async (phone, msg, aboutOther) => {
  const turn = turnOf(phone);
  if (!turn || turn.answered) return msg;
  turn.answered = true;
  if ('text' in msg && URGENT.test(msg.text)) return msg; // a gas leak does not wait two seconds
  const i = turn.inbound, said = i.kind === 'text' ? i.text : i.kind === 'choice' ? i.title : i.kind === 'image' ? '(a photo)' : i.kind === 'location' ? '(their location)' : '';
  let out = msg;
  if (config.aiReadsReplies && aiOn() && !turn.aiRead && !turn.private && !aboutOther && said) {
    try { out = await better(phone, msg, said); } catch (e) { console.warn('Reply not read by the AI:', (e as Error).message); }
  }
  const left = turn.at + config.replyPauseMs - Date.now();
  if (left > 0) await new Promise((r) => setTimeout(r, left));
  return out;
});
