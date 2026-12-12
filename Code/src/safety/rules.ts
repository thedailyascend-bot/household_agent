// Safety and score rules in one place (PDF p4, p5). Values marked DEFAULT are ours — the plan does
// not give them — and are shown on the dashboard's Settings page for review.

export type Level = 'minor' | 'major' | 'critical';

/** What a customer can report, and how serious it is (PDF p5 "Strikes, in plain words"). */
export const REASONS: Record<string, Level> = {
  late: 'minor', rude: 'minor', untidy: 'minor', other: 'minor',
  overcharged: 'major', unfinished: 'major',
  theft: 'critical', harassment: 'critical', fraud: 'critical', advance_payment: 'critical',
  // Property brokers (from a lead): too many calls or messages; wrong or fake property details.
  spam: 'minor', misleading: 'major',
};
/** The list a customer chooses from (WhatsApp allows 10 rows: "harassment" covers harassment or threats). */
export const REASON_ORDER = ['late', 'rude', 'untidy', 'overcharged', 'unfinished', 'theft', 'harassment', 'fraud', 'advance_payment', 'other'] as const;
/** What a customer can report about a broker who got their lead ("never contacted me" is not a report). */
export const BROKER_REASON_ORDER = ['rude', 'spam', 'misleading', 'advance_payment', 'fraud', 'harassment', 'other'] as const;
/** "other" goes to a person; it has no automatic effect. */
export const NEEDS_REVIEW = new Set(['other']);

export const RULES = {
  /** DEFAULT: points subtracted from the score per confirmed report (PDF: "subtracted directly"). */
  points: { minor: 2, major: 5, critical: 10 },
  /** PDF p5: 3 strikes within any 90 days -> suspended from referrals for 30 days, then returns as New. */
  strikeDays: 90,
  strikesToSuspend: 3,
  suspendDays: 30,
  /** DEFAULT: the 3 strikes must come from at least this many different customers; else a person decides. */
  distinctReporters: 2,
  /** PDF p4: critical -> immediate suspension, human review inside 24 hours. */
  criticalReviewHours: 24,
  /** PDF p5: appeals answered by a person, with a reason, inside 48 hours. */
  appealHours: 48,
  /** DEFAULT: a first no-show is minor; another within 90 days is major ("repeated no-show", PDF p5). */
  noShowRepeatDays: 90,
  /** DEFAULT: how long a customer may answer the follow-up, and report after a match. */
  answerDays: 7,
  reportDays: 30,
  /** DEFAULT: kept after DELETE MY DATA so a suspended number cannot re-register clean (hash of the number only). */
  blockAfterCriticalDays: 365,
} as const;

/** Score out of 100 (PDF p5). Weights are the PDF's; the curves are DEFAULTS. */
export const SCORE = {
  weights: { rating: 35, reliability: 30, recency: 20, response: 15 },
  /** Ratings lean on the category average until 10 rated jobs (PDF p5). */
  ratingPriorJobs: 10,
  /** DEFAULT: category average rating when a category has no established members yet. */
  fallbackRating: 4.0,
  /** DEFAULT: ratings from the last 90 days count 3x older ones ("last 90 days count far more"). */
  recentDays: 90, olderRatingWeight: 1 / 3,
  /** PDF p5: the first two low ratings count at half weight. Low = 2 stars or fewer (DEFAULT). */
  lowRating: 2, halfWeightLowRatings: 2,
  /** DEFAULT: reliability prior (90%) until 5 jobs with an outcome; a no-show counts as 2 failures. */
  reliabilityPrior: 0.9, reliabilityPriorJobs: 5, noShowWeight: 2,
  /** PDF p5: after 60 days inactive the score slowly falls; DEFAULT: recency reaches 0 at 180 days. */
  inactiveDays: 60, zeroAtDays: 180,
  /** DEFAULT: response = 60% acceptance rate + 40% speed (full under 1 min, none at 3 min); prior 70% until 5 alerts. */
  responseRateShare: 0.6, fastSeconds: 60, slowSeconds: 180, responsePrior: 0.7, responsePriorAlerts: 5,
  /** PDF p5: new members start at the category average, NEW badge for the first 10 jobs. */
  newMemberJobs: 10,
  /** DEFAULT (brokers): "customers helped" share until 5 answered leads (half marks). A broker who helps 1 in 3 answered leads gets full marks, as up to 3 brokers share a lead. */
  helpedPrior: 0.5, helpedFullShare: 1 / 3,
  /** DEFAULT: category average score when there are no established members to average. */
  fallbackCategoryScore: 75,
} as const;
