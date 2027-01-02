// The matching engine (PDF p6): every request goes to exactly 3 verified members — the 2 highest
// ranked nearby + 1 new member on rotation. No "Available" in 3 minutes -> next 3, at most 3 rounds,
// then the seeker is told honestly. The seeker picks; no pick within 3 minutes of the first
// "Available" -> the highest-ranked responder is assigned. Details are shared only after that.
//
// Role-neutral: services alert workers; Phase 4 reuses this for shops.
// Concurrency rule: every state change is one transaction guarded by the status it expects, using
// only `tx` inside (a plain query there would deadlock PGlite). Messages go out after the commit.
import { randomUUID } from 'node:crypto';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { eveningGone } from './when.js';
import { sideOf } from './nearby.js';
import { cleanJob } from './cleanJob.js';
import { getDb, type Tx } from '../db/index.js';
import { t, type Lang, type TextKey } from '../i18n.js';
import { cancelJobs, enqueue, registerJobHandler } from '../jobs/queue.js';
import { send, type SendStatus } from '../messaging/outbox.js';
import { signal } from '../safety/reports.js';
import { templateMessage } from '../messaging/templates.js';
import { doesSql, referableSql } from '../members/members.js';
import { registerDeletionHook } from '../privacy/delete.js';
import { askForPhotoIfMissing, profilePhotoOf } from '../members/profilePhoto.js';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { filesDir } from '../config.js';
import { checkNoSupply, istHour, raiseTeamAlert } from '../ops/teamAlerts.js';
import { BADGE_NEW, MATCH_RADIUS_KM } from '../privacy/policy.js';
import { aboutLines } from '../members/card.js';
import type { Urgency } from './understand.js';

export const ROUND_MS = 3 * 60_000;
export const PICK_MS = 3 * 60_000;
export const MAX_ROUNDS = 3;
export const PER_ROUND = 3;
/** "New" = fewer than this many jobs. Counts ASSIGNED jobs until Phase 6 records completion. */
export const NEW_MEMBER_JOBS = 10;

type Module = 'service' | 'shop';
const ROLE: Record<Module, 'worker' | 'shop'> = { service: 'worker', shop: 'shop' };

/** Wording per module: a worker is asked "Available?", a shop "Do you have this in stock?" (PDF p6). */
const TEXT: Record<Module, Record<'checking' | 'still' | 'noSupply' | 'unanswered' | 'available' | 'thanks' | 'declined' | 'notChosen', TextKey> & { alert: 'job_alert' | 'shop_alert' }> = {
  service: { checking: 'svc_checking', still: 'svc_still_looking', noSupply: 'svc_no_supply', unanswered: 'svc_unanswered', available: 'svc_available',
    thanks: 'job_thanks', declined: 'job_declined_ok', notChosen: 'job_not_chosen', alert: 'job_alert' },
  shop: { checking: 'shop_checking', still: 'shop_still_looking', noSupply: 'shop_no_supply', unanswered: 'shop_unanswered', available: 'shop_available',
    thanks: 'shop_thanks', declined: 'shop_declined_ok', notChosen: 'shop_not_chosen', alert: 'shop_alert' },
};

/** One follow-up per matched request, 24 hours later (PDF p4). Each module plugs in its questions. */
export const FOLLOWUP_MS = 24 * 3600_000;
/** Returns the delivery status of the question it sent (a failed one is retried once, a day later). */
type FollowupHandler = (r: Request & { assigned_member_id: number }) => Promise<SendStatus | void>;
const followups = new Map<Module, FollowupHandler>();
export function registerFollowup(module: Module, h: FollowupHandler): void { followups.set(module, h); }

export interface Request {
  id: number; ref: string; module: Module; seeker_phone: string; category_id: number; description: string | null;
  urgency: Urgency; location_name: string | null; status: string; round: number; first_response_at: Date | null;
  assigned_member_id: number | null; created_at: Date;
  preferred_member_id: number | null; preferred_time: Date | null; preferred_label: string | null; photo: string | null;
  address_note: string | null;
}

// ---- billing hooks (Phase 8). With billing off they change nothing. ----
/** Who may be asked in this round: exclude = not asked; first = asked before others (paid shops, PDF p8). */
/** later = not asked in THIS round but in a later one (e.g. free tier): never counts as "nobody nearby". */
export type Eligibility = (tx: Tx, r: Request, round: number, memberIds: number[]) => Promise<Map<number, { exclude?: boolean; first?: boolean; later?: boolean }>>;
let eligibility: Eligibility = async () => new Map();
export function setEligibility(e: Eligibility): void { eligibility = e; }
/** Called inside the match transaction: charge (if the member pays per use) as details are released. */
export type ReleaseHook = (tx: Tx, r: Request, memberId: number) => Promise<unknown>;
export type AfterRelease = (r: Request, memberId: number, info: unknown) => Promise<void>;
let releaseHook: ReleaseHook = async () => undefined;
let afterRelease: AfterRelease = async () => {};
export function setReleaseHooks(inTx: ReleaseHook, after: AfterRelease): void { releaseHook = inTx; afterRelease = after; }

/** The person's request is over: matched, nobody free, or cancelled by them (their second need can start). */
let settled: ((phone: string) => Promise<void>) | undefined;
export function onRequestSettled(h: typeof settled): void { settled = h; }
export const isSettled = async (phone: string): Promise<void> =>  settled?.(phone).catch((e) => console.error('Could not start the second need:', (e as Error).message));

// ---- ranking (Phase 6 replaces the score) ----
/** Score out of 100 per member. Until Phase 6 everyone gets the same neutral score (the category average). */
export type ScoreProvider = (tx: Tx, memberIds: number[]) => Promise<Map<number, number>>;
let scoreProvider: ScoreProvider = async (_tx, ids) => new Map(ids.map((id) => [id, 50]));
export function setScoreProvider(p: ScoreProvider): void { scoreProvider = p; }

/**
 * Jobs that count for the NEW badge and the "1 new member" slot: matched jobs since the member
 * (re)started — a 3-strike return starts again as New — minus jobs the customer said nobody came to.
 */
const JOBS_SQL = `(select count(*)::int from requests x where x.assigned_member_id = m.id
  and (m.new_since is null or x.assigned_at >= m.new_since) and x.outcome is distinct from 'no_show'
  and x.closed_reason is distinct from 'changed_person' and x.closed_reason is distinct from 'worker_cannot')`;

/** Someone this customer turned down this week (dropForAnother): not asked again for them (the others who were free then can be). $now is a parameter. */
const CHANGED_PERSON = (now: string) => `exists (select 1 from alerts a join requests p on p.id = a.request_id where a.member_id = m.id
  and a.response = 'available' and p.seeker_phone = q.seeker_phone and p.closed_reason in ('changed_person', 'worker_cannot') and (p.assigned_alert_id is null or p.assigned_alert_id = a.id) and p.updated_at > ${now}::timestamptz - interval '7 days')`;

interface Candidate { id: number; ref: string; phone: string; full_name: string; distance_m: number; jobs: number; last_alerted: Date | null; score: number; slot?: 'ranked' | 'new' }

async function selectCandidates(tx: Tx, r: Request): Promise<{ picked: Candidate[]; later: number }> {
  const rows = (await tx.query<Omit<Candidate, 'score'>>(
    `select m.id, m.ref, m.phone, m.full_name,
            round(st_distance(m.location, q.location))::int as distance_m,
            ${JOBS_SQL} as jobs,
            (select max(a.sent_at) from alerts a where a.member_id = m.id) as last_alerted
     from members m, requests q
     where q.id = $1 and ${referableSql('m')} and m.role = $2 and ${doesSql('m', 'q.category_id')}
       and m.location is not null and m.phone <> q.seeker_phone
       and (m.off_until is null or m.off_until <= $4)
       and not exists (select 1 from reports x where x.member_id = m.id and x.reporter_phone = q.seeker_phone and x.created_at > $4::timestamptz - interval '90 days')
       and not exists (select 1 from alerts a where a.request_id = q.id and a.member_id = m.id)
       and not ${CHANGED_PERSON('$4')}
       and not exists (select 1 from requests p where p.seeker_phone = q.seeker_phone and p.assigned_member_id = m.id
                       and p.stock_feedback in ('partial', 'not_in_stock') and p.assigned_at > $4::timestamptz - interval '7 days')
       and (st_dwithin(m.location, q.location, $3) or (q.round = 0 and m.id = q.preferred_member_id))`,
    [r.id, ROLE[r.module], MATCH_RADIUS_KM * 1000, clock.now()],
  )).rows.map((c) => ({ ...c, id: Number(c.id) }));
  // "Book again": the worker they named is asked alone first; if they do not answer, the next round is as usual.
  const preferred = r.round === 0 && r.preferred_member_id ? rows.find((c) => c.id === Number(r.preferred_member_id)) : undefined;
  if (preferred) return { picked: [{ ...preferred, score: 50, slot: 'ranked' }], later: 0 };
  if (r.preferred_member_id) for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.id === Number(r.preferred_member_id) && rows[i]!.distance_m > MATCH_RADIUS_KM * 1000) rows.splice(i, 1);
  const scores = await scoreProvider(tx, rows.map((c) => c.id));
  const elig = await eligibility(tx, r, r.round + 1, rows.map((c) => c.id));
  const all: Candidate[] = rows.filter((c) => !elig.get(c.id)?.exclude).map((c) => ({ ...c, score: scores.get(c.id) ?? 50 }));
  const first = (c: Candidate) => (elig.get(c.id)?.first ? 1 : 0);
  const byRank = (a: Candidate, b: Candidate) => first(b) - first(a) || b.score - a.score || a.distance_m - b.distance_m || a.id - b.id;
  // Rotation: the new member alerted longest ago (or never) goes first.
  const byRotation = (a: Candidate, b: Candidate) => first(b) - first(a) ||
    (a.last_alerted ? new Date(a.last_alerted).getTime() : 0) - (b.last_alerted ? new Date(b.last_alerted).getTime() : 0) || a.distance_m - b.distance_m || a.id - b.id;
  const established = all.filter((c) => c.jobs >= NEW_MEMBER_JOBS).sort(byRank);
  const fresh = all.filter((c) => c.jobs < NEW_MEMBER_JOBS).sort(byRotation);
  const picked: Candidate[] = [
    ...established.slice(0, 2).map((c) => ({ ...c, slot: 'ranked' as const })),
    ...fresh.slice(0, 1).map((c) => ({ ...c, slot: 'new' as const })),
  ];
  // Not enough of one kind: fill the round from the other, so 3 people are still asked.
  for (const c of [...established.slice(2).map((x) => ({ ...x, slot: 'ranked' as const })), ...fresh.slice(1).map((x) => ({ ...x, slot: 'new' as const }))]) {
    if (picked.length >= PER_ROUND) break;
    picked.push(c);
  }
  return { picked: picked.slice(0, PER_ROUND), later: rows.filter((c) => elig.get(c.id)?.later).length };
}

// ---- helpers ----
const keyRound = (ref: string) => `req:${ref}:round`;
const keyPick = (ref: string) => `req:${ref}:pick`;
const dist = (m: number) => (m < 1000 ? `${Math.max(50, Math.round(m / 50) * 50)} m` : `${(m / 1000).toFixed(1)} km`);

async function contactOf(phone: string): Promise<{ ref: string; lang: Lang; name: string | null } | undefined> {
  const db = await getDb();
  return (await db.query<any>('select ref, lang, display_name as name from contacts where phone = $1', [phone])).rows[0];
}
async function categoryName(id: number, lang: Lang): Promise<string> {
  const db = await getDb();
  const c = (await db.query<any>('select name_en, name_ta from categories where id = $1', [id])).rows[0];
  return c ? (lang === 'ta' ? c.name_ta : c.name_en) : '';
}
/** "Plumber" inside a sentence: "your plumber" (but "your AC mechanic"). */
export const midSentence = (s: string) => (/^[A-Z][a-z]/.test(s) ? s[0]!.toLowerCase() + s.slice(1) : s);
async function badgeOf(memberId: number, lang: Lang): Promise<string> {
  const db = await getDb();
  const row = (await db.query<any>(
    `select ${JOBS_SQL} as n, m.role,
       (select round(avg(x.rating)::numeric, 1) from requests x where x.assigned_member_id = m.id and x.rating is not null
          and (m.new_since is null or x.assigned_at >= m.new_since)) as stars
     from members m where m.id = $1`, [memberId])).rows[0];
  const jobs = Number(row.n);
  if (jobs < NEW_MEMBER_JOBS) return BADGE_NEW; // a new member shows the badge, never a star figure (PDF p5)
  const shop = row.role === 'shop';
  return row.stars != null
    ? t(lang, shop ? 'badge_customers_stars' : 'badge_jobs_stars', { jobs, stars: Number(row.stars).toFixed(1) })
    : t(lang, shop ? 'badge_customers' : 'badge_jobs', { jobs });
}
/** The badge line, then their experience and what they are good at, in the work asked for (left out: their first). */
export async function cardOf(memberId: number, lang: Lang, categoryId?: number): Promise<string> {
  return [await badgeOf(memberId, lang), await aboutLines(memberId, lang, categoryId)].filter(Boolean).join('\n');
}
async function tell(phone: string, key: TextKey, vars: Record<string, string | number> = {}, aboutRef?: string): Promise<void> {
  const c = await contactOf(phone);
  if (c) await send(phone, { kind: 'text', text: t(c.lang, key, vars) }, { aboutRef });
}

export async function getRequest(id: number): Promise<Request | undefined> {
  const db = await getDb();
  return (await db.query<Request>('select * from requests where id = $1', [id])).rows[0];
}
export async function openRequestOf(phone: string): Promise<Request | undefined> {
  const db = await getDb();
  return (await db.query<Request>("select * from requests where seeker_phone = $1 and status in ('searching', 'offered') order by id desc limit 1", [phone])).rows[0];
}

// ---- create ----
export interface NewRequest {
  module: Module; seekerPhone: string; categoryId: number; description: string; urgency: Urgency;
  lat: number; lng: number; locationName?: string;
  /** Book again: ask this member first. */
  preferredMemberId?: number;
  /** A set time ("Tue 16 Dec, 10:00 am"). */
  preferredTime?: Date; preferredLabel?: string;
  /** A photo of the problem, already in the files folder. */
  photo?: string;
  /** The door number and street, only for the worker they choose (taken out of the description here too). */
  addressNote?: string;
  /** They asked for one caste, religion or state only: not passed on, and they are told. */
  unfair?: boolean;
}

/** One open request per seeker: returns the existing one instead of creating a second. */
export async function createRequest(n: NewRequest): Promise<{ request: Request; existing: boolean }> {
  const open = await openRequestOf(n.seekerPhone);
  if (open) return { request: open, existing: true };
  // everyone asked sees the job text: numbers, links, the address, promises and insults never go with it
  const job = cleanJob(n.description);
  const address = [n.addressNote, job.address].filter((x, i, a) => x && a.indexOf(x) === i).join(', ') || null;
  if (n.unfair || job.fair) await tell(n.seekerPhone, 'fair_note');
  const db = await getDb();
  const now = clock.now();
  // Silent signal (PDF p4): the customer is searching again within an hour of a match — perhaps nobody came.
  const recent = (await db.query<{ id: number; assigned_member_id: number }>(
    `select id, assigned_member_id from requests where seeker_phone = $1 and category_id = $2 and status = 'assigned'
       and assigned_member_id is not null and assigned_at > $3 order by assigned_at desc limit 1`,
    [n.seekerPhone, n.categoryId, new Date(now.getTime() - 3600_000)])).rows[0];
  if (recent) await signal('re_search', Number(recent.assigned_member_id), { minutesAfterMatch: 60 }, Number(recent.id));
  const r = (await db.query<Request>(
    `insert into requests (ref, module, seeker_phone, category_id, description, urgency, location, location_name, status, created_at, updated_at,
                           preferred_member_id, preferred_time, preferred_label, photo, address_note)
     values ($1, $2, $3, $4, $5, $6, st_setsrid(st_makepoint($7, $8), 4326)::geography, $9, 'searching', $10, $10, $11, $12, $13, $14, $15) returning *`,
    [`r_${randomUUID().slice(0, 12)}`, n.module, n.seekerPhone, n.categoryId, job.text || null, n.urgency, n.lng, n.lat, n.locationName ?? null, now,
      n.preferredMemberId ?? null, n.preferredTime ?? null, n.preferredLabel ?? null, n.photo ?? null, n.module === 'service' ? address : null],
  )).rows[0];
  await audit({ actor: 'system', action: 'request.created', subjectRef: r.ref, data: { module: n.module, categoryId: n.categoryId, urgency: n.urgency } });
  await runRound(Number(r.id), 0);
  return { request: r, existing: false };
}

// ---- rounds ----
/** Sends round expectedRound+1. Does nothing if the request moved on (timer for an old round). */
export async function runRound(requestId: number, expectedRound: number): Promise<void> {
  const db = await getDb();
  const now = clock.now();
  const out = await db.transaction(async (tx) => {
    const r = (await tx.query<Request>(
      "select * from requests where id = $1 and status = 'searching' and round = $2 for update", [requestId, expectedRound])).rows[0];
    if (!r) return null;
    const sel = r.round >= MAX_ROUNDS ? { picked: [], later: 0 } : await selectCandidates(tx, r);
    const candidates = sel.picked;
    if (!candidates.length && sel.later && r.round + 1 < MAX_ROUNDS) {
      // Nobody may be asked in this round, but some may in the next (e.g. free-tier members): wait a round.
      const round = r.round + 1;
      await tx.query('update requests set round = $2, updated_at = $3 where id = $1', [r.id, round, now]);
      await enqueue({ type: 'request.round_timeout', key: keyRound(r.ref), delayMs: ROUND_MS, payload: { requestId: r.id, round } }, tx);
      return { kind: 'waiting' as const, r: { ...r, round }, later: sel.later };
    }
    if (!candidates.length) {
      const reason = r.round === 0 ? 'no_supply' : 'no_response';
      await tx.query("update requests set status = 'unanswered', closed_reason = $2, updated_at = $3 where id = $1", [r.id, reason, now]);
      await tx.query(
        `insert into demand_log (module, category_id, area, grid_lat, grid_lng, reason, rounds, created_at)
         select module, category_id, location_name, round(st_y(location::geometry)::numeric, 2), round(st_x(location::geometry)::numeric, 2), $2, round, $3
         from requests where id = $1`, [r.id, reason, now]);
      await audit({ actor: 'system', action: 'request.unanswered', subjectRef: r.ref, reason, data: { rounds: r.round } }, tx);
      return { kind: 'unanswered' as const, r, reason };
    }
    const round = r.round + 1;
    await tx.query('update requests set round = $2, updated_at = $3 where id = $1', [r.id, round, now]);
    const alerts: Array<Candidate & { alertId: number }> = [];
    for (const c of candidates) {
      const a = (await tx.query<{ id: number }>(
        `insert into alerts (request_id, member_id, round, slot, distance_m, rank_score, sent_at) values ($1, $2, $3, $4, $5, $6, $7) returning id`,
        [r.id, c.id, round, c.slot, c.distance_m, c.score, now])).rows[0];
      alerts.push({ ...c, alertId: Number(a.id) });
    }
    await enqueue({ type: 'request.round_timeout', key: keyRound(r.ref), delayMs: ROUND_MS, payload: { requestId: r.id, round } }, tx);
    await audit({ actor: 'system', action: 'request.alerted', subjectRef: r.ref, data: { round, members: alerts.map((a) => a.ref), slots: alerts.map((a) => a.slot) } }, tx);
    return { kind: 'alerted' as const, r: { ...r, round }, alerts };
  });
  if (!out) return;

  const seeker = await contactOf(out.r.seeker_phone);
  const seekerLang = seeker?.lang ?? 'en';
  const category = await categoryName(out.r.category_id, seekerLang);
  const tx = TEXT[out.r.module];
  if (out.kind === 'unanswered') {
    // one tap asks again for the same need at the same place (conversation/actions.ts: repeat_request)
    // "Notify me": asked again by itself when someone of this kind joins or comes back on duty nearby
    if (seeker) await send(out.r.seeker_phone, { kind: 'buttons', text: t(seekerLang, out.reason === 'no_supply' ? tx.noSupply : tx.unanswered, { category }),
      buttons: [{ id: `act:yes:repeat_request:${out.r.id}`, title: t(seekerLang, 'act_ask_again') }, { id: `act:yes:notify_me:${out.r.id}`, title: t(seekerLang, 'act_notify_me') }] }, {});
    await checkNoSupply(out.r.category_id, out.r.location_name, await categoryName(out.r.category_id, 'en'));
    await isSettled(out.r.seeker_phone);
    return;
  }
  if (out.kind === 'waiting') {
    if (out.r.round === 1) await tell(out.r.seeker_phone, tx.checking, { n: out.later, category, item: out.r.description || category });
    return;
  }

  // Alerts: area and distance only — never the seeker's name, number or pin (PDF p6, step 5).
  let delivered = 0;
  for (const a of out.alerts) {
    const m = await contactOf(a.phone);
    const lang = m?.lang ?? 'en';
    const area = t(lang, 'area_line', { area: out.r.location_name || t(lang, 'near_you'), distance: dist(a.distance_m) });
    const params = out.r.module === 'shop'
      ? [await categoryName(out.r.category_id, lang), out.r.description || '-', area]
      : [await categoryName(out.r.category_id, lang), out.r.description || '-', out.r.preferred_label || t(lang, `when_${out.r.urgency}` as TextKey), area];
    const msg = templateMessage(tx.alert, lang, params, [`job:avail:${a.alertId}`, `job:no:${a.alertId}`]);
    const status = await send(a.phone, msg);
    await db.query('update alerts set delivery = $2 where id = $1', [a.alertId, status]);
    if (status === 'sent') delivered++;
  }
  if (out.r.round === 1) await tell(out.r.seeker_phone, tx.checking, { n: out.alerts.length, category, item: out.r.description || category });
  else await tell(out.r.seeker_phone, tx.still, { n: out.alerts.length });
  // Nobody could even be reached (e.g. real phones outside 24 h without approved templates): don't wait 3 minutes.
  if (!delivered) {
    await cancelJobs(keyRound(out.r.ref));
    await runRound(out.r.id, out.r.round);
  }
}

// ---- member replies ----
/** saidWhen: they gave their time in the same message, so it is not asked. */
export async function respond(alertId: number, phone: string, answer: 'available' | 'declined', saidWhen = false): Promise<void> {
  const db = await getDb();
  const now = clock.now();
  const out = await db.transaction(async (tx) => {
    const a = (await tx.query<any>(
      `select a.*, st_y(m.location::geometry) as m_lat, st_x(m.location::geometry) as m_lng, m.phone as member_phone, k.ref as member_contact_ref, coalesce(m.business_name, m.full_name) as shown_name,
              (${referableSql('m')}) as referable
       from alerts a join members m on m.id = a.member_id join contacts k on k.phone = m.phone where a.id = $1 for update of a`,
      [alertId])).rows[0];
    if (!a || a.member_phone !== phone) return { kind: 'not_yours' as const };
    if (a.response === 'available' || a.response === 'declined') return { kind: 'already' as const };
    const r = (await tx.query<Request>('select * from requests where id = $1 for update', [a.request_id])).rows[0];
    // A member paused since the alert went out cannot take it (PDF p4: only verified people are referred).
    if (!r || (r.status !== 'searching' && r.status !== 'offered') || !a.referable) {
      await tx.query("update alerts set response = 'late', responded_at = $2 where id = $1", [alertId, now]);
      return { kind: 'closed' as const };
    }
    await tx.query('update alerts set response = $2, responded_at = $3 where id = $1', [alertId, answer, now]);
    if (answer === 'available') {
      if (r.status === 'searching') {
        await tx.query("update requests set status = 'offered', first_response_at = $2, updated_at = $2 where id = $1", [r.id, now]);
        await cancelJobs(keyRound(r.ref), tx); // no more rounds once someone is available
        await enqueue({ type: 'request.pick_timeout', key: keyPick(r.ref), delayMs: PICK_MS, payload: { requestId: r.id } }, tx);
      }
      await audit({ actor: 'system', action: 'alert.available', subjectRef: r.ref, data: { round: a.round } }, tx);
      return { kind: 'available' as const, r, a };
    }
    // Everyone asked in this round has said no (or could not be reached): ask the next 3 at once.
    const waiting = (await tx.query(
      "select 1 from alerts where request_id = $1 and round = $2 and response is null and delivery = 'sent'", [r.id, r.round])).rows.length;
    const anyAvailable = (await tx.query("select 1 from alerts where request_id = $1 and response = 'available'", [r.id])).rows.length;
    const advance = r.status === 'searching' && !waiting && !anyAvailable;
    if (advance) await cancelJobs(keyRound(r.ref), tx);
    return { kind: 'declined' as const, r, advance };
  });

  if (out.kind === 'not_yours' || out.kind === 'already') return;
  if (out.kind === 'closed') return tell(phone, 'job_closed');
  const tx = TEXT[out.r.module];
  if (out.kind === 'declined') {
    await tell(phone, tx.declined);
    if (out.advance) await runRound(out.r.id, out.r.round);
    return;
  }
  const pic = (await db.query<{ photo: string | null; lang: Lang }>('select r.photo, k.lang from requests r, contacts k where r.id = $1 and k.phone = $2', [out.r.id, phone])).rows[0];
  const wl: Lang = pic?.lang ?? 'en';
  // no photo of their own yet: customers choose people they can see, so the thanks asks for one (at most every 3 days)
  const noPhoto = await askForPhotoIfMissing(Number(out.a.member_id));
  if (noPhoto) {
    await send(phone, { kind: 'buttons', text: `${t(wl, tx.thanks)}\n\n${t(wl, 'pp_nudge')}`, buttons: [{ id: 'pp:start', title: t(wl, 'pp_btn_send') }] });
  }
  // when can they reach? The customer sees it next to the name, and it is the promise the visit is held to.
  const job = (await db.query<{ preferred_label: string | null; urgency: string }>('select preferred_label, urgency from requests where id = $1', [out.r.id])).rows[0];
  const askEta = out.r.module === 'service' && !job?.preferred_label && !saidWhen;
  const thanks = noPhoto ? '' : t(wl, tx.thanks);
  if (askEta) {
    const codes: Array<[string, TextKey]> = job?.urgency === 'now' ? [['h1', 'eta_h1'], ['h2', 'eta_h2'], ['h3', 'eta_h3']] : job?.urgency === 'today' ? (eveningGone() ? [['h1', 'eta_h1'], ['h2', 'eta_h2'], ['h3', 'eta_h3']] : [['h1', 'eta_h1'], ['h3', 'eta_h3'], ['eve', 'eta_eve']]) : [['h1', 'eta_h1'], ['h3', 'eta_h3'], ['tmrw', 'eta_tmrw']];
    await send(phone, { kind: 'buttons', text: [thanks, t(wl, 'eta_q')].filter(Boolean).join('\n\n'), buttons: codes.map(([c, k]) => ({ id: `eta:${out.a.id}:${c}`, title: t(wl, k) })) });
  } else if (thanks) await tell(phone, tx.thanks);
  // the customer's photo of the problem: sent now, as tapping Available opened WhatsApp's 24-hour window
  if (pic?.photo) await send(phone, { kind: 'image', file: pic.photo, caption: t(wl, 'photo_from_customer') });
  // Tell the seeker: name (the shop's name for shops), badge and distance only. They choose with one tap.
  const seeker = await contactOf(out.r.seeker_phone);
  const lang = seeker?.lang ?? 'en';
  const photo = await profilePhotoOf(Number(out.a.member_id)); // the member's own profile photo, if they sent one
  const side = out.a.m_lat == null ? undefined : sideOf(Number(out.a.m_lat), Number(out.a.m_lng), lang); // the area and its landmark, never their street
  await send(out.r.seeker_phone, {
    kind: 'buttons',
    text: t(lang, tx.available, { name: out.a.shown_name, distance: dist(out.a.distance_m), side: side ? `, ${t(lang, 'side_line', side)}` : '', category: midSentence(await categoryName(out.r.category_id, lang)), card: await cardOf(Number(out.a.member_id), lang, Number(out.r.category_id)) }),
    buttons: [{ id: `job:pick:${out.a.id}`, title: t(lang, 'btn_choose') }],
    ...(photo ? { headerImage: photo } : {}),
  }, { aboutRef: out.a.member_contact_ref });
}

// ---- assignment ----
/** Manual pick (seekerPhone + alertId) or automatic (neither): exactly one of them wins. */
export async function assign(requestId: number, pick?: { alertId: number; seekerPhone: string }): Promise<boolean> {
  const db = await getDb();
  const now = clock.now();
  const out = await db.transaction(async (tx) => {
    const r = (await tx.query<Request>("select * from requests where id = $1 and status = 'offered' for update", [requestId])).rows[0];
    if (!r) return null;
    if (pick && r.seeker_phone !== pick.seekerPhone) return null;
    const chosen = (await tx.query<any>(
      `select a.*, m.ref as member_ref from alerts a join members m on m.id = a.member_id
       where a.request_id = $1 and a.response = 'available' and ${referableSql('m')} ${pick ? 'and a.id = $2' : ''}
       order by a.rank_score desc, a.distance_m asc, a.id asc limit 1`,
      pick ? [r.id, pick.alertId] : [r.id])).rows[0];
    if (!chosen) {
      if (pick) return null;
      // Auto-assign found nobody (e.g. the responder deleted their data): back to searching.
      await tx.query("update requests set status = 'searching', first_response_at = null, updated_at = $2 where id = $1", [r.id, now]);
      return { kind: 'retry' as const, r };
    }
    await tx.query(
      `update requests set status = 'assigned', assigned_member_id = $2, assigned_alert_id = $3, assigned_at = $4, auto_assigned = $5, updated_at = $4 where id = $1`,
      [r.id, chosen.member_id, chosen.id, now, !pick]);
    await cancelJobs(keyPick(r.ref), tx);
    await cancelJobs(keyRound(r.ref), tx);
    await enqueue({ type: 'request.followup', key: `req:${r.ref}:followup`, delayMs: FOLLOWUP_MS, payload: { requestId: r.id } }, tx);
    const billing = await releaseHook(tx, r, Number(chosen.member_id)); // charge per use, if that is how they pay
    const others = (await tx.query<{ phone: string }>(
      `select m.phone from alerts a join members m on m.id = a.member_id where a.request_id = $1 and a.response = 'available' and a.id <> $2`,
      [r.id, chosen.id])).rows;
    // The referral record (PDF p4, gate 5): who was referred to whom, when, and how.
    await audit({ actor: pick ? 'seeker' : 'system', action: 'request.assigned', subjectRef: r.ref,
      reason: pick ? 'seeker_choice' : 'auto_highest_ranked', data: { member: chosen.member_ref, round: chosen.round } }, tx);
    return { kind: 'assigned' as const, r, memberId: Number(chosen.member_id), others, auto: !pick, billing };
  });
  if (!out) return false;
  if (out.kind === 'retry') { await runRound(out.r.id, out.r.round); return true; }
  await shareDetails(out.r, out.memberId, out.auto);
  await afterRelease(out.r, out.memberId, out.billing);
  // The always-visible report button (PDF p4, gate 2).
  const seeker = await contactOf(out.r.seeker_phone);
  if (seeker) {
    await send(out.r.seeker_phone, { kind: 'buttons', text: t(seeker.lang, 'rep_button_text'),
      buttons: [{ id: `rep:${out.r.id}:start`, title: t(seeker.lang, 'btn_report') }] });
  }
  for (const o of out.others) await tell(o.phone, TEXT[out.r.module].notChosen);
  await isSettled(out.r.seeker_phone);
  return true;
}

/** Only now do both sides get each other's name, number and location. */
async function shareDetails(r: Request, memberId: number, auto: boolean): Promise<void> {
  const db = await getDb();
  const m = (await db.query<any>(
    `select m.full_name, m.business_name, m.phone, k.ref as contact_ref, k.lang,
            st_y(m.location::geometry) as lat, st_x(m.location::geometry) as lng, m.location_name
     from members m join contacts k on k.phone = m.phone where m.id = $1`, [memberId])).rows[0];
  const s = (await db.query<any>(
    `select k.ref, k.lang, k.display_name, st_y(q.location::geometry) as lat, st_x(q.location::geometry) as lng, q.location_name
     from requests q join contacts k on k.phone = q.seeker_phone where q.id = $1`, [r.id])).rows[0];
  if (!m || !s) return;
  const phone = (p: string) => '+' + p.replace(/^(\d{2})(\d{5})(\d+)$/, '$1 $2 $3');

  const sl: Lang = s.lang;
  const head = auto ? `${t(sl, 'svc_auto')}\n\n` : '';
  if (r.module === 'shop') {
    // Customer: the shop's name, number and location. Shop: only "a customer is coming for X" (PDF p3, p6)
    // — no customer name or number (an item like a medicine tied to a name would be health data).
    await send(r.seeker_phone, { kind: 'text', text: head + t(sl, 'shop_matched', {
      name: m.business_name || m.full_name, card: await cardOf(memberId, sl), phone: phone(m.phone),
    }) }, { aboutRef: m.contact_ref });
    if (m.lat != null) await send(r.seeker_phone, { kind: 'location', lat: Number(m.lat), lng: Number(m.lng), name: m.business_name || m.full_name, address: m.location_name ?? undefined }, { aboutRef: m.contact_ref });
    await send(m.phone, { kind: 'text', text: t(m.lang, 'shop_coming', { item: r.description || (await categoryName(r.category_id, m.lang)) }) });
    return;
  }
  const eta = (await db.query<{ eta: string | null }>("select eta from alerts where request_id = $1 and member_id = $2 and response = 'available'", [r.id, memberId])).rows[0]?.eta;
  await send(r.seeker_phone, { kind: 'text', text: head + t(sl, 'svc_matched', {
    name: m.business_name || m.full_name, category: midSentence(await categoryName(r.category_id, sl)), card: await cardOf(memberId, sl, Number(r.category_id)), phone: phone(m.phone),
  }) + (eta ? `\n\n${t(sl, 'act_st_eta', { name: m.business_name || m.full_name, eta })}` : '') }, { aboutRef: m.contact_ref });
  if (m.lat != null) await send(r.seeker_phone, { kind: 'location', lat: Number(m.lat), lng: Number(m.lng), name: m.business_name || m.full_name, address: m.location_name ?? undefined }, { aboutRef: m.contact_ref });

  const ml: Lang = m.lang;
  await send(m.phone, { kind: 'text', text: t(ml, 'job_confirmed', {
    category: await categoryName(r.category_id, ml), description: r.description || '-', when: r.preferred_label || t(ml, `when_${r.urgency}` as TextKey),
    name: s.display_name || t(ml, 'customer'), phone: phone(r.seeker_phone),
  }) }, { aboutRef: s.ref });
  if (r.address_note) await send(m.phone, { kind: 'text', text: t(ml, 'job_address', { address: r.address_note }) }, { aboutRef: s.ref });
  await send(m.phone, { kind: 'location', lat: Number(s.lat), lng: Number(s.lng), name: s.display_name || t(ml, 'customer'), address: s.location_name ?? undefined }, { aboutRef: s.ref });
}

// ---- seeker cancels ----
export async function cancelOpen(phone: string, reason = 'seeker_cancelled'): Promise<boolean> {
  const db = await getDb();
  const out = await db.transaction(async (tx) => {
    const r = (await tx.query<Request>(
      `update requests set status = 'cancelled', closed_reason = $2, updated_at = $3
       where seeker_phone = $1 and status in ('searching', 'offered') returning *`, [phone, reason, clock.now()])).rows[0];
    if (!r) return null;
    await cancelJobs(keyRound(r.ref), tx);
    await cancelJobs(keyPick(r.ref), tx);
    const waiting = (await tx.query<{ phone: string }>(
      "select m.phone from alerts a join members m on m.id = a.member_id where a.request_id = $1 and a.response = 'available'", [r.id])).rows;
    await audit({ actor: 'system', action: 'request.cancelled', subjectRef: r.ref, reason }, tx);
    return { r, waiting };
  });
  if (!out) return false;
  for (const w of out.waiting) await tell(w.phone, 'job_customer_cancelled');
  return true;
}

// ---- seeker wants someone else ----
/** Is there anyone else nearby to ask, apart from whoever is available or matched on this request? */
export async function othersNear(requestId: number): Promise<boolean> {
  const db = await getDb();
  return (await db.query(
    `select 1 from members m, requests q where q.id = $1 and ${referableSql('m')} and ${doesSql('m', 'q.category_id')}
       and m.role = case when q.module = 'shop' then 'shop' else 'worker' end
       and m.location is not null and m.phone <> q.seeker_phone and (m.off_until is null or m.off_until <= $2)
       and not exists (select 1 from alerts a where a.request_id = q.id and a.member_id = m.id and a.response = 'available' and (q.status <> 'assigned' or a.id = q.assigned_alert_id))
       and not exists (select 1 from reports x where x.member_id = m.id and x.reporter_phone = q.seeker_phone and x.created_at > $2::timestamptz - interval '90 days')
       and not ${CHANGED_PERSON('$2')} and st_dwithin(m.location, q.location, $3) limit 1`,
    [requestId, clock.now(), MATCH_RADIUS_KM * 1000])).rows.length > 0;
}

/** Ends an offered or matched request because the customer does not want that person, and tells the person.
 *  Not a complaint: no report, no strike, no follow-up question. False if it was already over. */
export async function dropForAnother(requestId: number, phone: string): Promise<boolean> {
  const db = await getDb();
  const now = clock.now();
  const out = await db.transaction(async (tx) => {
    const r = (await tx.query<Request>(
      `update requests set status = 'cancelled', closed_reason = 'changed_person', updated_at = $3
       where id = $1 and seeker_phone = $2 and status in ('offered', 'assigned') and outcome is null returning *`, [requestId, phone, now])).rows[0];
    if (!r) return null;
    for (const k of [keyPick(r.ref), keyRound(r.ref), `req:${r.ref}:followup`]) await cancelJobs(k, tx);
    await audit({ actor: 'seeker', action: 'request.cancelled', subjectRef: r.ref, reason: 'changed_person' }, tx);
    return (await tx.query<{ phone: string }>(
      `select m.phone from alerts a join members m on m.id = a.member_id
       where a.request_id = $1 and a.response = 'available' and ($2::bigint is null or m.id = $2)`, [r.id, r.assigned_member_id])).rows;
  });
  if (!out) return false;
  for (const w of out) await tell(w.phone, 'job_customer_cancelled');
  return true;
}

/** The worker (or shop) can not come after all. Chosen: the booking ends (the customer is offered someone else).
 *  Not chosen yet: they are taken off the list; with nobody else free the search goes on. */
export async function releaseJob(requestId: number, alertId: number): Promise<'was_chosen' | 'others_free' | 'nobody_left' | null> {
  const db = await getDb();
  const now = clock.now();
  return db.transaction(async (tx) => {
    const r = (await tx.query<Request & { assigned_alert_id: number | null }>("select * from requests where id = $1 and status in ('offered', 'assigned') and outcome is null for update", [requestId])).rows[0];
    if (!r) return null;
    if (r.status === 'assigned') {
      if (Number(r.assigned_alert_id) !== alertId) return null;
      await tx.query("update requests set status = 'cancelled', closed_reason = 'worker_cannot', updated_at = $2 where id = $1", [r.id, now]);
      await cancelJobs(`req:${r.ref}:followup`, tx);
      return 'was_chosen';
    }
    await tx.query("update alerts set response = 'declined', responded_at = $2 where id = $1 and response = 'available'", [alertId, now]);
    if ((await tx.query("select 1 from alerts where request_id = $1 and response = 'available'", [r.id])).rows.length) return 'others_free';
    await tx.query("update requests set status = 'searching', updated_at = $2 where id = $1", [r.id, now]);
    await cancelJobs(keyPick(r.ref), tx);
    return 'nobody_left';
  });
}

// ---- timers ----
registerJobHandler('request.round_timeout', async (p) => { await runRound(Number(p.requestId), Number(p.round)); });
registerJobHandler('request.pick_timeout', async (p) => { await assign(Number(p.requestId)); });
registerJobHandler('request.followup', async (p) => {
  const db = await getDb();
  const mod = (await db.query<{ module: Module }>('select module from requests where id = $1', [p.requestId])).rows[0]?.module;
  const h = mod && followups.get(mod);
  if (!h) return; // no questions for this module yet (services get theirs in Phase 6)
  // Claim it once: a retried job must not ask twice.
  const r = (await db.query<Request & { assigned_member_id: number }>(
    `update requests set followup_sent_at = $2 where id = $1 and status = 'assigned' and followup_sent_at is null
       and seeker_phone is not null and assigned_member_id is not null and outcome is null and stock_feedback is null
       and not exists (select 1 from reports x where x.request_id = requests.id) returning *`, [p.requestId, clock.now()])).rows[0];
  if (!r) return; // customer deleted their data, member gone, already asked, or already answered/reported
  const status = await h(r);
  if (status && status !== 'sent' && status !== 'quiet') {
    // Not delivered (e.g. real phone without an approved template): release the claim, try once more tomorrow.
    await db.query('update requests set followup_sent_at = null where id = $1', [r.id]);
    if (!p.retry) await enqueue({ type: 'request.followup', key: `req:${r.ref}:followup`, delayMs: FOLLOWUP_MS, payload: { requestId: r.id, retry: true } });
  }
});

// ---- deletion (DELETE MY DATA, retention) ----
registerDeletionHook(async (person) => {
  // Their open request stops; anyone waiting is told.
  await cancelOpen(person.phone, 'seeker_deleted');
  const db = await getDb();
  for (const r of (await db.query<{ photo: string }>(`with old as (select id, photo from requests where seeker_phone = $1 and photo is not null)
     update requests r set photo = null from old where r.id = old.id returning old.photo`, [person.phone])).rows) {
    try { rmSync(path.join(filesDir(), path.basename(r.photo)), { force: true }); } catch { /* gone */ }
  }
  // Their requests stay as anonymous records (the link to them is cut by the database when the
  // contact row goes): the problem text goes, the location is rounded to about 1 km.
  await db.query(
    `update requests set description = null, address_note = null,
            location = st_setsrid(st_makepoint(round(st_x(location::geometry)::numeric, 2), round(st_y(location::geometry)::numeric, 2)), 4326)::geography
     where seeker_phone = $1`, [person.phone]);
  // Their name, number and pin leave other people's chats too.
  await db.query(
    `update messages set kind = 'text', body = jsonb_build_object('kind', 'text', 'text', '[Details removed: this person deleted their data]'), about_ref = null
     where about_ref = $1`, [person.contactRef]);
});
