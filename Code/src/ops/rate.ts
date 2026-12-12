// Rupees per US dollar for showing AI costs: the European Central Bank reference rate via frankfurter.dev
// (free, no key; only the currency pair is sent), checked on the 1st of each month and on demand from the
// dashboard. Until it is fetched, or if it fails, USD_TO_INR from .env is used.
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { enqueue, registerJobHandler } from '../jobs/queue.js';

const JOB = 'ops.rate';
export interface Rate { rate: number; date: string | null; source: 'ecb' | 'env' }

export async function getRate(): Promise<Rate> {
  const db = await getDb();
  const raw = (await db.query<{ value: any }>("select value from settings where key = 'usd_inr'")).rows[0]?.value;
  const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return v?.rate > 0 ? { rate: Number(v.rate), date: v.date ?? null, source: 'ecb' } : { rate: config.anthropic.usdToInr, date: null, source: 'env' };
}

/** Fetches today's rate and saves it. Throws on failure (the saved or .env rate stays). */
export async function refreshRate(actor = 'system', fetcher: typeof fetch = fetch): Promise<Rate> {
  const r = await fetcher('https://api.frankfurter.dev/v1/latest?base=USD&symbols=INR', { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`Rate service answered ${r.status}`);
  const j: any = await r.json();
  const rate = Number(j?.rates?.INR);
  if (!(rate > 40 && rate < 200)) throw new Error('Rate service gave an unusable rate');
  const db = await getDb();
  await db.query(`insert into settings (key, value) values ('usd_inr', $1) on conflict (key) do update set value = excluded.value`,
    [JSON.stringify({ rate, date: String(j.date ?? '').slice(0, 10) || null })]);
  await audit({ actor, action: 'ops.rate_updated', data: { rate, date: j.date } });
  return { rate, date: j.date ?? null, source: 'ecb' };
}

function nextFirst(after: Date): Date {
  const ist = new Date(after.getTime() + 5.5 * 3600_000);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth() + 1, 1, 6, 0) - 5.5 * 3600_000);
}

export async function ensureRateScheduled(after = clock.now()): Promise<void> {
  const db = await getDb();
  if (!(await db.query("select 1 from jobs where key = $1 and status = 'pending'", [JOB])).rows.length) {
    await enqueue({ type: JOB, key: JOB, runAt: nextFirst(after) });
  }
}

registerJobHandler(JOB, async (_p, job) => {
  await ensureRateScheduled(new Date(job.run_at));
  await refreshRate().catch((e) => console.warn(`Exchange rate not updated: ${e.message}`));
});
