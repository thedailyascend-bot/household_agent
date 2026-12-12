// Phase 9 tests: the PDF p7 switch-on numbers — four conditions per category, the traffic ladder, the
// counts behind them (simulated traffic shown separately), and that the page never switches anything on.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on', AGENT_WHATSAPP_NUMBER: '',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', LAUNCH_DATE: '', BILLING_ENABLED: '',
});

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { clock } = await import('../src/clock.js');
const { cancelJobs } = await import('../src/jobs/queue.js');
const { evaluate, rungOf, CRITERIA } = await import('../src/billing/switchon.js');
const { CONSENT_VERSION } = await import('../src/privacy/policy.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  for (const k of ['privacy.retention', 'reports.monthly', 'billing.daily']) await cancelJobs(k);
});
after(async () => { await app.stop(); });
const get = async (p: string) => (await fetch(base + p)).json() as Promise<any>;
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;

test('the traffic ladder: under 800 not yet, 800-1,999 prepare, 2,000+ switch on (PDF p7)', () => {
  assert.equal(rungOf(0), 'not_yet');
  assert.equal(rungOf(799), 'not_yet');
  assert.equal(rungOf(800), 'prepare');
  assert.equal(rungOf(1999), 'prepare');
  assert.equal(rungOf(2000), 'switch_on');
});

test('a category is ready only when all four conditions are met (exact PDF p7 numbers)', () => {
  assert.deepEqual([CRITERIA.worker.volume, CRITERIA.worker.members, CRITERIA.worker.perMember, CRITERIA.worker.fee], [400, 150, 4, 149]);
  assert.deepEqual([CRITERIA.broker.volume, CRITERIA.broker.members, CRITERIA.broker.perMember, CRITERIA.broker.fee], [1200, 120, 20, 199]);
  assert.deepEqual([CRITERIA.shop.volume, CRITERIA.shop.members, CRITERIA.shop.perMember, CRITERIA.shop.fee], [500, 120, 12, 99]);
  const ok = evaluate('worker', { volume: 600, members: 150, answered: 70, asked: 100, simVolume: 0 });
  assert.equal(ok.ready, true);
  // Each condition alone can hold the category back.
  assert.equal(evaluate('worker', { volume: 399, members: 90, answered: 70, asked: 100, simVolume: 0 }).ready, false);   // volume
  assert.equal(evaluate('worker', { volume: 600, members: 149, answered: 70, asked: 100, simVolume: 0 }).ready, false);  // members
  assert.equal(evaluate('worker', { volume: 600, members: 160, answered: 70, asked: 100, simVolume: 0 }).ready, false);  // 3.75 jobs per worker
  assert.equal(evaluate('worker', { volume: 600, members: 150, answered: 59, asked: 100, simVolume: 0 }).ready, false);  // 59% in 5 minutes
  assert.equal(evaluate('shop', { volume: 1500, members: 120, answered: 0, asked: 0, simVolume: 0 }).ready, false);      // nothing answered yet
});

test('live numbers: jobs, answered within 5 minutes, interactions, simulated traffic counted separately; advisory only', async () => {
  const now = clock.now();
  await q(`insert into contacts (phone, ref, channel, display_name, lang, consent_version, created_at) values ('919990000001', 'c_s1', 'sim', 'Sim', 'en', $1, $2),
           ('919990000002', 'c_s2', 'whatsapp', 'Real', 'en', $1, $2)`, [CONSENT_VERSION, now]);
  await q(`insert into members (ref, phone, role, status, full_name, category_id, created_at, updated_at, verified_at)
           values ('m_s1', '919990000001', 'worker', 'verified', 'W', (select id from categories where slug = 'plumber'), $1, $1, $1)`, [now]);
  const req = (seeker: string, ref: string, status: string, firstMin: number | null, outcome: string | null = null) => q(
    `insert into requests (ref, module, seeker_phone, category_id, urgency, location, status, assigned_member_id, assigned_at, first_response_at, outcome, created_at, updated_at)
     values ($1, 'service', $2, (select id from categories where slug = 'plumber'), 'now', st_setsrid(st_makepoint(80.15, 13.11), 4326)::geography, $3,
             (select id from members where ref = 'm_s1'), $4, $5, $6, $4, $4)`,
    [ref, seeker, status, now, firstMin == null ? null : new Date(now.getTime() + firstMin * 60000), outcome]);
  await req('919990000001', 'r1', 'assigned', 1, 'completed');
  await req('919990000002', 'r2', 'assigned', 4);
  await req('919990000002', 'r3', 'assigned', 2, 'no_show');   // not counted as a job
  await req('919990000002', 'r4', 'unanswered', null);
  await req('919990000002', 'r5', 'assigned', 9);              // answered, but after 5 minutes
  const d = await get('/admin/api/switchon');
  const w = d.categories.find((c: any) => c.role === 'worker');
  assert.equal(w.volume, 3);          // r1, r2, r5 (r3 was a no-show)
  assert.equal(w.confirmed, 1);       // only r1 confirmed by the customer
  assert.equal(w.simVolume, 1);
  assert.equal(w.checks[3].actual, '60% of 5'); // r1, r2, r3 within 5 minutes
  assert.equal(w.ready, false);
  assert.equal(d.traffic.interactions, 3);
  assert.equal(d.traffic.simulated, 1);
  assert.equal(d.traffic.rung, 'not_yet');
  // Advisory: looking at the numbers switches nothing on.
  assert.deepEqual((await q<any>('select distinct status from billing_categories')).map((r) => r.status), ['off']);
});
