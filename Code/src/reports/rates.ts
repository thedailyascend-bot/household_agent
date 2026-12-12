// ESTIMATED value per job / referral / lead, used only for the "estimated earnings" line in members'
// monthly reports (PDF p3). The PDF gives no rate and its examples differ (p3: 9 jobs ≈ ₹6,800, about
// ₹755 a job; p7: 4 jobs ≈ ₹1,800, about ₹450). These are OUR DEFAULTS: the owner should set real figures.
// Shown on the dashboard's Settings page. Every figure built from them is labelled "estimated".

/** Rupees per matched job, by service category slug. */
export const JOB_VALUE: Record<string, number> = {
  plumber: 750, electrician: 700, ac: 1200, carpenter: 900, painter: 2000,
};
/** Rupees of margin per customer referred to a shop (PDF p7: 12+ customers ≈ ₹1,000 margin). */
export const SHOP_REFERRAL_VALUE = 85;
/** Rupees per broker lead (PDF p7: 20+ leads, 1 closing ≈ ₹12,000). */
export const BROKER_LEAD_VALUE = 600;
/** Fallback per job when a category has no rate. */
export const DEFAULT_JOB_VALUE = 700;

/** "Top X%" is shown only when the peer group is at least this big, and only for the top half. */
export const TOP_MIN_PEERS = 5;
