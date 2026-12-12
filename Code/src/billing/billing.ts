// Billing core (PDF p1, p7, p8): who must pay, and charging at the moment details are released.
//
// Entitlement, in order (first match wins):
//   1. master switch BILLING_ENABLED off, or the member's category not 'on'        -> grace (free, full)
//   2. this member's own notice not delivered 30+ days ago (PDF p8 "30 days' notice") -> grace
//   3. this member's ESTIMATED earnings in the last 30 days under 10x the fee (PDF p1) -> grace
//   4. monthly membership paid                                                       -> monthly
//   5. wallet balance covers the per-use rate                                        -> wallet
//   6. free-tier allowance left this week (2 jobs / 2 referrals)                     -> free_tier
//   7. otherwise                                                                     -> blocked (not asked)
// Customers are never charged: every money row needs a member.
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { getDb, type Tx } from '../db/index.js';
import { registerDeletionHook } from '../privacy/delete.js';
import { BROKER_LEAD_VALUE, DEFAULT_JOB_VALUE, JOB_VALUE, SHOP_REFERRAL_VALUE } from '../reports/rates.js';
import { EARLY_DISCOUNT_PCT, FREE, MONTHLY, NOTICE_DAYS, PRICE_LOCK_MONTHS, TEN_X, WALLET, type BillRole } from './rules.js';

const DAY = 86400_000;
export type Mode = 'grace' | 'monthly' | 'wallet' | 'free_tier' | 'blocked';

export interface BillingRow { role: BillRole; status: 'off' | 'announced' | 'on'; announced_at: Date | null; charging_from: Date | null }

export async function categories(db: Tx): Promise<Map<BillRole, BillingRow>> {
  return new Map((await db.query<BillingRow>('select role, status, announced_at, charging_from from billing_categories')).rows.map((r) => [r.role, r]));
}

/** Is this role being charged right now? (master switch AND category on AND its date reached) */
export async function charging(db: Tx, role: BillRole): Promise<boolean> {
  if (!config.billingEnabled) return false;
  const c = (await categories(db)).get(role);
  return !!c && c.status === 'on' && (!c.charging_from || new Date(c.charging_from) <= clock.now());
}

// ---------------------------------------------------------------- wallet ledger
export async function balance(db: Tx, memberRef: string): Promise<number> {
  const r = (await db.query<{ b: number }>('select balance_after as b from wallet_ledger where member_ref = $1 order by id desc limit 1', [memberRef])).rows[0];
  return r ? Number(r.b) : 0;
}

/** Appends a ledger row (inside tx). Debits never take the balance below zero; an item is charged once. */
export async function ledger(tx: Tx, m: { id: number; ref: string }, kind: 'topup' | 'charge' | 'adjustment', amount: number, itemKey: string | null, paymentId?: number): Promise<{ ok: boolean; balance: number }> {
  if (!Number.isInteger(amount) || amount === 0) throw new Error('Ledger amounts are whole, non-zero rupees');
  // Lock the member first: on real Postgres a top-up and a charge at the same moment must not lose one another.
  await tx.query('select id from members where ref = $1 for update', [m.ref]);
  const before = await balance(tx, m.ref);
  if (itemKey && (await tx.query('select 1 from wallet_ledger where member_ref = $1 and item_key = $2', [m.ref, itemKey])).rows.length) {
    return { ok: true, balance: before }; // already charged for this item
  }
  const after = before + amount;
  if (after < 0) return { ok: false, balance: before };
  await tx.query(
    `insert into wallet_ledger (member_id, member_ref, kind, amount, item_key, payment_id, balance_after, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [m.id, m.ref, kind, amount, itemKey, paymentId ?? null, after, clock.now()]);
  return { ok: true, balance: after };
}

// ---------------------------------------------------------------- prices
/** What this member pays a month: intro price locked 6 months, permanent early-member discount (PDF p8). */
export async function monthlyPrice(db: Tx, memberId: number): Promise<{ price: number; early: boolean; locked: boolean }> {
  const m = (await db.query<any>('select role, verified_at from members where id = $1', [memberId])).rows[0];
  const base = MONTHLY[m.role as keyof typeof MONTHLY];
  const ms = (await db.query<any>('select price, price_locked_until, early_member from memberships where member_id = $1', [memberId])).rows[0];
  if (ms && ms.price_locked_until && new Date(ms.price_locked_until) > clock.now()) return { price: Number(ms.price), early: ms.early_member, locked: true };
  const cat = (await categories(db)).get(m.role);
  const early = ms?.early_member ?? (!!cat?.announced_at && !!m.verified_at && new Date(m.verified_at) < new Date(cat.announced_at));
  return { price: Math.round(base * (early ? (100 - EARLY_DISCOUNT_PCT) / 100 : 1)), early, locked: false };
}
export const priceLockUntil = () => new Date(clock.now().getTime() + PRICE_LOCK_MONTHS * 30 * DAY);

// ---------------------------------------------------------------- entitlement
/** ESTIMATED earnings in the last 30 days (the 10x rule's yardstick). */
async function estimatedLast30(db: Tx, memberId: number): Promise<number> {
  const since = new Date(clock.now().getTime() - 30 * DAY);
  const r = (await db.query<any>(
    `select m.role, c.slug,
       (select count(*)::int from requests q where q.assigned_member_id = m.id and q.assigned_at >= $2 and q.outcome is distinct from 'no_show') as won,
       (select count(*)::int from lead_recipients x join leads l on l.id = x.lead_id where x.member_id = m.id and x.delivery = 'sent' and l.created_at >= $2) as leads
     from members m left join categories c on c.id = m.category_id where m.id = $1`, [memberId, since])).rows[0];
  if (!r) return 0;
  return r.role === 'worker' ? r.won * (JOB_VALUE[r.slug] ?? DEFAULT_JOB_VALUE) : r.role === 'shop' ? r.won * SHOP_REFERRAL_VALUE : r.role === 'broker' ? r.leads * BROKER_LEAD_VALUE : 0;
}

export async function entitlement(db: Tx, memberId: number): Promise<Mode> {
  const m = (await db.query<{ id: number; ref: string; role: BillRole }>('select id, ref, role from members where id = $1', [memberId])).rows[0];
  if (!m || m.role === 'owner' || !(await charging(db, m.role))) return 'grace';
  const notice = (await db.query<{ delivered_at: Date | null }>('select delivered_at from billing_notices where member_id = $1 and role = $2', [m.id, m.role])).rows[0];
  if (!notice?.delivered_at || new Date(notice.delivered_at).getTime() > clock.now().getTime() - NOTICE_DAYS * DAY) return 'grace';
  // PDF p1 "has already earned": once crossed, the 10x mark is recorded and stays.
  const reached = (await db.query<{ at: Date | null }>('select ten_x_reached_at as at from members where id = $1', [m.id])).rows[0]?.at;
  if (!reached) {
    const fee = MONTHLY[m.role as keyof typeof MONTHLY];
    if ((await estimatedLast30(db, m.id)) < TEN_X * fee) return 'grace';
    await db.query('update members set ten_x_reached_at = $2 where id = $1 and ten_x_reached_at is null', [m.id, clock.now()]);
  }
  const ms = (await db.query<{ paid_until: Date | null }>('select paid_until from memberships where member_id = $1', [m.id])).rows[0];
  if (ms?.paid_until && new Date(ms.paid_until) > clock.now()) return 'monthly';
  const rate = WALLET[m.role as 'worker' | 'shop' | 'broker'];
  if ((await balance(db, m.ref)) >= rate) return 'wallet';
  const limit = m.role === 'worker' ? FREE.workerJobsPerWeek : m.role === 'shop' ? FREE.shopReferralsPerWeek : 0;
  const used = Number((await db.query<{ n: number }>(
    "select count(*)::int as n from releases where member_ref = $1 and mode = 'free_tier' and created_at > $2",
    [m.ref, new Date(clock.now().getTime() - 7 * DAY)])).rows[0].n);
  return used < limit ? 'free_tier' : 'blocked';
}

/**
 * Releasing details for one item (a matched job/referral, or an unlocked lead), inside the caller's tx.
 * Charges the wallet if that is how the member pays. Idempotent per member + item.
 */
export async function release(tx: Tx, memberId: number, itemKey: string, opts: { strict?: boolean } = {}): Promise<{ mode: Mode; amount: number; balance?: number }> {
  const m = (await tx.query<{ id: number; ref: string; role: BillRole }>('select id, ref, role from members where id = $1', [memberId])).rows[0];
  if (!m) return { mode: 'grace', amount: 0 };
  const done = (await tx.query<{ mode: Mode; amount: number }>('select mode, amount from releases where member_ref = $1 and item_key = $2', [m.ref, itemKey])).rows[0];
  if (done) return { mode: done.mode, amount: Number(done.amount) };
  let mode = await entitlement(tx, m.id);
  let amount = 0, bal: number | undefined;
  if (mode === 'wallet') {
    const rate = WALLET[m.role as 'worker' | 'shop' | 'broker'];
    const r = await ledger(tx, m, 'charge', -rate, itemKey);
    if (r.ok) { amount = rate; bal = r.balance; } else mode = opts.strict ? 'blocked' : 'grace'; // never below zero
  }
  // strict (a member asking to unlock something): no funds, no release, nothing recorded.
  if (opts.strict && (mode === 'blocked' || mode === 'free_tier')) return { mode: 'blocked', amount: 0 };
  if (mode === 'blocked') mode = 'grace'; // at match time a customer is never left without details; recorded for the owner
  await tx.query('insert into releases (member_id, member_ref, item_key, mode, amount, created_at) values ($1, $2, $3, $4, $5, $6)',
    [m.id, m.ref, itemKey, mode, amount, clock.now()]);
  if (mode !== 'grace' || (await charging(tx, m.role))) {
    await audit({ actor: 'system', action: 'billing.release', subjectRef: m.ref, reason: mode, data: { item: itemKey, amount } }, tx);
  }
  return { mode, amount, balance: bal };
}

/** A house owner pays the one-time listing fee: owner billing on AND their own notice is 30+ days old. */
export async function ownerMustPay(db: Tx, memberId: number): Promise<boolean> {
  if (!(await charging(db, 'owner'))) return false;
  const n = (await db.query<{ delivered_at: Date | null }>("select delivered_at from billing_notices where member_id = $1 and role = 'owner'", [memberId])).rows[0];
  return !!n?.delivered_at && new Date(n.delivered_at).getTime() <= clock.now().getTime() - NOTICE_DAYS * DAY;
}

/** Broker privileges (PDF p8): priority placement, leads pushed, listing limit. Billing off: all brokers get everything. */
export async function brokerPrivileges(db: Tx, memberId: number): Promise<{ priority: boolean; leads: 'full' | 'teaser' | 'none'; listingLimit: number }> {
  const mode = await entitlement(db, memberId);
  if (mode === 'grace' || mode === 'monthly') return { priority: true, leads: 'full', listingLimit: Infinity };
  if (mode === 'wallet') return { priority: true, leads: 'teaser', listingLimit: Infinity };
  return { priority: false, leads: 'none', listingLimit: FREE.brokerListings };
}

/** True if this member is a free-tier member who should only be asked from round FREE.workerFirstRound on. */
export async function askedLater(db: Tx, memberId: number): Promise<boolean> {
  return (await entitlement(db, memberId)) === 'free_tier';
}

/** Wallet spend this month (for the "switch to monthly" offer, PDF p8). */
export async function walletSpendThisMonth(db: Tx, memberRef: string, monthStart: Date): Promise<number> {
  return -Number((await db.query<{ s: number }>("select coalesce(sum(amount), 0)::int as s from wallet_ledger where member_ref = $1 and kind = 'charge' and created_at >= $2",
    [memberRef, monthStart])).rows[0].s);
}

// DELETE MY DATA: the money record stays (member_ref only, no personal data); a remaining wallet
// balance is closed with one ledger row so the books show where it went. Refunds: lawyer to confirm.
registerDeletionHook(async (person) => {
  const db = await getDb();
  for (const ref of person.memberRefs) {
    await db.transaction(async (tx) => {
      const bal = await balance(tx, ref);
      if (bal <= 0) return;
      const m = (await tx.query<{ id: number }>('select id from members where ref = $1', [ref])).rows[0];
      if (!m) return;
      await ledger(tx, { id: Number(m.id), ref }, 'adjustment', -bal, 'closed_on_deletion');
      await audit({ actor: 'system', action: 'billing.wallet_closed_on_deletion', subjectRef: ref, data: { amount: bal } }, tx);
    });
  }
});

export async function getMemberRef(memberId: number): Promise<string | undefined> {
  const db = await getDb();
  return (await db.query<{ ref: string }>('select ref from members where id = $1', [memberId])).rows[0]?.ref;
}
