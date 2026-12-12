// Protection against one number flooding the chat (a person or a script): more than 15 messages in a minute,
// or 300 in a day, and further messages are not acted on (told once), so workers are never spammed with
// requests. And at most 10 new requests a day per person.
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { raiseTeamAlert, istDay } from './teamAlerts.js';

export const PER_MINUTE = 15, PER_DAY = 300, REQUESTS_PER_DAY = 10;
const seen = new Map<string, { times: number[]; day: string; dayCount: number; quietUntil: number; dayWarned: boolean }>();

/** 'ok' = handle it; 'warn' = the first message over a limit (tell them once); 'drop' = ignore it. */
export function floodCheck(phone: string): 'ok' | 'warn' | 'drop' {
  const now = clock.now().getTime();
  const day = istDay();
  const s = seen.get(phone) ?? { times: [], day, dayCount: 0, quietUntil: 0, dayWarned: false };
  if (s.day !== day) { s.day = day; s.dayCount = 0; s.dayWarned = false; }
  s.times = s.times.filter((t) => now - t < 60_000);
  s.times.push(now);
  s.dayCount++;
  seen.set(phone, s);
  if (seen.size > 5000) for (const [k, v] of seen) if (!v.times.length || now - v.times.at(-1)! > 60_000) seen.delete(k);
  if (s.dayCount > PER_DAY) { if (s.dayWarned) return 'drop'; s.dayWarned = true; }
  else if (s.times.length > PER_MINUTE) { if (now < s.quietUntil) return 'drop'; s.quietUntil = now + 60_000; }
  else return 'ok';
  void raiseTeamAlert('error', `flood:${istDay()}`, 'A number sent far too many messages', 'Messages over the limit were not acted on. See the Chats page.');
  return 'warn';
}

/** Requests this person started today (India time). */
export async function requestsToday(phone: string): Promise<number> {
  const db = await getDb();
  const ist = new Date(clock.now().getTime() + 5.5 * 3600_000);
  const start = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - 5.5 * 3600_000);
  return Number((await db.query<{ n: number }>('select count(*)::int as n from requests where seeker_phone = $1 and created_at >= $2', [phone, start])).rows[0]!.n);
}

/** Forget counts (tests). */
export function resetFlood(): void { seen.clear(); }
