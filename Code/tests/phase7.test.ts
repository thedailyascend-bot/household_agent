// Phase 7 tests: per-member counts, the monthly report (once per month, never to a paused member, no
// "top X%" in tiny groups, from month 2), MY SCORE, and the dashboard's reports and demand log.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on', AGENT_WHATSAPP_NUMBER: '',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', LAUNCH_DATE: '',
});

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { clock } = await import('../src/clock.js');
const { config } = await import('../src/config.js');
const { cancelJobs } = await import('../src/jobs/queue.js');
const { monthOf, monthRange, sendMonthlyReports } = await import('../src/reports/monthly.js');
const { CONSENT_VERSION } = await import('../src/privacy/policy.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  await cancelJobs('privacy.retention'); await cancelJobs('billing.daily');
});
after(async () => { await app.stop(); });

const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const get = async (p: string) => (await fetch(base + p)).json() as Promise<any>;
const say = (phone: string, body: unknown) => post(`/sim/api/phones/${phone}/inbound`, body);
const text = (phone: string, t: string) => say(phone, { kind: 'text', text: t });
const tap = (phone: string, id: string) => say(phone, { kind: 'choice', id, title: id });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const outs = async (phone: string) => q<any>("select id, kind, body from messages where phone = $1 and direction = 'out' order by id", [phone]);
const lastOut = async (phone: string) => (await outs(phone)).at(-1);
const bodyText = (m: any) => JSON.stringify(m?.body ?? null);

/** Skips to just after the next "1st of the month, 9 am India time" — when the monthly reports go out. */
async function skipToNextReportRun(): Promise<void> {
  const job = (await q<{ run_at: Date }>("select run_at from jobs where key = 'reports.monthly' and status = 'pending'"))[0];
  const minutes = Math.ceil((new Date(job.run_at).getTime() - clock.now().getTime()) / 60000) + 1;
  await post('/admin/api/clock/skip', { minutes });
}

let seq = 0;
async function member(role: string, name: string, slug: string | null, opts: { business?: string; status?: string } = {}) {
  const phone = `9140000${String(++seq).padStart(5, '0')}`;
  const now = clock.now();
  await q(`insert into contacts (phone, ref, channel, display_name, lang, consent_version, consented_at, last_inbound_app_at, last_inbound_real_at, created_at)
           values ($1, $2, 'sim', $3, 'en', $4, $5, $5, $5, $5)`, [phone, `c_r${seq}`, name, CONSENT_VERSION, now]);
  const m = (await q<{ id: number }>(
    `insert into members (ref, phone, role, status, full_name, business_name, birth_year, category_id, location, created_at, updated_at, verified_at)
     values ($1, $2, $3, $4, $5, $6, 1985, (select id from categories where slug = $7), st_setsrid(st_makepoint(80.1555, 13.115), 4326)::geography, $8, $8, $8) returning id`,
    [`m_r${seq}`, phone, role, opts.status ?? 'verified', name, opts.business ?? null, slug, now]))[0];
  return { phone, id: Number(m.id), name };
}
async function customer(name: string) {
  const phone = (await (await post('/sim/api/phones', { name })).json()).phone;
  await text(phone, 'hi');
  await tap(phone, 'consent:yes:en');
  return phone;
}

test('months are India-time calendar months', () => {
  const { from, to } = monthRange('2026-12');
  assert.equal(from.toISOString(), '2026-11-30T18:30:00.000Z');
  assert.equal(to.toISOString(), '2026-12-31T18:30:00.000Z');
  assert.equal(monthOf(new Date('2026-11-30T18:30:00Z')), '2026-12');
  assert.equal(monthOf(new Date('2026-11-30T18:29:59Z')), '2026-11');
});

let ravi: any;
let reportMonth = '';

test('the monthly report: alerts, jobs won, ESTIMATED earnings; sent once on the 1st for the month before', async () => {
  ravi = await member('worker', 'Ravi Kumar', 'plumber');
  const c = await customer('Anitha');
  await text(c, 'pipe leak now in Ambattur OT');
  const r = (await q<any>('select * from requests where seeker_phone = $1', [c]))[0];
  const [a] = await q<any>('select id from alerts where request_id = $1', [r.id]);
  await tap(ravi.phone, `job:avail:${a.id}`);
  await tap(c, `job:pick:${a.id}`);
  reportMonth = monthOf(clock.now());
  await skipToNextReportRun();
  const rows = await q<any>('select * from monthly_reports where member_id = $1', [ravi.id]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].month, reportMonth);
  assert.equal(rows[0].delivery, 'sent');
  const msg = (await outs(ravi.phone)).find((m) => bodyText(m).includes('report'));
  const body = bodyText(msg);
  assert.match(body, /You received 1 job alerts/);
  assert.match(body, /You won 1 jobs/);
  assert.match(body, /Estimated earnings ₹750/);
  assert.match(body, /All of this was free this month/);
  assert.match(body, /Reply MY SCORE/);
});

test('a second month: no activity -> no message (recorded as skipped); the first month is never sent twice', async () => {
  const before = (await outs(ravi.phone)).length;
  await skipToNextReportRun();
  const rows = await q<any>('select month, delivery from monthly_reports where member_id = $1 order by month', [ravi.id]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].month, reportMonth);
  assert.equal(rows[1].delivery, 'skipped_no_activity');
  assert.equal((await outs(ravi.phone)).length, before);
  const again = await sendMonthlyReports(reportMonth); // a re-run of the same month sends nothing
  assert.equal(again.sent, 0);
});

test('paused members get no report; months before LAUNCH_DATE are not reported', async () => {
  const paused = await member('worker', 'Paused Pandi', 'plumber', { status: 'suspended' });
  const month = monthOf(clock.now());
  await q(`insert into alerts (request_id, member_id, round, slot, distance_m, rank_score, sent_at, delivery)
           select id, $1, 1, 'new', 100, 50, $2, 'sent' from requests limit 1`, [paused.id, clock.now()]);
  await sendMonthlyReports(month);
  assert.equal((await q('select 1 from monthly_reports where member_id = $1', [paused.id])).length, 0);
  (config as any).launchDate = '2099-01-01';
  try {
    const r = await sendMonthlyReports('2098-12');
    assert.deepEqual(r, { sent: 0, skipped: 0, failed: 0 });
  } finally { (config as any).launchDate = ''; }
});

test('"top X%" only in groups of 5 or more, only for the top half', async () => {
  const month = monthOf(clock.now());
  const painters = [];
  for (let i = 0; i < 5; i++) painters.push(await member('worker', `Painter ${i}`, 'painter'));
  const past = await customer('Past customer');
  for (const [i, p] of painters.entries()) {
    for (let k = 0; k < 10; k++) {
      await q(`insert into requests (ref, module, seeker_phone, category_id, urgency, location, status, assigned_member_id, assigned_at, outcome, rating, rated_at, created_at, updated_at)
               values ($1, 'service', $2, (select id from categories where slug = 'painter'), 'today', st_setsrid(st_makepoint(80.15, 13.11), 4326)::geography,
                       'assigned', $3, $4, 'completed', $5, $4, $4, $4)`, [`r_p${i}_${k}`, past, p.id, clock.now(), i === 0 ? 5 : 2 + (i % 2)]);
    }
  }
  await sendMonthlyReports(month);
  const best = bodyText(await lastOut(painters[0].phone));
  assert.match(best, /Top 20% of Painter in Ambattur/);
  assert.match(best, /Your rating 5\.0 ★/);
  const worst = bodyText(await lastOut(painters[4].phone));
  assert.doesNotMatch(worst, /Top \d+%/);
  // Ravi is the only plumber with activity: a group of 1-2 never shows "top".
  assert.ok(!(await outs(ravi.phone)).some((m) => /Top \d+%/.test(bodyText(m))));
});

test('shop and broker reports use their own words', async () => {
  const month = monthOf(clock.now());
  const shop = await member('shop', 'Lakshmi', 'hardware', { business: 'Sri Balaji Hardware' });
  const c = await customer('Shopper');
  await q(`insert into requests (ref, module, seeker_phone, category_id, urgency, location, status, assigned_member_id, assigned_at, created_at, updated_at)
           values ('r_shop1', 'shop', $1, (select id from categories where slug = 'hardware'), 'now', st_setsrid(st_makepoint(80.15, 13.11), 4326)::geography, 'assigned', $2, $3, $3, $3)`,
    [c, shop.id, clock.now()]);
  const broker = await member('broker', 'Senthil', null);
  const lead = (await q<{ id: number }>("insert into leads (ref, seeker_phone, purpose, area, created_at) values ('ld_1', $1, 'rent', 'Ambattur OT', $2) returning id", [c, clock.now()]))[0];
  await q("insert into lead_recipients (lead_id, member_id, delivery) values ($1, $2, 'sent')", [lead.id, broker.id]);
  await sendMonthlyReports(month);
  assert.match(bodyText(await lastOut(shop.phone)), /1 customers were sent to you.*Estimated margin ₹85/);
  assert.match(bodyText(await lastOut(broker.phone)), /You received 1 buyer\/tenant leads.*Estimated value ₹600/);
});

test('MY SCORE: the breakdown for members; a short answer for everyone else', async () => {
  await text(ravi.phone, 'MY SCORE');
  const r = bodyText(await lastOut(ravi.phone));
  assert.match(r, /Your score as Worker/);
  assert.match(r, /Rating .*\/35 · Reliability .*\/30 · Recency .*\/20 · Response .*\/15/);
  assert.match(r, /\(estimated\)/);
  const c = await customer('Just a customer');
  await text(c, 'my score');
  assert.match(bodyText(await lastOut(c)), /MY SCORE is for members/);
});

test('dashboard: per-member counts for a month, report status, demand log', async () => {
  const d = await get(`/admin/api/reports/members?month=${reportMonth}`);
  const row = d.rows.find((x: any) => Number(x.id) === ravi.id);
  assert.equal(row.stats.won, 1);
  assert.equal(row.stats.estimated, 750);
  assert.equal(row.report, 'sent');
  const dem = await get('/admin/api/reports/demand?days=365');
  assert.ok(Array.isArray(dem.rows));
  const s = await get('/admin/api/settings');
  assert.equal(s.reports.launchDate, null);
  assert.equal(s.reports.jobValue.plumber, 750);
});
