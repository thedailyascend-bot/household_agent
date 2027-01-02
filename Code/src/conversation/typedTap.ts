// Typing the answer works the same as tapping it: "yes", "no", the words on a button, or a row of a list, when the
// chat's last message showed those choices. Nothing is stored: the choices are read from what was just sent.
import { getDb } from '../db/index.js';
import type { Ctx } from './router.js';
import { seenUpTo, turnOf } from './turn.js';

export interface Tap { id: string; title: string }

export const YES = /^(yes|yes yes|yeah|yep|yup|ya|yah|yes ok|ok yes|s|ok|okay|okey|sure|please|pls|plz|please do|yes please|yes do it|do it|do that|go ahead|yes go ahead|fine|correct|haan|ha|aama|aamaa|aam|ama|sari|seri|seringa|saringa|sariya|podunga|pannunga|ஆமா|ஆமாம்|ஆம்|சரி|சரிங்க|பண்ணுங்க|செய்யுங்கள்)([\s,.!]+(sir|madam|anna|akka|bro|pa|please|pls|plz|thanks|yes|ok|do it|go ahead|fast|quick|quickly|soon|now|right now|immediately|asap|urgent|urgently|seekiram|sikiram|venum|வேணும்|சீக்கிரம்|உடனே))*[\s.!,]*$/iu;
export const NO = /^(no|no no|nope|nah|not now|no thanks|no thank you|leave it|no thats fine|(no )*keep (him|her|it|them|this)|vendam|vendaam|venam|venaam|illa|illai|வேண்டாம்|இல்லை|இல்ல)(\s+(sir|madam|anna|akka|bro|pa|please|thanks))?[\s.!,]*$/iu;

const flat = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}₹ ]+/gu, ' ').replace(/\s+/g, ' ').trim();

/** The last message we sent them, as it was sent. */
export async function lastOut(phone: string): Promise<any> {
  const b = (await (await getDb()).query<{ body: any }>("select body from messages where phone = $1 and direction = 'out' and kind <> 'audio' and id < $2 order by id desc limit 1", [phone, seenUpTo(phone)])).rows[0]?.body;
  return typeof b === 'string' ? JSON.parse(b) : b;
}

/** The choices in the messages sent since this person last wrote (newest first). */
export async function shownChoices(phone: string): Promise<{ text: string; options: Tap[] }[]> {
  const db = await getDb();
  const rows = (await db.query<{ body: any }>(
    `select body from messages where phone = $1 and direction = 'out' and id < $2 and id > coalesce(
       (select id from messages where phone = $1 and direction = 'in' and id < $2 order by id desc offset $3 limit 1), 0) order by id desc limit 6`,
    [phone, seenUpTo(phone), turnOf(phone)?.upTo ? 0 : 1])).rows;
  return rows.map((r) => {
    const o = typeof r.body === 'string' ? JSON.parse(r.body) : r.body;
    const options = [...(o?.buttons ?? []), ...(o?.template?.buttons ?? []), ...(o?.sections ?? []).flatMap((x: any) => x.rows ?? [])]
      .filter((x: any) => x?.id && x?.title).map((x: any) => ({ id: String(x.id), title: String(x.title) }));
    return { text: String(o?.text ?? o?.fallbackText ?? ''), options };
  }).filter((m) => m.options.length);
}

/** The "yes" and the "no" of a question asked with buttons, if the last choices are one. */
export async function openQuestion(phone: string): Promise<{ text: string; yes?: Tap; no: Tap } | undefined> {
  for (const m of await shownChoices(phone)) {
    const yes = m.options.filter((o) => o.id.startsWith('act:yes:')), no = m.options.find((o) => o.id === 'act:no');
    // "which one?" has the same thing to do for several people: a yes does not say which
    const does = (o: Tap) => o.id.split(':')[2];
    if (yes.length && no) return { text: m.text, yes: yes.some((o) => o !== yes[0] && does(o) === does(yes[0]!)) ? undefined : yes[0], no };
  }
  return undefined;
}

/** More ways to answer in words, from the feature that asked ("the second one", "not Ravi, the other"). */
const readers: Array<(ctx: Ctx) => Promise<Tap | null>> = [];
export function registerTypedTap(r: (ctx: Ctx) => Promise<Tap | null>): void { readers.push(r); }

/** The button these words stand for, or null: then the message is handled as usual. */
export async function typedTap(ctx: Ctx): Promise<Tap | null> {
  const said = flat(ctx.text);
  if (!said || said.length > 80) return null;
  const shown = await shownChoices(ctx.phone);
  {
    const q = await openQuestion(ctx.phone);
    if (q?.yes && YES.test(ctx.text.trim())) return q.yes;
    if (q && NO.test(ctx.text.trim())) return q.no;
  }
  const same = shown.flatMap((m) => m.options).filter((o) => flat(o.title) === said && !o.id.startsWith('lang:'));
  // the same words on several cards ("Choose" under each worker) do not say which: left to the readers below
  if (new Set(same.map((o) => o.id)).size === 1) return same[0]!;
  for (const r of readers) { const t = await r(ctx); if (t) return t; }
  return null;
}
