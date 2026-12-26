// Dashboard API tests. In-memory database; never touches .env keys or data/.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on', AGENT_WHATSAPP_NUMBER: '', RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '',
});

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const { startServer } = await import('../src/server.js');
const { enqueue, registerJobHandler } = await import('../src/jobs/queue.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
const get = async (p: string) => (await fetch(base + p)).json() as Promise<any>;
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  await (await import('../src/jobs/queue.js')).cancelJobs('privacy.retention'); await (await import('../src/jobs/queue.js')).cancelJobs('reports.monthly'); await (await import('../src/jobs/queue.js')).cancelJobs('billing.daily'); // tested in phase2.test.ts
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
});
after(async () => { await app.stop(); });

let phone = '';

test('overview counts people and today\'s messages', async () => {
  phone = (await (await post('/sim/api/phones', { name: 'Kavya' })).json()).phone;
  await post(`/sim/api/phones/${phone}/inbound`, { kind: 'text', text: 'hi' });
  const o = await get('/admin/api/overview');
  assert.equal(o.contacts.total, 1);
  assert.equal(o.contacts.sim, 1);
  assert.equal(o.messagesToday.inbound, 1);
  assert.equal(o.messagesToday.outbound, 1); // the English / Tamil language buttons
  assert.equal(o.activeChats24h, 1);
  assert.equal(o.days.length, 14);
  assert.equal(o.days.at(-1).inbound, 1);
});

test('contacts list, search, and opening a person is written to the legal log', async () => {
  assert.equal((await get('/admin/api/contacts')).length, 1);
  assert.equal((await get('/admin/api/contacts?q=kav')).length, 1);
  assert.equal((await get('/admin/api/contacts?q=nobody')).length, 0);
  assert.equal((await get(`/admin/api/contacts?q=${encodeURIComponent('+91 90000')}`)).length, 1); // typed with + and spaces
  assert.equal((await get('/admin/api/contacts?q=%25')).length, 0); // '%' is literal, not a wildcard
  const d = await get(`/admin/api/contacts/${phone}`);
  assert.equal(d.messages.length, 2);
  const log = await get(`/admin/api/audit?subject=${d.contact.ref}`);
  assert.equal(log[0].action, 'admin.viewed_contact');
  assert.match(log[0].actor, /^admin:tester[0-9a-f]{6}$/); // the legal log names the signed-in admin (Phase 10)
  assert.ok(!JSON.stringify(log).includes(phone), 'legal log must not contain the phone number');
});

test('timers: list, cancel pending, retry failed', async () => {
  registerJobHandler('test.fail', async () => { throw new Error('boom'); });
  const pending = await enqueue({ type: 'test.later', delayMs: 3600_000 });
  assert.equal((await get('/admin/api/jobs?status=pending'))[0].id, pending);
  assert.equal((await post(`/admin/api/jobs/${pending}/cancel`)).status, 200);
  assert.equal((await post(`/admin/api/jobs/${pending}/cancel`)).status, 409);

  const failing = await enqueue({ type: 'test.fail' });
  for (let i = 0; i < 3; i++) await post('/admin/api/clock/skip', { minutes: 5 });
  assert.equal((await get('/admin/api/jobs?status=failed'))[0].id, failing);
  assert.equal((await post(`/admin/api/jobs/${failing}/retry`)).status, 200);
  assert.equal((await get('/admin/api/jobs?status=pending'))[0].id, failing);
});

test('clock skip from the dashboard is logged; settings show integration status without secrets', async () => {
  const log = await get('/admin/api/audit?action=clock_skipped');
  assert.ok(log.length >= 3);
  const s = await get('/admin/api/settings');
  assert.equal(s.integrations.whatsapp, 'not set yet');
  assert.ok(s.clock.offsetMs > 14.9 * 60_000); // 3 x 5 min (minus the real milliseconds the skips took)
  assert.ok(!JSON.stringify(s).includes('test-app-secret'));
});

test('dashboard pages are served; tunnelled requests are refused', async () => {
  assert.match(await (await fetch(`${base}/admin`)).text(), /Household Agent · Dashboard/);
  assert.equal((await fetch(`${base}/admin/pages/overview.js`)).status, 200);
  assert.equal((await fetch(`${base}/admin/api/overview`, { headers: { 'cf-connecting-ip': '1.2.3.4' } })).status, 403);
  assert.equal((await fetch(`${base}/admin`, { headers: { 'cf-connecting-ip': '1.2.3.4' } })).status, 403);
});

test('the bell: who is waiting for approval, and reports that need a person or are from this week', async () => {
  const { getDb } = await import('../src/db/index.js');
  const { clock } = await import('../src/clock.js');
  const db = await getDb();
  const ago = (days: number) => new Date(clock.now().getTime() - days * 86400_000);
  const none = await get('/admin/api/notifications');
  assert.deepEqual([none.approvals, none.reports, none.waiting], [[], [], { approvals: 0, reports: 0, support: 0, customers: 0 }]);
  const member = async (n: number, role: string, status: string, name: string, business: string | null) => {
    await db.query("insert into contacts (phone, ref, channel, display_name, created_at) values ($1, $2, 'sim', $3, $4)", [`9140000000${n}`, `c_n${n}`, name, ago(1)]);
    return Number((await db.query<{ id: number }>(
      `insert into members (ref, phone, role, status, full_name, business_name, category_id, submitted_at, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, (select id from categories where slug = 'hardware'), $7, $7, $7) returning id`,
      [`m_n${n}`, `9140000000${n}`, role, status, name, business, ago(n / 10)])).rows[0].id);
  };
  const shop = await member(1, 'shop', 'pending_review', 'Devi', 'Devi Hardware');
  await member(2, 'worker', 'draft', 'Half Done', null);
  const ravi = await member(3, 'worker', 'verified', 'Ravi', null);
  const report = async (ref: string, level: string, reason: string, status: string, at: Date) => db.query(
    `insert into reports (ref, member_id, source, level, reason, status, created_at) values ($1, $2, 'report_button', $3, $4, $5, $6)`, [ref, ravi, level, reason, status, at]);
  await report('rp_a', 'critical', 'theft', 'open', ago(20)); // old, but still waiting for a person
  await report('rp_b', 'minor', 'late', 'confirmed', ago(2));
  await report('rp_c', 'minor', 'rude', 'confirmed', ago(9)); // counted, more than a week ago
  await report('rp_d', 'major', 'other', 'dismissed', ago(1));
  const n = await get('/admin/api/notifications');
  assert.deepEqual(n.approvals.map((a: any) => [Number(a.id), a.role, a.name]), [[shop, 'shop', 'Devi Hardware']]);
  assert.deepEqual(n.reports.map((r: any) => [r.reason, r.status, r.name]), [['theft', 'open', 'Ravi'], ['late', 'confirmed', 'Ravi']]);
  assert.deepEqual(n.waiting, { approvals: 1, reports: 1, support: 0, customers: 0 });
  assert.ok(!JSON.stringify(n).includes('9140000000'), 'no phone numbers in the list');
  assert.equal((await fetch(`${base}/admin/api/notifications`, { headers: { cookie: 'hh_session=nope' } })).status, 401);
});
