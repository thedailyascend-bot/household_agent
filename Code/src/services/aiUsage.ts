// AI spending: Haiku only, every call recorded (tokens and cost, never the message), and limits the team
// sets on the Settings page: a cost cap per call, a daily and a monthly budget, and calls per person per day.
// There is no off switch: with a key set, the AI reads every chat. Only when a limit is reached (or the AI fails)
// does the chat fall back to the keyword reader / plain menu.
import { getRate } from '../ops/rate.js';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { getDb } from '../db/index.js';

/** US dollars per million tokens (prompts up to 100K tokens). Cache writes cost 1.25x input, cache reads 0.1x. */
export const PRICES: Record<string, { in: number; out: number }> = {
  'claude-haiku-5-5': { in: 0.10, out: 0.50 },
  'claude-haiku-4-5': { in: 1.00, out: 5.00 },
};
export const HAIKU = 'claude-haiku-5-5';
/** Only a Haiku model is ever used: anything else in AI_MODEL is ignored. */
export const aiModel = (): string => (PRICES[config.anthropic.model] ? config.anthropic.model : HAIKU);

export interface AiLimits {
  perCallUsd: number;      // most one call may cost (sets the reply length)
  dailyUsd: number;        // India-time day
  monthlyUsd: number;      // calendar month, India time
  perPersonDaily: number;  // calls one chat user may cause per day: high enough for every message of a long chat, a stop for abuse only
}
export const DEFAULT_LIMITS: AiLimits = { perCallUsd: 0.0005, dailyUsd: 0.5, monthlyUsd: 5, perPersonDaily: 200 };

/** null if fine, else why not. */
export function checkLimits(x: unknown): string | null {
  const l = x as AiLimits;
  if (!l || typeof l !== 'object') return 'Limits are missing';
  const num = (v: unknown, lo: number, hi: number) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  if (!num(l.perCallUsd, 0.00001, 0.01)) return 'Cost per call must be between $0.00001 and $0.01';
  if (!num(l.dailyUsd, 0, 100)) return 'Daily limit must be between $0 and $100';
  if (!num(l.monthlyUsd, 0, 1000)) return 'Monthly limit must be between $0 and $1000';
  if (l.dailyUsd > l.monthlyUsd) return 'The daily limit cannot be more than the monthly limit';
  if (!Number.isInteger(l.perPersonDaily) || l.perPersonDaily < 1 || l.perPersonDaily > 1000) return 'Calls per person per day must be a whole number from 1 to 1000';
  return null;
}

export async function getLimits(): Promise<AiLimits> {
  const db = await getDb();
  const raw = (await db.query<{ value: any }>("select value from settings where key = 'ai_limits'")).rows[0]?.value;
  const saved = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const { enabled, ...kept } = saved ?? {};
  const merged: AiLimits = { ...DEFAULT_LIMITS, ...kept };
  // saved while there was an off switch and 20 calls a person: that switch no longer counts, and the AI reads every message
  if (enabled !== undefined) merged.perPersonDaily = Math.max(Number(merged.perPersonDaily) || 0, DEFAULT_LIMITS.perPersonDaily);
  return checkLimits(merged) ? { ...DEFAULT_LIMITS } : merged;
}

export async function saveLimits(l: AiLimits, admin: string): Promise<AiLimits> {
  const db = await getDb();
  const before = await getLimits();
  const next: AiLimits = { perCallUsd: l.perCallUsd, dailyUsd: l.dailyUsd, monthlyUsd: l.monthlyUsd, perPersonDaily: l.perPersonDaily };
  await db.query("insert into settings (key, value) values ('ai_limits', $1) on conflict (key) do update set value = excluded.value", [JSON.stringify(next)]);
  await audit({ actor: admin, action: 'admin.ai_limits_changed', subjectRef: 'ai_limits', reason: 'AI limits changed on the Settings page', data: { before, after: next } });
  return next;
}

// India time (UTC+5:30, no daylight saving) day and month starts, on the app clock.
const IST = 330 * 60000;
export function periodStarts(now = clock.now()): { day: Date; month: Date } {
  const local = new Date(now.getTime() + IST);
  const day = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - IST;
  const month = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - IST;
  return { day: new Date(day), month: new Date(month) };
}

export const costOf = (model: string, inTok: number, outTok: number, cacheRead = 0, cacheWrite = 0): number => {
  const p = PRICES[model] ?? PRICES[HAIKU];
  return (inTok * p.in + outTok * p.out + cacheRead * p.in * 0.1 + cacheWrite * p.in * 1.25) / 1e6;
};
/** A cautious token estimate before the call (the real count comes back in the reply). */
// still cautious: real requests measured about 4 characters a token (English and JSON); Tamil script is denser
export const estTokens = (chars: number): number => Math.ceil(chars / 3.2) + 10;

/** One look at the photos of someone who is joining (up to two photos). Counted in the daily and monthly limits, not in
 *  the calls of the person's chat; how often is limited in members/autoApprove.ts. */
export const VERIFY_CALL_USD = 0.002;
/** One question of the team in "Ask AI" on the dashboard: the whole picture goes with it. Counted in the daily and monthly limits. */
export const ASSIST_CALL_USD = 0.002;
/** The most one photo can cost in input tokens (Claude's own ceiling per picture). */
export const PHOTO_TOKENS = 4784;
export interface CallPlan { ok: true; maxTokens: number }
export interface Blocked { ok: false; reason: string }

/**
 * Before a call: may it run, and how long may the reply be so the call stays under the per-call cap?
 * wantOut = the reply length this purpose normally needs; minOut = shorter than this is useless.
 */
export async function planCall(contactRef: string | null, inputChars: number, wantOut: number, minOut: number, purpose = '', look = 0): Promise<CallPlan | Blocked> {
  const l = await getLimits();
  const p = PRICES[aiModel()];
  const cap = purpose === 'verify' ? VERIFY_CALL_USD : purpose === 'assistant' ? ASSIST_CALL_USD : l.perCallUsd;
  const inCost = ((estTokens(inputChars) * 1.25 + look) * p.in) / 1e6; // worst case: the instructions are written to the cache
  const roomOut = Math.floor(((cap - inCost) * 1e6) / p.out);
  if (roomOut < minOut) return { ok: false, reason: `Cost per call limit ($${cap}) is too low for this message` };
  const db = await getDb();
  const { day, month } = periodStarts();
  const s = (await db.query<{ today: string; month: string; mine: number }>(
    `select coalesce(sum(cost_usd) filter (where at >= $1), 0) as today, coalesce(sum(cost_usd), 0) as month,
            count(*) filter (where at >= $1 and contact_ref = $3 and status in ('ok', 'error') and purpose <> 'verify')::int as mine
     from ai_calls where at >= $2`, [day, month, contactRef])).rows[0];
  if (Number(s.today) >= l.dailyUsd) return { ok: false, reason: `Daily limit ($${l.dailyUsd}) reached` };
  if (Number(s.month) >= l.monthlyUsd) return { ok: false, reason: `Monthly limit ($${l.monthlyUsd}) reached` };
  if (contactRef && purpose !== 'verify' && s.mine >= l.perPersonDaily) return { ok: false, reason: `This person reached ${l.perPersonDaily} AI calls today` };
  return { ok: true, maxTokens: Math.min(wantOut, roomOut) };
}

export async function recordCall(r: { purpose: string; contactRef: string | null; status: 'ok' | 'error' | 'blocked' | 'reused'; inTok?: number; outTok?: number; cacheRead?: number; cacheWrite?: number; note?: string; ms?: number }): Promise<number> {
  const model = aiModel();
  const cost = costOf(model, r.inTok ?? 0, r.outTok ?? 0, r.cacheRead ?? 0, r.cacheWrite ?? 0);
  const db = await getDb();
  await db.query(
    `insert into ai_calls (at, purpose, model, contact_ref, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, status, note, ms)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [clock.now(), r.purpose, model, r.contactRef, r.inTok ?? 0, r.outTok ?? 0, r.cacheRead ?? 0, r.cacheWrite ?? 0, cost, r.status, r.note?.slice(0, 300) ?? null, r.ms ?? null]);
  return cost;
}

/** Everything the Settings page shows. */
export async function usageReport() {
  const db = await getDb();
  const { day, month } = periodStarts();
  const sum = async (from: Date) => {
    const x = (await db.query<any>(
      `select count(*) filter (where status = 'ok')::int as calls, count(*) filter (where status = 'blocked')::int as blocked,
              count(*) filter (where status = 'error')::int as errors, count(*) filter (where status = 'reused')::int as reused, coalesce(sum(cost_usd), 0) as cost,
              coalesce(sum(input_tokens), 0)::int as "inTok", coalesce(sum(output_tokens), 0)::int as "outTok",
              coalesce(sum(cache_read_tokens), 0)::int as "cacheRead"
       from ai_calls where at >= $1`, [from])).rows[0];
    return { ...x, cost: Number(x.cost), avg: x.calls ? Number(x.cost) / x.calls : 0 };
  };
  const since = new Date(day.getTime() - 13 * 86400000);
  const byDay = (await db.query<any>(
    `select ((at at time zone 'UTC') + interval '330 minutes')::date::text as day,
            count(*) filter (where status = 'ok')::int as calls, count(*) filter (where status = 'blocked')::int as blocked,
            count(*) filter (where status = 'reused')::int as reused, coalesce(sum(cost_usd), 0) as cost
     from ai_calls where at >= $1 group by 1 order by 1 desc`, [since])).rows.map((r) => ({ ...r, cost: Number(r.cost) }));
  const byPurpose = (await db.query<any>(
    `select purpose, count(*) filter (where status = 'ok')::int as calls, count(*) filter (where status = 'blocked')::int as blocked,
            count(*) filter (where status = 'reused')::int as reused, coalesce(sum(cost_usd), 0) as cost
     from ai_calls where at >= $1 group by 1 order by 2 desc`, [month])).rows.map((r) => ({ ...r, cost: Number(r.cost) }));
  const recent = (await db.query<any>(
    `select id, at, purpose, model, contact_ref as "contactRef", input_tokens as "inTok", output_tokens as "outTok",
            cache_read_tokens as "cacheRead", cache_write_tokens as "cacheWrite", cost_usd as cost, status, note, ms
     from ai_calls order by id desc limit 60`)).rows.map((r) => ({ ...r, cost: Number(r.cost) }));
  return {
    keySet: !!config.anthropic.apiKey, model: aiModel(), prices: PRICES[aiModel()], usdToInr: (await getRate()).rate, rateDate: (await getRate()).date,
    limits: await getLimits(), defaults: DEFAULT_LIMITS,
    today: await sum(day), month: await sum(month), byDay, byPurpose, recent,
  };
}
