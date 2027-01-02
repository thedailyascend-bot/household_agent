// Privacy and trust rules in one place (PDF p4). Shown on the dashboard's Settings page.

/** Bump when the consent notice text changes. Everyone is asked again, except those whose version is in STILL_AGREED. */
export const CONSENT_VERSION = '2027-01-v6'; // v2: what is shared after a match (Phase 3); v3: ratings, reports, block record (Phase 6); v4: payments + wallet, policy link from PUBLIC_SITE_URL (Phase 11); v5: short notice in one chosen language, full policy and terms by link
/** Earlier versions that told people everything the current one does: their "I agree" still counts, so a worker who
 *  joined long ago is not stopped at a job alert. v5 is v4 made shorter; v6 shows two lines first, with the v5 text under "Read more". Empty this when we collect or share something new. */
export const STILL_AGREED: readonly string[] = ['2026-12-v4', '2026-12-v5'];

/**
 * False "Available" from a shop (PDF p6: "costs you points"). Our defaults — the amount is in neither
 * document. Small, capped per 30 days and reversible: one customer's word never removes anyone (PDF p5).
 */
export const PENALTY_FALSE_AVAILABLE = 3;
export const PENALTY_CAP_30_DAYS = 15;

/** How far away a worker or shop may be to get an alert. Not set by the plan documents: our default. */
export const MATCH_RADIUS_KM = 5;

/** The only badge wording allowed. Never "Safe", never "Police Verified" (PDF p4). */
export const BADGE = 'ID Verified';
export const BADGE_NEW = 'NEW · ID Verified';

/**
 * Retention periods (days). Not set by the plan documents: these are our defaults (4 Dec 2026),
 * to be confirmed in the lawyer review. Measured on the app clock.
 */
export const RETENTION = {
  /** Contacts who never answered the consent notice. */
  unconsentedDays: 2,
  /** ID and selfie photos, after the approve/reject decision. Only the result is kept. */
  idPhotosAfterDecisionDays: 7,
  /** Registrations started but never submitted. */
  draftRegistrationDays: 30,
  /** Rejected applications, after the decision. */
  rejectedApplicationDays: 30,
  /** Chat messages. */
  messagesDays: 180,
  /** People with no message for this long are deleted entirely. */
  inactiveContactDays: 365,
  /** Closed or expired property listings (with their photos and sheet). */
  endedListingsDays: 30,
} as const;

export const MIN_AGE = 18;
