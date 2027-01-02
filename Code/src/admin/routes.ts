// Admin dashboard API (localhost only, like the simulator; a login is added before it ever goes online).
// Opening a person's details is recorded in the legal log (DPDP: who saw personal data, and when).
import { currentAdmin } from './auth.js';
import path from 'node:path';
import express, { type Router } from 'express';
import { audit } from '../audit.js';
import { whatsappConfigured } from '../channels/whatsapp/client.js';
import { clock } from '../clock.js';
import { existsSync } from 'node:fs';
import { config, missingEnv, uploadsDir } from '../config.js';
import { MEMBER_SQL, WAITING_SQL } from '../members/support.js';
import { getDb } from '../db/index.js';
import { whatWeKnow } from '../conversation/brain.js';
import { skipAndRun } from '../jobs/queue.js';
import { CONSENT_VERSION, MATCH_RADIUS_KM, RETENTION } from '../privacy/policy.js';
import { websiteMissing } from '../website/pages.js';
import { RULES, SCORE } from '../safety/rules.js';
import { getWeights } from '../safety/weights.js';
import { BROKER_LEAD_VALUE, JOB_VALUE, SHOP_REFERRAL_VALUE } from '../reports/rates.js';
import { MAX_ROUNDS, NEW_MEMBER_JOBS, PER_ROUND, PICK_MS, ROUND_MS } from '../services/engine.js';
import { fromRoot } from '../paths.js';

const staticDir = fromRoot('public', 'admin');
const IST_MS = 5.5 * 3600_000;
const DAY_MS = 86400_000;

/** Start of "today" in India time, on the app clock. */
function istDayStart(d: Date): Date {
  return new Date(Math.floor((d.getTime() + IST_MS) / DAY_MS) * DAY_MS - IST_MS);
}

const int = (v: unknown, def: number, max: number) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : def;
};

export function adminRouter(): Router {
  const r = express.Router();
  r.use('/admin/api', express.json({ limit: '100kb' }));

  r.get('/admin/api/overview', async (_req, res) => {
    const db = await getDb();
    const now = clock.now();
    const today = istDayStart(now);
    const day = new Date(now.getTime() - DAY_MS);
    const one = async (sql: string, params: unknown[] = []) => (await db.query<any>(sql, params)).rows[0];
    // Switch-on rule (PDF p7): share of requests answered ("Available") within 5 minutes.
    const requests = await one(
      `select count(*)::int as today,
              count(*) filter (where first_response_at is not null and first_response_at - created_at <= interval '5 minutes')::int as answered5,
              count(*) filter (where status = 'unanswered')::int as unanswered,
              count(*) filter (where status in ('searching', 'offered'))::int as open
       from requests where created_at >= $1`, [today]);
    // Reviews only a person can do (PDF p4-5): critical reports in 24 h, appeals in 48 h. Nothing alerts an
    // admin elsewhere yet, so the dashboard is where these are seen.
    const reviews = await one(
      `select (select count(*)::int from reports where status = 'open') as open_reports,
              (select count(*)::int from reports where status = 'open' and review_due_at < $1) as overdue_reports,
              (select count(*)::int from appeals where status = 'open') as open_appeals,
              (select count(*)::int from appeals where status = 'open' and due_at < $1) as overdue_appeals,
              (select count(*)::int from signals where status = 'open') as signals`, [now]);
    const members = await one(
      `select count(*) filter (where status = 'pending_review')::int as pending, count(*) filter (where status = 'verified')::int as verified,
              count(*) filter (where status = 'suspended')::int as suspended from members`);
    const [contacts, msgs, active, jobs, auditToday] = await Promise.all([
      one(`select count(*)::int as total, count(*) filter (where channel = 'whatsapp')::int as real,
                  count(*) filter (where channel = 'sim')::int as sim, count(*) filter (where created_at >= $1)::int as new_today
           from contacts`, [today]),
      one(`select count(*) filter (where direction = 'in')::int as inbound, count(*) filter (where direction = 'out')::int as outbound,
                  count(*) filter (where status in ('failed', 'blocked_window'))::int as undelivered
           from messages where created_at >= $1`, [today]),
      one('select count(*)::int as n from contacts where last_inbound_app_at >= $1', [day]),
      one(`select count(*) filter (where status = 'pending')::int as pending, count(*) filter (where status = 'failed')::int as failed,
                  min(run_at) filter (where status = 'pending') as next_run
           from jobs`),
      one('select count(*)::int as n from audit_log where at >= $1', [today]),
    ]);
    // Messages per India-time day, last 14 days (app clock).
    const since = new Date(today.getTime() - 13 * DAY_MS);
    const perDay = (await db.query<{ day: string; inbound: number; outbound: number }>(
      `select to_char((created_at at time zone 'Asia/Kolkata')::date, 'YYYY-MM-DD') as day,
              count(*) filter (where direction = 'in')::int as inbound, count(*) filter (where direction = 'out')::int as outbound
       from messages where created_at >= $1 group by 1 order by 1`, [since],
    )).rows;
    const days = Array.from({ length: 14 }, (_, i) => {
      const key = new Date(since.getTime() + i * DAY_MS + IST_MS).toISOString().slice(0, 10);
      const row = perDay.find((p) => p.day === key);
      return { day: key, inbound: row?.inbound ?? 0, outbound: row?.outbound ?? 0 };
    });
    const sup = (await db.query<{ support: number; customerSupport: number }>(
      `select count(*) filter (where ${MEMBER_SQL('s.phone')})::int as support, count(*) filter (where not ${MEMBER_SQL('s.phone')})::int as "customerSupport" from support_chats s where ${WAITING_SQL('s')}`)).rows[0]!;
    res.json({ now, ...sup, contacts, members, requests, reviews, messagesToday: msgs, activeChats24h: active.n, jobs, auditToday: auditToday.n, days });
  });

  r.get('/admin/api/contacts', async (req, res) => {
    const db = await getDb();
    const q = String(req.query.q ?? '').trim();
    const limit = int(req.query.limit, 100, 500);
    const rows = await db.query(
      `select c.phone, c.ref, c.channel, c.display_name, c.lang, c.created_at, c.last_inbound_app_at,
              s.flow, s.step,
              (select count(*)::int from messages m where m.phone = c.phone) as messages,
              (select max(created_at) from messages m where m.phone = c.phone) as last_message_at
       from contacts c left join conversation_state s on s.phone = c.phone
       where $1 = '' or strpos(c.phone, $1) > 0 or strpos(lower(coalesce(c.display_name, '')), lower($1)) > 0 or c.ref = $1
       order by last_message_at desc nulls last limit $2`,
      [q.replace(/^\+/, '').replace(/\s+/g, q.match(/^[+\d\s]+$/) ? '' : ' '), limit],
    );
    res.json(rows.rows);
  });

  r.get('/admin/api/contacts/:phone', async (req, res) => {
    const db = await getDb();
    const contact = (await db.query<any>('select * from contacts where phone = $1', [req.params.phone])).rows[0];
    if (!contact) { res.status(404).json({ error: 'Not found' }); return; }
    const [messages, state, members, known] = await Promise.all([
      db.query('select id, direction, channel, kind, body, status, error, created_at from messages where phone = $1 order by id desc limit 300', [contact.phone]),
      db.query('select flow, step, data, updated_at from conversation_state where phone = $1', [contact.phone]),
      db.query("select id, role, status from members where phone = $1 and status <> 'draft' order by id", [contact.phone]),
      whatWeKnow(contact.phone),
    ]);
    await audit({ actor: currentAdmin(), action: 'admin.viewed_contact', subjectRef: contact.ref, reason: 'Opened in dashboard' });
    res.json({ contact, state: state.rows[0] ?? null, members: members.rows, messages: messages.rows.reverse(), known });
  });

  // A photo or a voice note sent in a chat (not a verification photo): opening it is logged.
  r.get('/admin/api/messages/:id/:what', async (req, res, next) => {
    const what = req.params.what;
    if (what !== 'photo' && what !== 'voice') return next();
    const db = await getDb();
    const m = (await db.query<any>(
      "select m.body->>'file' as file, c.ref from messages m join contacts c on c.phone = m.phone where m.id = $1 and m.kind = $2",
      [req.params.id, what === 'photo' ? 'image' : 'audio'])).rows[0];
    const full = m?.file && path.join(uploadsDir(), path.basename(m.file));
    if (!full || !existsSync(full)) { res.status(404).send(what === 'photo' ? 'Photo not found' : 'Voice note not found'); return; }
    await audit({ actor: currentAdmin(), action: what === 'photo' ? 'admin.viewed_photo' : 'admin.played_voice', subjectRef: m.ref, data: { kind: 'chat' } });
    res.set('Cache-Control', 'no-store');
    res.sendFile(full);
  });

  r.get('/admin/api/jobs', async (req, res) => {
    const db = await getDb();
    const status = String(req.query.status ?? 'pending');
    const valid = ['pending', 'running', 'done', 'failed', 'cancelled'];
    const rows = await db.query(
      `select id, type, key, run_at, status, attempts, last_error, created_at, finished_at, payload
       from jobs where ($1 = 'all' or status = $1)
       order by case when status in ('pending', 'running') then run_at end asc nulls last, id desc limit $2`,
      [valid.includes(status) ? status : 'all', int(req.query.limit, 200, 1000)],
    );
    res.json(rows.rows);
  });

  r.post('/admin/api/jobs/:id/cancel', async (req, res) => {
    const db = await getDb();
    const row = (await db.query<any>("update jobs set status = 'cancelled', finished_at = $2 where id = $1 and status = 'pending' returning id, type", [req.params.id, clock.now()])).rows[0];
    if (!row) { res.status(409).json({ error: 'Only a pending timer can be cancelled' }); return; }
    await audit({ actor: currentAdmin(), action: 'admin.job_cancelled', reason: 'Cancelled in dashboard', data: { jobId: row.id, type: row.type } });
    res.json({ ok: true });
  });

  r.post('/admin/api/jobs/:id/retry', async (req, res) => {
    const db = await getDb();
    const row = (await db.query<any>("update jobs set status = 'pending', attempts = 0, last_error = null, run_at = $2, finished_at = null where id = $1 and status = 'failed' returning id, type", [req.params.id, clock.now()])).rows[0];
    if (!row) { res.status(409).json({ error: 'Only a failed timer can be retried' }); return; }
    await audit({ actor: currentAdmin(), action: 'admin.job_retried', reason: 'Retried in dashboard', data: { jobId: row.id, type: row.type } });
    res.json({ ok: true });
  });

  r.get('/admin/api/audit', async (req, res) => {
    const db = await getDb();
    const action = String(req.query.action ?? '').trim();
    const subject = String(req.query.subject ?? '').trim();
    const before = Number(req.query.before) || null;
    const rows = await db.query(
      `select id, at, real_at, actor, action, subject_ref, reason, data from audit_log
       where ($1 = '' or strpos(lower(action), lower($1)) > 0) and ($2 = '' or subject_ref = $2) and ($3::bigint is null or id < $3)
       order by id desc limit $4`,
      [action, subject, before, int(req.query.limit, 100, 500)],
    );
    res.json(rows.rows);
  });

  r.get('/admin/api/settings', async (_req, res) => {
    const db = await getDb();
    const later = missingEnv();
    res.json({
      me: currentAdmin(),
      agentName: config.agentName, launchArea: config.launchArea, billingEnabled: config.billingEnabled,
      clock: { now: clock.now(), offsetMs: clock.offsetMs() },
      database: db.kind === 'pglite' ? 'Local (PGlite, in Code\\data)' : 'Online Postgres',
      safety: { rules: RULES, score: { ...SCORE, weights: (await getWeights()).worker } },
      reports: { launchDate: config.launchDate || null, jobValue: JOB_VALUE, shopReferral: SHOP_REFERRAL_VALUE, brokerLead: BROKER_LEAD_VALUE },
      property: { agentWhatsAppNumber: config.agentWhatsAppNumber || null, pdfBrowser: existsSync(config.pdfBrowser) ? 'found' : 'missing', listingDays: 60 },
      matching: { radiusKm: MATCH_RADIUS_KM, perRound: PER_ROUND, maxRounds: MAX_ROUNDS, roundMinutes: ROUND_MS / 60000, pickMinutes: PICK_MS / 60000, newMemberJobs: NEW_MEMBER_JOBS },
      privacy: {
        consentVersion: CONSENT_VERSION,
        grievanceOfficer: config.grievance.name ? `${config.grievance.name}${config.grievance.email ? ` (${config.grievance.email})` : ''}` : null,
        privacyPolicyUrl: config.privacyUrl || null,
        privacyPolicyUrlTa: config.privacyUrlTa || null,
        retentionDays: RETENTION,
      },
      website: { url: config.siteUrl || null, preview: `http://localhost:${config.webhookPort}/`, missing: websiteMissing() },
      integrations: {
        whatsapp: whatsappConfigured() ? 'connected' : 'not set yet',
        ai: later.includes('ANTHROPIC_API_KEY') ? 'not set yet' : 'key set',
        payments: later.some((k) => k.startsWith('RAZORPAY')) ? 'not set yet' : 'test keys set',
      },
    });
  });

  r.post('/admin/api/clock/skip', async (req, res) => {
    const minutes = Number(req.body?.minutes);
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 400 * 24 * 60) { res.status(400).json({ error: 'minutes must be 1 to 576000' }); return; }
    const ran = await skipAndRun(minutes * 60_000);
    await audit({ actor: currentAdmin(), action: 'admin.clock_skipped', reason: 'Demo time-skip', data: { minutes, jobsRun: ran } });
    res.json({ now: clock.now(), offsetMs: clock.offsetMs(), jobsRun: ran });
  });

  r.get('/admin', (_req, res) => res.sendFile(path.join(staticDir, 'index.html')));
  r.use('/admin', express.static(staticDir, { index: false }));
  return r;
}
