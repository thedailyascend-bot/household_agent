// Reports, strikes, suspensions, appeals, silent signals and the block record (PDF p4 gates 2-5, p5).
//  - Only the matched customer can report, once per request, within 30 days.
//  - Minor: warning + small point loss. Major: a strike. 3 strikes in 90 days (from 2+ customers):
//    30-day suspension, then back as New. Critical: paused at once; a PERSON decides within 24 h.
//  - Appeals: one tap (or APPEAL); a person answers with a reason within 48 h.
//  - Nothing here decides a review by itself; one customer's word never removes anyone.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { getDb, type Tx } from '../db/index.js';
import { t, type Lang, type TextKey } from '../i18n.js';
import { cancelJobs, enqueue, registerJobHandler } from '../jobs/queue.js';
import { send, type SendStatus } from '../messaging/outbox.js';
import { templateMessage } from '../messaging/templates.js';
import { registerDeletionHook } from '../privacy/delete.js';
import { NEEDS_REVIEW, REASONS, RULES, type Level } from './rules.js';
import { alertAdmins, scheduleDeadlineAlert } from '../admin/alerts.js';

const DAY = 86400_000;
const HOUR = 3600_000;

// ---------------------------------------------------------------- signals
export type SignalKind = 'no_show' | 'false_available' | 're_search' | 'two_identities' | 'single_reporter_strikes' | 'reporter_many_members';

/** Something nobody reported but the system noticed (PDF p4, gate 3). Shown to a person; no automatic effect. */
export async function signal(kind: SignalKind, memberId: number | null, detail: Record<string, unknown> = {}, requestId?: number, tx?: Tx): Promise<void> {
  const db = tx ?? (await getDb());
  await db.query('insert into signals (member_id, kind, request_id, detail, created_at) values ($1, $2, $3, $4, $5)',
    [memberId, kind, requestId ?? null, JSON.stringify(detail), clock.now()]);
}

// ---------------------------------------------------------------- blocks (survive DELETE MY DATA)
async function blockKey(): Promise<string> {
  const db = await getDb();
  const r = (await db.query<{ value: string }>("select value from settings where key = 'block_hash_key'")).rows[0];
  if (r) return String(r.value).replace(/"/g, '');
  const key = randomBytes(32).toString('hex');
  await db.query("insert into settings (key, value) values ('block_hash_key', $1) on conflict (key) do nothing", [JSON.stringify(key)]);
  return blockKey();
}
/** A keyed hash: the number itself is never stored in the block list. */
export async function phoneHash(phone: string): Promise<string> {
  return createHmac('sha256', await blockKey()).update(phone).digest('hex');
}
export async function blockedUntil(phone: string): Promise<Date | undefined> {
  const db = await getDb();
  const r = (await db.query<{ until: Date }>('select until from blocked_numbers where phone_hash = $1 and until > $2', [await phoneHash(phone), clock.now()])).rows[0];
  return r ? new Date(r.until) : undefined;
}

// ---------------------------------------------------------------- notices to members
async function memberContact(memberId: number, tx?: Tx): Promise<{ phone: string; lang: Lang; ref: string } | undefined> {
  const db = tx ?? (await getDb());
  return (await db.query<any>('select m.phone, k.lang, m.ref from members m join contacts k on k.phone = m.phone where m.id = $1', [memberId])).rows[0];
}
const dateText = (d: Date) => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
const reasonText = (lang: Lang, reason: string) => t(lang, `rep_${reason}` as TextKey);

type Out = Parameters<typeof send>[1];
async function notify(memberId: number, build: (lang: Lang) => Out | Promise<Out>): Promise<SendStatus | undefined> {
  const c = await memberContact(memberId);
  if (!c) return undefined;
  return send(c.phone, await build(c.lang));
}

// ---------------------------------------------------------------- suspension
/**
 * Pauses a member (inside tx) and voids every alert or offer still open for them.
 * A critical or team pause covers the PERSON: every role on that number (a plumber paused for theft
 * must not keep getting shop or property leads). A 3-strike pause covers the one role it was earned in.
 */
async function suspendTx(tx: Tx, memberId: number, reason: 'three_strikes' | 'critical_report' | 'admin', until: Date | null): Promise<boolean> {
  const now = clock.now();
  const ids = reason === 'three_strikes' ? [memberId] : (await tx.query<{ id: number }>(
    "select id from members where phone = (select phone from members where id = $1) and status in ('verified', 'suspended')", [memberId])).rows.map((r) => Number(r.id));
  let any = false;
  for (const id of ids) {
    const m = (await tx.query<{ ref: string }>(
      `update members set status = 'suspended', suspension_reason = $2, suspended_until = $3, updated_at = $4
       where id = $1 and status in ('verified', 'suspended') returning ref`, [id, reason, until, now])).rows[0];
    if (!m) continue;
    any = true;
    // Mid-request: an alert they have not answered, or an "Available" not yet picked, no longer counts.
    await tx.query(
      `update alerts a set response = 'late', responded_at = $2 from requests q
       where a.member_id = $1 and q.id = a.request_id and q.status in ('searching', 'offered') and (a.response is null or a.response = 'available')`,
      [id, now]);
    await cancelJobs(`member:${m.ref}:reinstate`, tx);
    if (reason === 'three_strikes' && until) {
      await enqueue({ type: 'member.reinstate', key: `member:${m.ref}:reinstate`, runAt: until, payload: { memberId: id } }, tx);
    }
    await audit({ actor: 'system', action: 'member.suspended', subjectRef: m.ref, reason, data: { until: until?.toISOString() ?? null } }, tx);
  }
  return any;
}

/**
 * Full restore (a report dismissed, an appeal granted, a person lifting it): NOT "returns as New".
 * A critical/team pause is lifted on every role of that number that it covered.
 */
async function liftTx(tx: Tx, memberId: number, actor: string, reasonCode: string): Promise<boolean> {
  const m0 = (await tx.query<{ phone: string; suspension_reason: string | null }>('select phone, suspension_reason from members where id = $1 and status = $2', [memberId, 'suspended'])).rows[0];
  if (!m0) return false;
  const ids = m0.suspension_reason === 'critical_report' || m0.suspension_reason === 'admin'
    ? (await tx.query<{ id: number }>("select id from members where phone = $1 and status = 'suspended' and suspension_reason = $2", [m0.phone, m0.suspension_reason])).rows.map((r) => Number(r.id))
    : [memberId];
  for (const id of ids) {
    const m = (await tx.query<{ ref: string }>(
      `update members set status = 'verified', suspension_reason = null, suspended_until = null, updated_at = $2
       where id = $1 and status = 'suspended' returning ref`, [id, clock.now()])).rows[0];
    if (!m) continue;
    await cancelJobs(`member:${m.ref}:reinstate`, tx);
    await audit({ actor, action: 'member.reinstated', subjectRef: m.ref, reason: reasonCode }, tx);
  }
  return true;
}

// The 30-day 3-strike pause ends: back as New (PDF p5). Guarded by the reason it was set for:
// a critical suspension that landed meanwhile is never lifted by this timer.
registerJobHandler('member.reinstate', async (p) => {
  const db = await getDb();
  const now = clock.now();
  const m = (await db.query<{ ref: string }>(
    `update members set status = 'verified', suspension_reason = null, suspended_until = null, new_since = $2, updated_at = $2
     where id = $1 and status = 'suspended' and suspension_reason = 'three_strikes' and suspended_until <= $2 returning ref`,
    [p.memberId, now])).rows[0];
  if (!m) return;
  await audit({ actor: 'system', action: 'member.reinstated', subjectRef: m.ref, reason: 'suspension_ended_returns_as_new' });
  await notify(Number(p.memberId), (lang) => templateMessage('member_reinstated', lang, []));
});

/** 3 active strikes in 90 days from 2+ different customers -> 30-day suspension; the strikes are then spent. */
async function checkStrikes(memberId: number): Promise<void> {
  const db = await getDb();
  const now = clock.now();
  const until = new Date(now.getTime() + RULES.suspendDays * DAY);
  const out = await db.transaction(async (tx) => {
    const active = (await tx.query<{ id: number; reporter: string | null }>(
      `select s.id, r.reporter_phone as reporter from strikes s left join reports r on r.id = s.report_id
       where s.member_id = $1 and s.status = 'active' and s.expires_at > $2 order by s.id`, [memberId, now])).rows;
    if (active.length < RULES.strikesToSuspend) return null;
    const reporters = new Set(active.map((s) => s.reporter ?? `deleted-${s.id}`));
    if (reporters.size < RULES.distinctReporters) {
      // One customer behind every strike: a person decides, the system does not.
      const already = (await tx.query("select 1 from signals where member_id = $1 and kind = 'single_reporter_strikes' and status = 'open'", [memberId])).rows.length;
      if (!already) await signal('single_reporter_strikes', memberId, { strikes: active.length }, undefined, tx);
      return null;
    }
    if (!(await suspendTx(tx, memberId, 'three_strikes', until))) return null;
    await tx.query("update strikes set status = 'spent' where id = any($1::bigint[])", [active.map((s) => s.id)]);
    return { until };
  });
  if (out) await notify(memberId, (lang) => templateMessage('member_suspended', lang, [t(lang, 'susp_three_strikes'), dateText(out.until)], ['appeal:start']));
}

// ---------------------------------------------------------------- reports
export type ReportResult =
  | { kind: 'not_allowed' | 'duplicate' | 'too_late' }
  | { kind: 'ok'; level: Level; status: 'confirmed' | 'open'; memberId: number };

/**
 * A customer reports the member matched to their request. reason 'no_show' is minor the first time
 * and major if it happened before within 90 days ("repeated no-show").
 */
export async function fileReport(target: number | { leadId: number; memberId: number }, reporterPhone: string, reason: string, source: 'followup' | 'report_button'): Promise<ReportResult> {
  if (reason !== 'no_show' && !REASONS[reason]) return { kind: 'not_allowed' };
  const lead = typeof target === 'number' ? null : target;
  if (lead && reason === 'no_show') return { kind: 'not_allowed' };
  const db = await getDb();
  const now = clock.now();
  const out = await db.transaction(async (tx): Promise<ReportResult & { ref?: string; strikeCount?: number; reportId?: number }> => {
    // About the member matched to a request, or about a broker who got this customer's lead.
    const r = lead
      ? (await tx.query<any>(
        `select null::bigint as id, l.id as lead_id, l.ref, x.member_id as assigned_member_id, l.created_at as assigned_at
         from leads l join lead_recipients x on x.lead_id = l.id
         where l.id = $1 and l.seeker_phone = $2 and x.member_id = $3 and x.delivery = 'sent' for update of l`,
        [lead.leadId, reporterPhone, lead.memberId])).rows[0]
      : (await tx.query<any>(
        `select q.id, null::bigint as lead_id, q.ref, q.assigned_member_id, q.assigned_at from requests q
         where q.id = $1 and q.seeker_phone = $2 and (q.status = 'assigned' or (q.status = 'cancelled' and q.closed_reason = 'changed_person')) and q.assigned_member_id is not null for update`,
        [target, reporterPhone])).rows[0];
    if (!r) return { kind: 'not_allowed' };
    if (now.getTime() - new Date(r.assigned_at).getTime() > RULES.reportDays * DAY) return { kind: 'too_late' };
    const memberId = Number(r.assigned_member_id);
    const dup = lead
      ? await tx.query('select 1 from reports where lead_id = $1 and member_id = $2 and reporter_phone = $3', [r.lead_id, memberId, reporterPhone])
      : await tx.query('select 1 from reports where request_id = $1 and reporter_phone = $2', [r.id, reporterPhone]);
    if (dup.rows.length) return { kind: 'duplicate' };

    let level: Level = reason === 'no_show' ? 'minor' : REASONS[reason];
    if (reason === 'no_show') {
      const before = (await tx.query(
        "select 1 from requests where assigned_member_id = $1 and outcome = 'no_show' and id <> $2 and outcome_at > $3",
        [memberId, r.id, new Date(now.getTime() - RULES.noShowRepeatDays * DAY)])).rows.length;
      if (before) level = 'major';
    }
    const status = level === 'critical' || NEEDS_REVIEW.has(reason) ? 'open' : 'confirmed';
    const points = status === 'confirmed' ? RULES.points[level] : 0;
    const rep = (await tx.query<{ id: number; ref: string }>(
      `insert into reports (ref, request_id, lead_id, member_id, reporter_phone, source, level, reason, status, points, created_at, review_due_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id, ref`,
      [`rp_${randomUUID().slice(0, 12)}`, r.id, r.lead_id, memberId, reporterPhone, source, level, reason, status, points, now,
        level === 'critical' ? new Date(now.getTime() + RULES.criticalReviewHours * HOUR)
          : status === 'open' ? new Date(now.getTime() + RULES.appealHours * HOUR) : null])).rows[0];
    let strikeCount: number | undefined;
    if (level === 'major') {
      await tx.query('insert into strikes (member_id, report_id, status, created_at, expires_at) values ($1, $2, $3, $4, $5)',
        [memberId, rep.id, 'active', now, new Date(now.getTime() + RULES.strikeDays * DAY)]);
      strikeCount = Number((await tx.query<{ n: number }>(
        "select count(*)::int as n from strikes where member_id = $1 and status = 'active' and expires_at > $2", [memberId, now])).rows[0].n);
    }
    if (level === 'critical') await suspendTx(tx, memberId, 'critical_report', null);
    // One customer reporting many different members is itself worth a look.
    const many = Number((await tx.query<{ n: number }>(
      'select count(distinct member_id)::int as n from reports where reporter_phone = $1 and created_at > $2',
      [reporterPhone, new Date(now.getTime() - 30 * DAY)])).rows[0].n);
    if (many >= 3) await signal('reporter_many_members', null, { members: many, reportRef: rep.ref }, r.id ?? undefined, tx);
    await audit({ actor: 'seeker', action: 'report.filed', subjectRef: rep.ref, reason, data: { [lead ? 'lead' : 'request']: r.ref, level, status } }, tx);
    return { kind: 'ok', level, status, memberId, ref: rep.ref, strikeCount, reportId: Number(rep.id) };
  });
  if (out.kind !== 'ok') return out;

  // Something only a person can decide: tell the admins now, and again if it is still open at the deadline.
  if (out.status === 'open' && out.reportId) {
    await alertAdmins(out.level === 'critical' ? 'critical' : 'review');
    await scheduleDeadlineAlert('report', out.reportId, new Date(clock.now().getTime() + (out.level === 'critical' ? RULES.criticalReviewHours : RULES.appealHours) * HOUR));
  }

  // Notices (the consequence stands even if a notice cannot be delivered).
  if (out.level === 'minor' && out.status === 'confirmed') {
    await notify(out.memberId, (lang) => templateMessage('member_warning', lang, [reasonText(lang, reason), String(RULES.points.minor)], ['appeal:start']));
  } else if (out.level === 'major') {
    await notify(out.memberId, (lang) => templateMessage('member_strike', lang, [reasonText(lang, reason), String(out.strikeCount ?? 1)], ['appeal:start']));
    await checkStrikes(out.memberId);
  } else if (out.level === 'critical') {
    await notify(out.memberId, (lang) => templateMessage('member_suspended', lang, [t(lang, 'susp_critical'), t(lang, 'susp_until_review')], ['appeal:start']));
  }
  return { kind: 'ok', level: out.level, status: out.status, memberId: out.memberId };
}

// ---------------------------------------------------------------- a person decides
/** Dismiss: the report has no effect (its strike is reversed; a suspension it caused is lifted in full). */
/** Inside tx: the report stops counting; its strike is reversed; a pause it CAUSED (and only that) is lifted. */
async function dismissTx(tx: Tx, reportId: number, admin: string, note: string | null): Promise<{ memberId: number; lifted: boolean } | null> {
  const r = (await tx.query<any>(
    `update reports set status = 'dismissed', points = 0, reviewed_at = $2, reviewed_by = $3, review_note = coalesce($4, review_note)
     where id = $1 and status <> 'dismissed' returning id, ref, member_id, level`, [reportId, clock.now(), admin, note || null])).rows[0];
  if (!r) return null;
  const struck = (await tx.query<{ status: string }>(
    "update strikes s set status = 'reversed' from strikes old where s.id = old.id and s.report_id = $1 and s.status <> 'reversed' returning old.status",
    [r.id])).rows;
  const m = (await tx.query<any>('select status, suspension_reason, phone from members where id = $1', [r.member_id])).rows[0];
  let lifted = false;
  // Critical: lift only if no other critical report against this person is still standing.
  // 3-strike: lift only if this report's strike was one of those spent on the pause.
  if (m?.status === 'suspended' && ((r.level === 'critical' && m.suspension_reason === 'critical_report'
    && !(await tx.query(
      "select 1 from reports x join members y on y.id = x.member_id where y.phone = $1 and x.level = 'critical' and x.status <> 'dismissed' and x.id <> $2",
      [m.phone, r.id])).rows.length)
    || (m.suspension_reason === 'three_strikes' && struck.some((s) => s.status === 'spent')))) {
    lifted = await liftTx(tx, Number(r.member_id), admin, 'report_dismissed');
  }
  await audit({ actor: admin, action: 'report.dismissed', subjectRef: r.ref, reason: 'reviewed' }, tx);
  return { memberId: Number(r.member_id), lifted };
}

export async function dismissReport(reportId: number, admin: string, note: string): Promise<boolean> {
  const db = await getDb();
  const out = await db.transaction((tx) => dismissTx(tx, reportId, admin, note));
  if (!out) return false;
  await notify(out.memberId, (lang) => templateMessage('account_update', lang, [t(lang, out.lifted ? 'upd_lifted' : 'upd_dismissed'), note || '-']));
  return true;
}

/** Uphold a report waiting for a person (critical or "other"): it counts; a critical suspension stays. */
export async function upholdReport(reportId: number, admin: string, note: string): Promise<boolean> {
  const db = await getDb();
  const r = await db.transaction(async (tx) => {
    const x = (await tx.query<any>(
      `update reports set status = 'confirmed', points = case level when 'critical' then $5::int when 'major' then $6::int else $7::int end,
         reviewed_at = $2, reviewed_by = $3, review_note = $4 where id = $1 and status = 'open' returning ref, member_id, level`,
      [reportId, clock.now(), admin, note || null, RULES.points.critical, RULES.points.major, RULES.points.minor])).rows[0];
    if (x) await audit({ actor: admin, action: 'report.upheld', subjectRef: x.ref, reason: 'reviewed', data: { level: x.level } }, tx);
    return x;
  });
  if (!r) return false;
  await notify(Number(r.member_id), (lang) => templateMessage('account_update', lang, [t(lang, r.level === 'critical' ? 'upd_upheld_critical' : 'upd_upheld'), note || '-']));
  return true;
}

export async function adminSuspend(memberId: number, admin: string): Promise<boolean> {
  const db = await getDb();
  const ok = await db.transaction((tx) => suspendTx(tx, memberId, 'admin', null));
  if (ok) await notify(memberId, (lang) => templateMessage('member_suspended', lang, [t(lang, 'susp_admin'), t(lang, 'susp_until_review')], ['appeal:start']));
  return ok;
}
export async function adminLift(memberId: number, admin: string): Promise<boolean> {
  const db = await getDb();
  const ok = await db.transaction((tx) => liftTx(tx, memberId, admin, 'lifted_by_admin'));
  if (ok) await notify(memberId, (lang) => templateMessage('account_update', lang, [t(lang, 'upd_lifted'), '-']));
  return ok;
}

// ---------------------------------------------------------------- appeals
export type AppealResult = { kind: 'nothing' } | { kind: 'already'; dueAt: Date } | { kind: 'ok'; id: number; dueAt: Date };

/** One tap: appeals the current suspension, else the latest report in the last 30 days. */
export async function fileAppeal(phone: string): Promise<AppealResult> {
  const r = await fileAppealTx(phone);
  if (r.kind === 'ok') {
    await alertAdmins('appeal');
    await scheduleDeadlineAlert('appeal', r.id, r.dueAt);
  }
  return r;
}

async function fileAppealTx(phone: string): Promise<AppealResult> {
  const db = await getDb();
  const now = clock.now();
  return db.transaction(async (tx) => {
    const m = (await tx.query<any>("select id, ref, status, suspension_reason, phone from members where phone = $1 and status in ('verified', 'suspended') order by (status = 'suspended') desc limit 1", [phone])).rows[0];
    if (!m) return { kind: 'nothing' };
    const open = (await tx.query<{ due_at: Date }>("select due_at from appeals where member_id = $1 and status = 'open'", [m.id])).rows[0];
    if (open) return { kind: 'already', dueAt: new Date(open.due_at) };
    // Record exactly what is appealed: for a critical pause, the critical report behind it; otherwise the latest report.
    const report = m.status === 'suspended' && m.suspension_reason === 'critical_report'
      ? (await tx.query<{ id: number }>(
        `select x.id from reports x join members y on y.id = x.member_id where y.phone = $1 and x.level = 'critical' and x.status <> 'dismissed'
         order by x.id desc limit 1`, [m.phone])).rows[0]
      : m.status === 'suspended' ? undefined
        : (await tx.query<{ id: number }>(
          "select id from reports where member_id = $1 and status <> 'dismissed' and created_at > $2 order by id desc limit 1",
          [m.id, new Date(now.getTime() - 30 * DAY)])).rows[0];
    if (m.status !== 'suspended' && !report) return { kind: 'nothing' };
    const due = new Date(now.getTime() + RULES.appealHours * HOUR);
    const a = (await tx.query<{ id: number; ref: string }>(
      `insert into appeals (ref, member_id, kind, report_id, status, created_at, due_at) values ($1, $2, $3, $4, 'open', $5, $6) returning id, ref`,
      [`ap_${randomUUID().slice(0, 12)}`, m.id, m.status === 'suspended' ? 'suspension' : 'report', report?.id ?? null, now, due])).rows[0];
    await audit({ actor: m.ref, action: 'appeal.filed', subjectRef: a.ref, data: { kind: m.status === 'suspended' ? 'suspension' : 'report' } }, tx);
    return { kind: 'ok', id: Number(a.id), dueAt: due };
  });
}

export async function setAppealNote(appealId: number, note: string): Promise<void> {
  const db = await getDb();
  await db.query("update appeals set note = $2 where id = $1 and status = 'open'", [appealId, note.slice(0, 300)]);
}

/** The team asks the member something about their appeal; the answer comes back on the appeal. */
export async function askAppeal(appealId: number, admin: string, question: string): Promise<boolean> {
  const q = question.trim().slice(0, 500);
  if (!q) return false;
  const db = await getDb();
  const a = (await db.query<{ id: number; ref: string; member_id: number }>(
    "update appeals set waiting_member = true where id = $1 and status = 'open' returning id, ref, member_id", [appealId])).rows[0];
  if (!a) return false;
  await db.query("insert into appeal_messages (appeal_id, sender, body, created_by, created_at) values ($1, 'team', $2, $3, $4)", [appealId, q, admin, clock.now()]);
  await audit({ actor: admin, action: 'appeal.asked', subjectRef: a.ref, reason: 'more_info' });
  const c = await memberContact(Number(a.member_id));
  if (c) {
    await send(c.phone, templateMessage('appeal_question', c.lang, [q], [`apq:${appealId}`]), { aboutRef: c.ref });
    // their next message is the answer (the button does the same if they were doing something else meanwhile)
    await db.query(
      `insert into conversation_state (phone, flow, step, data, updated_at) values ($1, 'appeal', 'answer', $2, $3)
       on conflict (phone) do update set flow = excluded.flow, step = excluded.step, data = excluded.data, updated_at = excluded.updated_at
       where conversation_state.flow is null`, // never in the middle of something else: then the Reply button starts it
      [c.phone, JSON.stringify({ appealId }), clock.now()]);
  }
  return true;
}

/** The member's answer to the team's question: kept on the appeal; the team is told, with at least 24 hours left. */
export async function answerAppeal(appealId: number, phone: string, text: string): Promise<boolean> {
  const db = await getDb();
  const now = clock.now();
  const a = (await db.query<{ id: number }>(
    `update appeals a set waiting_member = false, due_at = greatest(a.due_at, $3::timestamptz + interval '24 hours')
     from members m where a.id = $1 and m.id = a.member_id and m.phone = $2 and a.status = 'open' returning a.id`, [appealId, phone, now])).rows[0];
  if (!a) return false;
  await db.query("insert into appeal_messages (appeal_id, sender, body, created_at) values ($1, 'member', $2, $3)", [appealId, text.slice(0, 500), now]);
  await alertAdmins('appeal');
  return true;
}

export type AppealDecision = 'grant' | 'grant_warning' | 'deny';

/** What stays when an appeal is denied, in the member's language: sent with the decision, at once. */
async function consequence(a: { member_id: number; kind: string; report_id: number | null }, lang: Lang): Promise<string> {
  const db = await getDb();
  const m = (await db.query<any>('select status, suspended_until from members where id = $1', [a.member_id])).rows[0];
  if (a.kind === 'suspension' || m?.status === 'suspended') {
    return m?.suspended_until
      ? t(lang, 'cons_paused_until', { date: new Date(m.suspended_until).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }) })
      : t(lang, 'cons_paused_review');
  }
  const r = a.report_id ? (await db.query<any>('select level, points from reports where id = $1', [a.report_id])).rows[0] : undefined;
  const strikes = Number((await db.query<{ n: number }>(
    "select count(*)::int as n from strikes where member_id = $1 and status = 'active' and expires_at > $2", [a.member_id, clock.now()])).rows[0]?.n ?? 0);
  const points = Number(r?.points ?? RULES.points[(r?.level ?? 'minor') as Level]);
  if (r?.level === 'minor') return t(lang, 'cons_warning', { points });
  return t(lang, 'cons_strike', { points, strikes, max: RULES.strikesToSuspend, days: RULES.suspendDays });
}

/** A person answers, with a reason (sent to the member; only a code goes in the legal log).
 *  grant: reversed. grant_warning: reversed, and the reason is sent as a warning. deny: it stays, and the member is
 *  told at once what that means for them (points, strikes, pause). */
export async function decideAppeal(appealId: number, decision: AppealDecision | boolean, admin: string, reason: string): Promise<boolean> {
  if (!reason.trim()) return false;
  const d: AppealDecision = decision === true ? 'grant' : decision === false ? 'deny' : decision;
  const grant = d !== 'deny';
  const db = await getDb();
  const a = (await db.query<any>(
    `update appeals set status = $2, decided_at = $3, decided_by = $4, decision_reason = $5, with_warning = $6, waiting_member = false
     where id = $1 and status = 'open' returning id, ref, member_id, kind, report_id`,
    [appealId, grant ? 'granted' : 'denied', clock.now(), admin, reason, d === 'grant_warning'])).rows[0];
  if (!a) return false;
  await audit({ actor: admin, action: d === 'deny' ? 'appeal.denied' : d === 'grant_warning' ? 'appeal.granted_warning' : 'appeal.granted', subjectRef: a.ref, reason: 'reviewed' });
  if (grant) {
    // Remove ONLY what was appealed, and lift only a pause that it caused (never a different, later one).
    await db.transaction(async (tx) => {
      if (a.report_id) { await dismissTx(tx, Number(a.report_id), admin, null); return; }
      if (a.kind !== 'suspension') return;
      const m = (await tx.query<any>('select status, suspension_reason from members where id = $1', [a.member_id])).rows[0];
      if (m?.status !== 'suspended') return;
      if (m.suspension_reason === 'three_strikes') {
        // The strikes spent on this pause (and their reports) stop counting.
        const spent = (await tx.query<{ report_id: number }>("select report_id from strikes where member_id = $1 and status = 'spent'", [a.member_id])).rows;
        for (const s of spent) if (s.report_id) await dismissTx(tx, Number(s.report_id), admin, null);
        await liftTx(tx, Number(a.member_id), admin, 'appeal_granted');
      } else if (m.suspension_reason === 'admin') {
        await liftTx(tx, Number(a.member_id), admin, 'appeal_granted');
      }
    });
  }
  if (d === 'deny') {
    const id = Number(a.member_id);
    await notify(id, async (lang) => templateMessage('account_update', lang, [`${t(lang, 'upd_appeal_denied')}. ${await consequence(a, lang)}`, reason]));
  } else {
    await notify(Number(a.member_id), (lang) => templateMessage('account_update', lang,
      [t(lang, d === 'grant_warning' ? 'upd_appeal_granted_warning' : 'upd_appeal_granted'), reason]));
  }
  return true;
}

// ---------------------------------------------------------------- deletion keeps a block
registerDeletionHook(async (person) => {
  if (!person.memberIds.length) return;
  const db = await getDb();
  const now = clock.now();
  const rows = (await db.query<any>(
    `select m.status, m.suspension_reason, m.suspended_until,
            (select max(expires_at) from strikes s where s.member_id = m.id and s.status = 'active' and s.expires_at > $2) as strikes_until
     from members m where m.id = any($1::bigint[])`, [person.memberIds, now])).rows;
  let until: Date | undefined;
  let reason = '';
  for (const r of rows) {
    const candidates: Array<[Date, string]> = [];
    if (r.status === 'suspended') {
      candidates.push([r.suspended_until ? new Date(r.suspended_until) : new Date(now.getTime() + RULES.blockAfterCriticalDays * DAY), r.suspension_reason ?? 'suspended']);
    }
    if (r.strikes_until) candidates.push([new Date(r.strikes_until), 'active_strikes']);
    for (const [d, why] of candidates) if (!until || d > until) { until = d; reason = why; }
  }
  if (!until) return;
  await db.query(
    `insert into blocked_numbers (phone_hash, reason, until, created_at) values ($1, $2, $3, $4)
     on conflict (phone_hash) do update set until = greatest(blocked_numbers.until, excluded.until), reason = excluded.reason`,
    [await phoneHash(person.phone), reason, until, now]);
  await audit({ actor: 'system', action: 'member.blocked_after_deletion', subjectRef: person.contactRef, reason, data: { until: until.toISOString() } });
});
