// The last few messages of a chat, for the AI: short, newest kept, and with nothing personal in it. Phone
// numbers, links and the names of people and shops are taken out, and anything typed while joining as a member
// is never included (contacts.chat_from, migration 0029).
import { getDb } from '../db/index.js';
import { seenUpTo } from './turn.js';

/** Flows where people type personal details. Nothing said there is shown to the AI later. */
export const PRIVATE_FLOWS = new Set(['register', 'support', 'photo', 'appeal', 'jobs', 'hire', 'delete']);
/** Room for the chat in one AI call. A Tamil letter costs about three times an English one. */
const ROOM = 1300, ONE = 230, LAST = 14;
const weight = (s: string) => s.length + 2 * (s.match(/[^\x00-\x7f]/g)?.length ?? 0);

export async function hideChatSoFar(phone: string): Promise<void> {
  const db = await getDb();
  await db.query('update contacts set chat_from = coalesce((select max(id) from messages where phone = $1), 0) where phone = $1', [phone]);
}

/** Takes out of any text what must not reach the AI: names of the people and shops they were shown (or matched
 *  with), their own name, phone numbers and links. */
export async function redactor(phone: string): Promise<(s: string) => string> {
  const db = await getDb();
  const names = (await db.query<{ name: string; role: string }>(
    `select distinct n.name, m.role from alerts a join requests r on r.id = a.request_id join members m on m.id = a.member_id,
       lateral (values (m.full_name), (m.business_name)) n(name)
     where r.seeker_phone = $1 and a.response = 'available' and n.name is not null and length(n.name) > 2`, [phone])).rows
    .sort((a, b) => b.name.length - a.name.length);
  const own = (await db.query<{ name: string | null }>('select display_name as name from contacts where phone = $1', [phone])).rows[0]?.name;
  return (text) => {
    let s = text;
    for (const n of names) s = s.split(n.name).join(n.role === 'shop' ? 'the shop' : 'the worker');
    if (own && own.length > 2) s = s.split(own).join('the customer');
    return s.replace(/https?:\/\/\S+/g, '(link)').replace(/\+?\d[\d\s-]{6,}\d/g, '(number)');
  };
}

/** What was said lately, oldest first, without the message being answered now. '' for a new chat. */
export async function chatHistory(phone: string, redact: (s: string) => string): Promise<string> {
  const db = await getDb();
  const rows = (await db.query<{ direction: string; body: any }>(
    `select m.direction, m.body from messages m join contacts c on c.phone = m.phone
     where m.phone = $1 and m.id > c.chat_from and m.id < $2 order by m.id desc limit ${LAST}`, [phone, seenUpTo(phone)])).rows;
  if (rows[0]?.direction === 'in') rows.shift(); // the message being answered
  const clean = (b: any) => {
    const o = typeof b === 'string' ? JSON.parse(b) : b;
    let s = String(o?.text ?? o?.fallbackText ?? o?.caption ?? o?.title ?? (o?.answer === 'yes' ? o.heard : undefined) ?? (o?.kind === 'location' ? '(a location)' : o?.kind === 'image' ? '(a photo)' : ''));
    s = redact(s).replace(/[*_]/g, '').replace(/\s+/g, ' ').trim();
    return [...s].length > ONE ? `${[...s].slice(0, ONE).join('')}…` : s;
  };
  const lines: string[] = [];
  let used = 0;
  for (const r of rows) {
    const s = clean(r.body);
    if (!s) continue;
    const line = `${r.direction === 'in' ? 'They' : 'You'}: ${s}`;
    used += weight(line);
    if (used > ROOM) break;
    lines.unshift(line);
  }
  return lines.join('\n');
}
