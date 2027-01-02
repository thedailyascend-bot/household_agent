// What we know about one person, worked out from what is already kept (their requests, their last messages, the key
// events in memory.ts): where they usually need help, what for, how it went, and how they write. Nothing new is
// stored, so it is always up to date, it goes with DELETE MY DATA, and it ends when the messages do (retention).
// Used three ways: in the greeting, by the AI with every message (no names or numbers), and on the Chats page.
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { t, type Lang, type TextKey } from '../i18n.js';
import { detectTanglish } from './writing.js';

interface Past { cat: string; cat_ta: string; module: string; area: string | null; urgency: string; status: string; outcome: string | null; days: number }
async function pastOf(phone: string): Promise<Past[]> {
  return (await (await getDb()).query<Past>(`select c.name_en as cat, c.name_ta as cat_ta, r.module, r.location_name as area, r.urgency, r.status, r.outcome,
      floor(extract(epoch from ($2::timestamptz - r.created_at)) / 86400)::int as days
    from requests r join categories c on c.id = r.category_id where r.seeker_phone = $1 order by r.id desc limit 20`, [phone, clock.now()])).rows;
}
const most = (xs: string[]): [string, number][] => [...xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]);

/** How they write, from their last messages: length, language mix, emoji. '' until they have written a few. */
export function writingStyle(texts: string[]): string {
  const real = texts.map((x) => x.trim()).filter((x) => x.length > 1 && /\p{L}/u.test(x));
  if (real.length < 3) return '';
  const words = real.map((x) => x.split(/\s+/).length).sort((a, b) => a - b), mid = words[Math.floor(words.length / 2)]!;
  const share = (f: (x: string) => boolean) => real.filter(f).length / real.length;
  const lang = share((x) => /[\u0B80-\u0BFF]/.test(x)) > 0.5 ? 'Tamil script' : share(detectTanglish) >= 0.3 ? 'Tamil in English letters, mixed with English' : 'simple English';
  return [mid <= 4 ? 'very short messages' : mid <= 12 ? 'short sentences' : 'long messages with detail', lang,
    share((x) => /\p{Extended_Pictographic}/u.test(x)) >= 0.3 ? 'uses emojis' : '', share((x) => /\b(please|pls|kindly|sir|madam)\b|தயவு/i.test(x)) >= 0.3 ? 'polite and formal' : '',
    share((x) => /\b(bro|da|machi|dude|anna|akka)\b/i.test(x)) >= 0.3 ? 'casual, like a friend' : ''].filter(Boolean).join(', ');
}

/** Short lines about them, newest facts first. No names, numbers or exact places. */
export async function whatWeKnow(phone: string): Promise<string[]> {
  const past = await pastOf(phone);
  const lines: string[] = [];
  const areas = most(past.map((p) => p.area).filter((x): x is string => !!x));
  if (areas[0] && areas[0][1] >= 2) lines.push(`Usually needs help in ${areas[0][0]}`);
  const cats = most(past.map((p) => p.cat)).slice(0, 3);
  if (past.length >= 2) lines.push(`Asked before: ${cats.map(([c, n]) => (n > 1 ? `${c} (${n} times)` : c)).join(', ')}`);
  const good = past.find((p) => p.outcome === 'completed'), bad = past.find((p) => p.outcome && p.outcome !== 'completed');
  if (good) lines.push(`Happy with: ${good.cat}, ${good.days <= 0 ? 'today' : `${good.days} days ago`}`);
  if (bad) lines.push(`Went wrong: ${bad.cat} (${bad.outcome === 'no_show' ? 'did not come' : 'a problem'}), ${bad.days <= 0 ? 'today' : `${bad.days} days ago`}`);
  if (past.length >= 3 && past.filter((p) => p.urgency === 'now').length / past.length > 0.6) lines.push('Usually needs someone at once');
  const said = (await (await getDb()).query<{ s: string }>(`select m.body->>'text' as s from messages m join contacts c on c.phone = m.phone
    where m.phone = $1 and m.direction = 'in' and m.kind = 'text' and m.id > c.chat_from order by m.id desc limit 12`, [phone])).rows.map((r) => r.s ?? '');
  const style = writingStyle(said);
  if (style) lines.push(`How they write: ${style}`);
  return lines;
}

/** Hour of the day in India: 0-23. */
const hour = (at = clock.now()) => new Date(at.getTime() + 330 * 60_000).getUTCHours();
/** "Good morning", "காலை வணக்கம்"; late at night a plain hello. */
export function hello(lang: Lang, at = clock.now()): string {
  const h = hour(at);
  return t(lang, h >= 4 && h < 12 ? 'hello_morning' : h >= 12 && h < 16 ? 'hello_afternoon' : h >= 16 && h < 21 ? 'hello_evening' : 'hello_any');
}

/** The greeting for "hi": by the time of day, with their first name and what we last did for them, once we know them. */
export async function greeting(phone: string, lang: Lang): Promise<string> {
  const db = await getDb();
  const c = (await db.query<{ name: string | null; ok: Date | null }>('select display_name as name, consented_at as ok from contacts where phone = $1', [phone])).rows[0];
  const last = c?.ok ? (await pastOf(phone))[0] : undefined;
  if (!last) return `${hello(lang)}! ${t(lang, 'welcome')}`;
  const first = c?.name?.trim().split(/\s+/)[0] ?? '';
  const name = /^[\p{L}\p{M}]{3,15}$/u.test(first) ? `, ${first}` : '';
  const key: TextKey | undefined = ['searching', 'offered'].includes(last.status) ? 'mem_open'
    : last.outcome === 'completed' && last.days <= 45 ? 'mem_done' : last.status === 'assigned' && !last.outcome && last.days <= 3 ? 'mem_booked' : undefined;
  return `${hello(lang)}${name}! ${key ? t(lang, key, { category: lang === 'ta' ? last.cat_ta : /^AC/.test(last.cat) ? last.cat : last.cat.toLowerCase() }) : t(lang, 'mem_back')} ${t(lang, 'mem_ask')}`;
}
