// Billing rules (PDF p1, p7, p8). Prices and wallet rates are the PDF's; values marked DEFAULT are ours
// and need the owner's confirmation. Shown on the dashboard's Billing page.
//
// MASTER SWITCH: BILLING_ENABLED in .env. While it is false NOTHING is ever charged, whatever the
// per-category switches say. Customers are never charged, in any module, ever (PDF p2, p8).

export type BillRole = 'worker' | 'shop' | 'broker' | 'owner';

/** Monthly membership in rupees (PDF p8). Shops: ₹99 intro, ₹149 later (PDF p7). */
export const MONTHLY: Record<Exclude<BillRole, 'owner'>, number> = { worker: 149, broker: 199, shop: 99 };
/** Shop price after the intro period (PDF p7: "₹99 intro → ₹149"). Not switched on automatically. */
export const SHOP_PRICE_AFTER_INTRO = 149;
/** House owner: one time per listing, live 60 days (PDF p8). */
export const LISTING_FEE = 99;

/** Wallet (PDF p8): pay per use; nothing for an ignored alert; balance never expires. */
export const WALLET = { worker: 15, shop: 10, broker: 25, minTopUp: 200, lowBalance: 50 } as const;

/** Free tier stays open (PDF p8). */
export const FREE = {
  workerJobsPerWeek: 2,
  shopReferralsPerWeek: 2,
  brokerListings: 3,
  /**
   * PDF p8 says "10-minute delay" for free workers. Requests run 3 rounds of 3 minutes, so a literal
   * 10-minute delay means a free worker never gets a job. DEFAULT, OWNER TO CONFIRM: free workers are
   * asked from round 2 onward (paid and wallet members are asked first).
   */
  workerFirstRound: 2,
} as const;

/** PDF p1: a member pays only after earning at least ten times the fee. DEFAULT: measured per member, on ESTIMATED earnings in the last 30 days. */
export const TEN_X = 10;
/** PDF p8: 30 days' notice (per member, from the day THEIR notice was delivered). */
export const NOTICE_DAYS = 30;
/** PDF p8: intro price locked for six months. */
export const PRICE_LOCK_MONTHS = 6;
/** PDF p8: a permanent discount for the earliest members. DEFAULT: 20% for members verified before the announcement. */
export const EARLY_DISCOUNT_PCT = 20;
/** DEFAULT: days a membership lasts per payment. */
export const MEMBERSHIP_DAYS = 30;
