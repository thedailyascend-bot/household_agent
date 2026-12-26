// "Ravi is available [Choose]" answered in words: "ok first one", "2", "Choose", "nearest", "ravi", "not ravi, the
// other one", "ravi vendam, suresh ok". Read by plain rules against the people who are free now; when the words do
// not say which of several, the chat asks with their names. A question ("is Ravi good?") is never a choice.
import { getDb } from '../db/index.js';
import { openRequest, registerAction } from '../conversation/actions.js';
import { registerTypedTap, YES } from '../conversation/typedTap.js';
import type { Ctx } from '../conversation/router.js';
import { named } from '../safety/matches.js';
import { assign } from '../services/engine.js';

interface Free { id: number; name: string; distance_m: number }
async function freeNow(phone: string): Promise<{ requestId: number; free: Free[] } | undefined> {
  const r = await openRequest(phone);
  if (r?.status !== 'offered') return undefined;
  const db = await getDb();
  // in the order the customer saw them
  const free = (await db.query<Free>(`select a.id, coalesce(m.business_name, m.full_name) as name, a.distance_m from alerts a join members m on m.id = a.member_id
    where a.request_id = $1 and a.response = 'available' order by a.responded_at, a.id`, [r.id])).rows.map((x) => ({ ...x, id: Number(x.id) }));
  return free.length ? { requestId: Number(r.id), free } : undefined;
}

const NTH: Array<[RegExp, number]> = [[/\b(first|1st|1|one|mudhal|modhal)\b|முதல்/, 0], [/\b(second|2nd|2|two|rendaavadhu|rendavathu)\b|இரண்டாவது|ரெண்டாவது/, 1], [/\b(third|3rd|3|three|moonavadhu)\b|மூன்றாவது/, 2], [/\b(last|kadaisi)\b|கடைசி/, -1]];
const ANY = /\b(any ?one|anybody|any|either|whoever|yaaravadhu|you choose|your choice)\b|யாராவது/;
const NEAREST = /\b(near(est|by|er)?|close(st|r)?|pakkathula)\b|அருகில்|பக்கத்தில்/;
/** Words that only say "I choose". What is left after them must be names, or it is some other message. */
const FILLER = new Set(('ok okay okey k yes yeah ya yep s sure fine sari seri please pls sir madam anna bro go with take pick choose chose select book confirm send call want wants i i\'ll will need like prefer ' +
  'the that this one person guy man worker shop plumber electrician carpenter painter mechanic him her them is are to me my for and but only just number no choice option good better done venum vendum venam podhum ' +
  'mr mrs who came come let lets give details contact it dont don\'t do vendam vendaam venaam not other another except instead too costly far away').split(' '));
const NOT_HIM = /\b(not|no|don'?t want|dont want|except|without|leave)\s+(the\s+)?$/;
const DROPPED_AFTER = /^\s*(vendam|vendaam|venam|venaam|too costly|too far|is costly|is far|வேண்டாம்)/;

/** Which of the people free now the words choose; 'which' = they choose, but not clearly who; null = another message. */
export function choice(said: string, free: Free[]): Free | 'which' | null {
  const t = said.toLowerCase().replace(/[.!,]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || /[?？]/.test(said) || /\b(how|what|when|why|which|who|does|reviews?|rating|cancel|wait|think\w*|change|tomorrow|today|all|both|cost|price)\b/.test(t) || t.split(' ').length > 9) return null;
  const words = t.match(/[\p{L}\p{M}\p{N}']+/gu) ?? [];
  const yes: Free[] = [], no: Free[] = [];
  let known = 0;
  for (const f of free) {
    const w = words.find((x) => !FILLER.has(x) && named(x, f.name));
    if (!w) continue;
    known += words.filter((x) => named(x, f.name)).length;
    const i = t.indexOf(w);
    (NOT_HIM.test(t.slice(0, i)) || DROPPED_AFTER.test(t.slice(i + w.length)) ? no : yes).push(f);
  }
  const nth = NTH.find(([re]) => re.test(t.replace(/\b(other|another|that|this|not (this|that|the)) one\b/g, ' ').replace(/\b(first|second|third|last|1st|2nd|3rd) one\b/g, '$1')));
  const extra = [ANY, NEAREST, ...NTH.map(([re]) => re)];
  const rest = words.filter((w) => !FILLER.has(w) && !free.some((f) => named(w, f.name)) && !extra.some((re) => re.test(w)));
  if (rest.length) return null; // it says something else as well: read as a message, not as a choice
  if (yes.length === 1) return yes[0]!;
  if (yes.length > 1) return 'which';
  const left = free.filter((f) => !no.includes(f));
  if (no.length) return /\b(other|another|next|ok|yes)\b/.test(t) ? (left.length === 1 ? left[0]! : left.length ? 'which' : null) : null; // only "not Ravi": the change-person question
  if (/\b(not|vendam|vendaam|venaam|don'?t|dont)\b/.test(t) || (/\bno\b/.test(t) && !nth)) return null;
  if (NEAREST.test(t)) return [...free].sort((a, b) => a.distance_m - b.distance_m)[0]!;
  if (nth) return (nth[1] < 0 ? free.at(-1) : free[nth[1]]) ?? 'which';
  if (ANY.test(t)) return free[0]!;
  if (YES.test(said.trim()) || known || /\b(choose|select|book|confirm|pick|take|send|call|want|venum|vendum|ok|okay|yes)\b/.test(t)) return free.length === 1 ? free[0]! : 'which';
  return null;
}

registerAction({
  name: 'choose_person',
  needs: 'text',
  about: 'Someone is free for their open request and they choose one ("the first one", a name, "nearest"). Value: who, in their words.',
  plan: async (ctx, value, picked) => {
    const f = await freeNow(ctx.phone);
    if (!f) return null;
    if (picked) return f.free.some((x) => String(x.id) === picked) ? { arg: picked } : null;
    if (value === '\u0000probe') return { arg: '' };
    const c = choice(ctx.text, f.free) ?? choice(value, f.free);
    if (!c) return null;
    return c === 'which' ? { arg: '', question: ctx.t('pick_which'), which: options(f.free) } : { arg: String(c.id) };
  },
  run: async (ctx, arg) => {
    const f = await freeNow(ctx.phone);
    if (f?.free.some((x) => String(x.id) === arg)) await assign(f.requestId, { alertId: Number(arg), seekerPhone: ctx.phone });
  },
});
const options = (free: Free[]) => free.slice(0, 9).map((x) => ({ arg: String(x.id), title: x.name, about: `${(x.distance_m / 1000).toFixed(1)} km` }));

registerTypedTap(async (ctx: Ctx) => {
  const f = await freeNow(ctx.phone);
  if (!f) return null;
  const c = choice(ctx.text, f.free);
  if (!c) return null;
  if (c !== 'which') return { id: `job:pick:${c.id}`, title: c.name };
  return { id: 'job:which:0', title: ctx.text }; // asks with their names (flows/service.ts)
});
