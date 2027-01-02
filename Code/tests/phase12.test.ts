// Phase 12: one end-to-end journey, driven ONLY through the simulator and the admin APIs (no SQL inserts;
// SQL is used only to read ids and check results). It runs on an ON-DISK scratch database and restarts the
// server mid-journey with timers pending, like a power cut during the demo.
//   worker registers in chat -> admin approves -> customer agrees to consent v6 -> asks for a plumber
//   -> RESTART -> worker "Available" -> customer picks -> 24 h follow-up -> 5 stars
//   -> second request auto-assigned -> billing announced -> 30 days -> charging started, worker under 10x pays nothing
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';

const DATA = mkdtempSync(path.join(os.tmpdir(), 'hh-journey-'));
Object.assign(process.env, {
  DATA_DIR: DATA, DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on', AGENT_WHATSAPP_NUMBER: '',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', LAUNCH_DATE: '', BILLING_ENABLED: 'true', PUBLIC_SITE_URL: '',
});

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { cancelJobs } = await import('../src/jobs/queue.js');
const authHelper = await import('./auth-helper.js');
const { signInForTests } = authHelper;

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
async function boot() {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await signInForTests(base);
}
before(async () => {
  assert.notEqual(path.resolve(DATA), path.resolve('data'), 'never the real database');
  await boot();
  for (const k of ['privacy.retention', 'reports.monthly', 'billing.daily']) await cancelJobs(k);
});
after(async () => { await app.stop(); rmSync(DATA, { recursive: true, force: true }); });

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const get = async (p: string) => { const r = await fetch(base + p); assert.equal(r.status, 200, p); return r.json() as Promise<any>; };
const say = (phone: string, body: unknown) => post(`/sim/api/phones/${phone}/inbound`, body);
const text = (phone: string, t: string) => say(phone, { kind: 'text', text: t });
const tap = (phone: string, id: string) => say(phone, { kind: 'choice', id, title: id });
const skip = (minutes: number) => post('/admin/api/clock/skip', { minutes });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const outs = async (phone: string) => ((await get(`/sim/api/phones/${phone}/messages`)) as any[]).filter((m) => m.direction === 'out');
const lastText = async (phone: string) => JSON.stringify((await outs(phone)).at(-1)?.body ?? {});
const newPhone = async (name: string) => (await (await post('/sim/api/phones', { name })).json()).phone as string;
const pending = async () => (await q<any>("select type, run_at from jobs where status = 'pending' order by id")).map((j) => `${j.type}@${new Date(j.run_at).toISOString()}`);

let worker = '', workerId = 0, anitha = '', requestId = 0;

test('1. a worker registers in the chat and an admin approves them on the dashboard', async () => {
  worker = await newPhone('Ravi');
  await text(worker, 'hi');
  await tap(worker, 'consent:yes:en');
  await tap(worker, 'menu:register');
  await tap(worker, 'reg:role:worker');
  await text(worker, 'Ravi Kumar');
  await text(worker, '1990');
  const plumber = (await q<any>("select id from categories where slug = 'plumber'"))[0].id;
  await tap(worker, `reg:cat:${plumber}`);
  await say(worker, { kind: 'location', lat: 13.1143, lng: 80.1548, name: 'Ambattur OT' });
  await text(worker, '6'); await text(worker, 'pipe leaks');
  await text(worker, 'Suresh 98765 43210');
  await tap(worker, 'reg:id:photo');
  await tap(worker, 'reg:idt:aadhaar_masked');
  await say(worker, { kind: 'image', dataUrl: PNG });
  await say(worker, { kind: 'image', dataUrl: PNG });
  await say(worker, { kind: 'image', dataUrl: PNG }); // photo for customers
  await tap(worker, 'reg:submit');
  const queue = await get('/admin/api/members?status=pending_review');
  workerId = queue.find((m: any) => m.phone === worker || m.name === 'Ravi Kumar' || m.full_name === 'Ravi Kumar')?.id;
  assert.ok(workerId, 'worker is in the verification queue');
  const d = await (await post(`/admin/api/members/${workerId}/decision`, { decision: 'approve', ageConfirmed: true, idName: 'RAVI KUMAR' })).json();
  assert.equal(d.status, 'verified');
  assert.match(await lastText(worker), /ID Verified/);
});

test('2. a customer picks English, gets the short v6 notice with its buttons, agrees, and asks for a plumber', async () => {
  anitha = await newPhone('Anitha');
  await text(anitha, 'hi');
  await tap(anitha, 'consent:lang:en');
  assert.match((await outs(anitha))[1].body.text, /what do you need today\?/); // the need first
  await text(anitha, 'pipe leak now in Ambattur OT');
  const first = (await outs(anitha)).filter((m: any) => m.body.buttons?.some((b: any) => b.id.startsWith('consent:')));
  assert.equal(first.length, 2);
  assert.deepEqual(first[0].body.buttons.map((b: any) => b.id), ['consent:lang:en', 'consent:lang:ta']);
  assert.match(first[1].body.text, /^Before we start/);
  await tap(anitha, 'consent:more:en');
  assert.match((await outs(anitha)).at(-1).body.text, /before we start[\s\S]*Privacy policy and terms: http:\/\/localhost:\d+\/privacy\n[\s\S]*18 or older and accept them, tap I agree\./); // no website address set: the simulator links to this computer's page
  assert.deepEqual(first[1].body.buttons.map((b: any) => b.id), ['consent:yes:en', 'consent:no:en', 'consent:more:en']);
  await tap(anitha, 'consent:yes:en');
  assert.equal((await q<any>('select consent_version from contacts where phone = $1', [anitha]))[0].consent_version, '2027-01-v6');
  const r = (await q<any>('select id, status from requests where seeker_phone = $1', [anitha]))[0];
  requestId = Number(r.id);
  assert.equal(r.status, 'searching');
  assert.equal((await q('select 1 from alerts where request_id = $1 and member_id = $2', [requestId, workerId])).length, 1);
});

test('3. the server restarts with timers pending; nothing is lost and the journey carries on', async () => {
  const beforeJobs = await pending();
  assert.ok(beforeJobs.some((j) => j.startsWith('request.')), `a request timer is pending: ${beforeJobs.join(', ')}`);
  const clockBefore = (await get('/admin/api/settings')).clock.offsetMs;
  await app.stop();
  await boot();
  // Start-up re-schedules the three daily/monthly jobs exactly once each; the request timer survives as it was.
  const afterJobs = await pending();
  assert.deepEqual(afterJobs.filter((j) => !/^(privacy\.retention|reports\.monthly|billing\.daily)@/.test(j)), beforeJobs);
  for (const k of ['privacy.retention', 'reports.monthly', 'billing.daily']) assert.equal(afterJobs.filter((j) => j.startsWith(`${k}@`)).length, 1, k);
  for (const k of ['privacy.retention', 'reports.monthly', 'billing.daily']) await cancelJobs(k);
  assert.equal((await get('/admin/api/settings')).clock.offsetMs, clockBefore);
  const [a] = await q<any>('select id from alerts where request_id = $1 and member_id = $2', [requestId, workerId]);
  await tap(worker, `job:avail:${a.id}`);
  await tap(anitha, `job:pick:${a.id}`);
  const r = (await q<any>('select status, assigned_member_id from requests where id = $1', [requestId]))[0];
  assert.deepEqual([r.status, Number(r.assigned_member_id)], ['assigned', workerId]);
  assert.match(await lastText(worker), /Anitha/); // the worker now has the customer's details
});

test('4. time-skip 24 h: follow-up, "Went well", 5 stars', async () => {
  await skip(24 * 60 + 1);
  assert.match(await lastText(anitha), /How did it go with Ravi Kumar/);
  await tap(anitha, `fu:ok:${requestId}`);
  await tap(anitha, `fu:rate:${requestId}:5`);
  const r = (await q<any>('select outcome, rating from requests where id = $1', [requestId]))[0];
  assert.deepEqual([r.outcome, r.rating], ['completed', 5]);
});

test('5. a second customer does not choose: auto-assigned after 3 minutes', async () => {
  const kala = await newPhone('Kala');
  await text(kala, 'hi');
  await tap(kala, 'consent:yes:en');
  await text(kala, 'tap leaking urgently in Ambattur OT');
  const r = (await q<any>('select id from requests where seeker_phone = $1', [kala]))[0];
  const [a] = await q<any>('select id from alerts where request_id = $1 and member_id = $2', [r.id, workerId]);
  await tap(worker, `job:avail:${a.id}`);
  await skip(4);
  const done = (await q<any>('select status, auto_assigned from requests where id = $1', [r.id]))[0];
  assert.deepEqual([done.status, done.auto_assigned], ['assigned', true]);
});

test('6. billing: announce with 30 days notice; after 30 days a person starts it and an under-10x worker pays nothing', async () => {
  const res = await (await post('/admin/api/billing/worker/announce', { confirm: 'ANNOUNCE WORKER', password: authHelper.testPassword })).json();
  assert.equal(res.delivered, 1);
  assert.match(await lastText(worker), /Notice: from/);
  await skip(30 * 24 * 60 + 10);
  assert.equal((await post('/admin/api/billing/worker/start', { confirm: 'START WORKER', password: authHelper.testPassword })).status, 200);
  const b = await get('/admin/api/billing');
  assert.equal(b.categories.find((c: any) => c.role === 'worker').status, 'on');
  const me = b.members.find((m: any) => m.name === 'Ravi Kumar');
  assert.ok(['grace', 'free_tier'].includes(me.mode), `worker mode ${me.mode}`);
  assert.equal(b.money.paid_in, 0);
});

test('7. every dashboard page answers, and the legal log names a real admin for every admin action', async () => {
  for (const p of ['overview', 'contacts', 'members', 'requests', 'billing', 'switchon', 'demand', 'audit', 'settings', 'jobs', 'safety', 'listings', 'leads']) await get(`/admin/api/${p}`);
  const acts = await q<any>("select actor from audit_log where actor like 'admin:%'");
  assert.ok(acts.length > 0);
  assert.ok(acts.every((a) => /^admin:tester[0-9a-f]{6}$/.test(a.actor)), 'no unnamed admin');
});
