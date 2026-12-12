// How much each part of the 100-point score counts, per kind of member. The defaults are the PDF's
// (p5); the team can change them on the dashboard's Stats page (each change is in the legal log).
// Stored in the settings table as 'score_weights'.
import { audit } from '../audit.js';
import { getDb, type Tx } from '../db/index.js';
import { SCORE } from './rules.js';

export const SCORE_ROLES = ['worker', 'shop', 'broker'] as const;
export type ScoreRole = (typeof SCORE_ROLES)[number];
export interface Weights { rating: number; reliability: number; recency: number; response: number }
export const PARTS = ['rating', 'reliability', 'recency', 'response'] as const;

export const DEFAULT_WEIGHTS: Record<ScoreRole, Weights> = {
  worker: { ...SCORE.weights },
  shop: { ...SCORE.weights },
  broker: { rating: 35, reliability: 30, recency: 20, response: 15 },
};

/** What each part means for each kind of member (shown on the dashboard). */
export const PART_LABELS: Record<ScoreRole, Record<keyof Weights, { label: string; help: string }>> = {
  worker: {
    rating: { label: 'Customer stars', help: 'Stars after "Went well". Recent ones count more; the first two low ratings count half.' },
    reliability: { label: 'Finished jobs', help: 'Jobs finished out of jobs taken. A no-show counts twice.' },
    recency: { label: 'Recent activity', help: 'Full while active; falls slowly after 60 days without work.' },
    response: { label: 'Quick replies', help: 'How often they say "Available", and how fast.' },
  },
  shop: {
    rating: { label: 'Customer stars', help: 'Stars after a customer says the shop had the item. Recent ones count more.' },
    reliability: { label: 'Had the item', help: 'Customers who said the shop had it, out of all who answered.' },
    recency: { label: 'Recent activity', help: 'Full while active; falls slowly after 60 days without requests.' },
    response: { label: 'Quick replies', help: 'How often they say "Available", and how fast.' },
  },
  broker: {
    rating: { label: 'Customer stars', help: 'Stars after a customer says this broker helped them find a place.' },
    reliability: { label: 'Called the customer', help: 'Leads where the customer did not say "never contacted me", out of all answered.' },
    recency: { label: 'Recent activity', help: 'Full while active; falls slowly after 60 days without leads or listings.' },
    response: { label: 'Customers helped', help: 'How often customers found a place through this broker (up to 3 brokers share a lead).' },
  },
};

/** null if fine, else why not: whole numbers from 0 to 100 that add up to 100. */
export function checkWeights(w: unknown): string | null {
  if (!w || typeof w !== 'object') return 'Weights are missing';
  const v = PARTS.map((p) => (w as any)[p]);
  if (v.some((n) => !Number.isInteger(n) || n < 0 || n > 100)) return 'Each weight must be a whole number from 0 to 100';
  if (v.reduce((a, b) => a + b, 0) !== 100) return 'The weights must add up to 100';
  return null;
}

export async function getWeights(tx?: Tx): Promise<Record<ScoreRole, Weights>> {
  const db = tx ?? (await getDb());
  const raw = (await db.query<{ value: any }>("select value from settings where key = 'score_weights'")).rows[0]?.value;
  const saved = typeof raw === 'string' ? JSON.parse(raw) : raw ?? {};
  const out = { ...DEFAULT_WEIGHTS };
  for (const r of SCORE_ROLES) if (saved[r] && !checkWeights(saved[r])) out[r] = { ...saved[r] };
  return out;
}

export async function saveWeights(role: ScoreRole, w: Weights, admin: string): Promise<Record<ScoreRole, Weights>> {
  const db = await getDb();
  const before = await getWeights();
  const next = { ...before, [role]: { rating: w.rating, reliability: w.reliability, recency: w.recency, response: w.response } };
  await db.query("insert into settings (key, value) values ('score_weights', $1) on conflict (key) do update set value = excluded.value", [JSON.stringify(next)]);
  await audit({ actor: admin, action: 'admin.score_weights_changed', subjectRef: `weights:${role}`, reason: 'Ranking weights changed on the Stats page',
    data: { role, before: before[role], after: next[role] } });
  return next;
}
