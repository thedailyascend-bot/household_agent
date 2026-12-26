// Which booking are they talking about? Someone can have a plumber and an electrician booked on the same day, so
// a complaint, a cancel, a "where is he?" or a "work is done" must land on the right person. Read from the name or
// the trade in their words; when it is still unclear, the chat asks which one, it never guesses.
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { requestById, type LastRequest, type Which } from '../conversation/actions.js';
import type { Ctx } from '../conversation/router.js';
import { distance } from '../services/places.js';
import { mentionsWork } from '../services/understand.js';
import { RULES } from './rules.js';

const DAY = 86400_000;
/** Bookings older than this are not offered as "which one?"; the newest one always counts. */
const FRESH_DAYS = 7;

export interface Match extends LastRequest { name: string; slug: string }

/** Their matches not yet answered for (no outcome, not reported), within the report window, newest first. */
export async function openMatches(phone: string, replaced = false): Promise<Match[]> {
  const db = await getDb();
  const rows = (await db.query<{ id: number; name: string; slug: string }>(
    `select q.id, coalesce(m.business_name, m.full_name) as name, c.slug from requests q
     join members m on m.id = q.assigned_member_id join categories c on c.id = q.category_id
     where q.seeker_phone = $1 and ${replaced ? "q.status = 'cancelled' and q.closed_reason = 'changed_person'" : "q.status = 'assigned'"} and q.assigned_at > $2 and q.outcome is null
       and not exists (select 1 from reports x where x.request_id = q.id and x.reporter_phone = $1)
     order by q.assigned_at desc limit 10`, [phone, new Date(clock.now().getTime() - RULES.reportDays * DAY)])).rows;
  const out: Match[] = [];
  for (const row of rows) {
    const r = await requestById(phone, Number(row.id));
    if (r) out.push({ ...r, id: Number(r.id), name: row.name, slug: row.slug });
  }
  return out;
}

/** For a complaint: their bookings, or, when the words name someone they already swapped for another person, that
 *  one ("Senthil was rude" after Karthik took over). Never put on the person they have now. */
export async function complaintMatches(phone: string, text: string): Promise<Match[]> {
  const now = await openMatches(phone);
  if (pointsAt(text, now).some((m) => named(notThese(text), m.name))) return now;
  const before = (await openMatches(phone, true)).filter((m) => named(notThese(text), m.name));
  return before.length ? before.slice(0, 1) : now;
}
/** "not karthik, senthil": the name after "not" is left out. */
const notThese = (text: string): string => text.replace(/\b(?:not|do ?n[o']?t (?:record|block|report)|dont (?:record|block|report)|instead of|except)\s+[\p{L}\p{M}]+/giu, ' ');

/** The latest one (the caller has no words to go by). */
export async function latestMatch(phone: string): Promise<Match | undefined> { return (await openMatches(phone))[0]; }

/** Words in a shop's name that say nothing about which shop. */
const COMMON = new Set(['the', 'and', 'sri', 'shri', 'shree', 'shop', 'store', 'stores', 'traders', 'hardware', 'hardwares', 'electricals', 'electrical',
  'medical', 'medicals', 'stationery', 'agency', 'agencies', 'enterprises', 'mart', 'new', 'das']);
/** Is this person or shop named in the words ("ravi", "Ravi Kumar", "suresh" for Suresh Babu)? */
export function named(text: string, name: string): boolean {
  const said = text.toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? [];
  const parts = (name.toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? []).filter((p) => p.length >= 3 && !COMMON.has(p));
  return parts.some((p) => said.some((w) => w === p || (p.length >= 5 && w.length >= 5 && w[0] === p[0] && distance(w, p) <= 1)));
}

const TITLES: Record<string, RegExp> = {
  plumber: /\bpl[uo]mm?b\w*|பிளம்ப/i, electrician: /\belectric\w*|\belectrision\b|எலக்ட்ரீ/i, ac: /\b(ac|a\/c|air ?con\w*)\b|ஏசி/i,
  carpenter: /\bcarp[ea]nt\w*|\bthachar\b|தச்ச/i, painter: /\bpainter\b|பெயிண்ட/i,
};
/** The ones the words are about: by name, else by trade, else by the job. All of them when the words do not say. */
export function meant<T extends { name: string; slug: string; module: string }>(text: string, all: T[]): T[] {
  const byName = all.filter((m) => named(text, m.name));
  if (byName.length) return byName;
  const byTrade = all.filter((m) => m.module === 'service' && TITLES[m.slug]?.test(text));
  if (byTrade.length) return byTrade;
  if (/\b(shop|kadai|store|medical|pharmacy)\b|கடை/i.test(text)) { const shops = all.filter((m) => m.module === 'shop'); if (shops.length) return shops; }
  const byWork = all.filter((m) => mentionsWork(text, m.module as 'service' | 'shop', m.slug));
  return byWork.length ? byWork : all;
}
/** Do the words name one of these people, shops or trades outright? */
export const pointsAt = <T extends { name: string; slug: string; module: string }>(text: string, all: T[]): T[] => {
  const at = (s: string) => all.filter((m) => named(s, m.name) || (m.module === 'service' && TITLES[m.slug]?.test(s)));
  const sure = at(notThese(text));
  return sure.length ? sure : at(text);
};

/** Old bookings nobody asked about are left out, so a "which one?" lists only what is going on now. */
export function current(all: Match[]): Match[] {
  const since = clock.now().getTime() - FRESH_DAYS * DAY;
  return all.filter((m, i) => i === 0 || new Date(m.assigned_at ?? 0).getTime() > since);
}
/** The one booking the message is about; or several, to ask which. picked: the one they tapped. */
export function whichMatch(text: string, all: Match[], picked?: string): { one?: Match; many?: Match[] } {
  if (picked) return { one: all.find((m) => String(m.id) === picked) };
  const byWords = pointsAt(text, all); // an older one counts too, if they name it
  const list = byWords.length ? byWords : meant(text, current(all));
  return list.length <= 1 ? { one: list[0] } : { many: list };
}
export const whichOptions = (ctx: Ctx, list: Match[]): Which[] => list.slice(0, 9).map((m) => ({ arg: String(m.id), title: m.name, about: ctx.lang === 'ta' ? m.name_ta : m.name_en }));
