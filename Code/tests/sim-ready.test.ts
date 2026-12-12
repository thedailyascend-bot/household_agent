// Simulator: ready-made people. A test phone can be a worker, shop, broker or house owner who is
// already verified in a chosen area, and gets real alerts at once.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on', RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', AGENT_WHATSAPP_NUMBER: '',
});

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { cancelJobs } = await import('../src/jobs/queue.js');
const { CONSENT_VERSION } = await import('../src/privacy/policy.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  await cancelJobs('privacy.retention'); await cancelJobs('reports.monthly'); await cancelJobs('billing.daily');
});
after(async () => { await app.stop(); });

const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const get = async (p: string) => (await fetch(base + p)).json() as Promise<any>;
const say = (phone: string, body: unknown) => post(`/sim/api/phones/${phone}/inbound`, body);
const text = (phone: string, t: string) => say(phone, { kind: 'text', text: t });
const tap = (phone: string, id: string) => say(phone, { kind: 'choice', id, title: id });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const lastOut = async (phone: string) => (await q<any>("select kind, body from messages where phone = $1 and direction = 'out' order by id desc limit 1", [phone]))[0];
const add = async (body: unknown) => { const r = await post('/sim/api/phones', body); return { status: r.status, j: await r.json() }; };

test('the form options: kinds of work, shop types and areas', async () => {
  const o = await get('/sim/api/ready-options');
  assert.ok(o.service.some((c: any) => c.slug === 'plumber'));
  assert.ok(o.shop.some((c: any) => c.slug === 'hardware'));
  assert.ok(o.places.includes('Korattur'));
});

test('a ready-made worker is verified at once, in the chosen area, and logged as made in the simulator', async () => {
  const { status, j } = await add({ name: 'Ravi', as: 'worker', category: 'carpenter', place: 'Korattur' });
  assert.equal(status, 200);
  const c = (await q<any>('select consent_version, ref from contacts where phone = $1', [j.phone]))[0];
  assert.equal(c.consent_version, CONSENT_VERSION);
  const m = (await q<any>(`select m.*, cat.slug from members m join categories cat on cat.id = m.category_id where m.phone = $1`, [j.phone]))[0];
  assert.equal(m.status, 'verified'); assert.equal(m.role, 'worker'); assert.equal(m.slug, 'carpenter');
  assert.equal(m.location_name, 'Korattur'); assert.equal(m.age_confirmed, true); assert.equal(m.reviewed_by, 'simulator');
  const logs = await q<any>("select action, reason from audit_log where actor = 'simulator' and subject_ref in ($1, $2) order by id", [m.ref, c.ref]);
  assert.deepEqual(logs.map((l) => l.action), ['consent.given', 'member.verified']);
  assert.ok(logs.every((l) => l.reason === 'ready_made_in_simulator'));
  assert.match(JSON.stringify((await lastOut(j.phone)).body), /Ravi/, 'told in the chat that they are verified');
  const row = (await get('/sim/api/phones')).find((p: any) => p.phone === j.phone);
  const name = (await q<any>("select name_en from categories where slug = 'carpenter'"))[0].name_en;
  assert.deepEqual(row.members, [{ role: 'worker', status: 'verified', category: name, area: 'Korattur' }], 'the phone list shows what this phone is');
});

test('a customer request reaches the ready-made worker straight away', async () => {
  const { j: w } = await add({ name: 'Joseph', as: 'worker', category: 'carpenter', place: 'Korattur' });
  const { j: cust } = await add({ name: 'Anitha', as: 'customer' });
  await text(cust.phone, 'hi');
  await tap(cust.phone, 'consent:yes:en');
  await tap(cust.phone, 'menu:service');
  const cat = (await q<any>("select id from categories where slug = 'carpenter'"))[0].id;
  await tap(cust.phone, `svc:cat:${cat}`);
  await text(cust.phone, 'door hinge broken');
  await tap(cust.phone, 'svc:when:flexible');
  await text(cust.phone, 'Korattur');
  const alerted = await q<any>(`select m.phone from alerts a join members m on m.id = a.member_id
    join requests r on r.id = a.request_id where r.seeker_phone = $1`, [cust.phone]);
  assert.ok(alerted.some((a) => a.phone === w.phone), 'the ready-made carpenter got the alert');
  assert.match(JSON.stringify((await lastOut(w.phone)).body), /door hinge broken|carpenter|Carpenter/i);
});

test('shops, brokers and house owners; a customer starts blank', async () => {
  const shop = await add({ name: 'Ganesh', as: 'shop', category: 'hardware', place: 'Padi', business: 'Ganesh Hardware' });
  assert.equal(shop.j.display_name, 'Ganesh Hardware');
  const s = (await q<any>('select business_name, status from members where phone = $1', [shop.j.phone]))[0];
  assert.deepEqual(s, { business_name: 'Ganesh Hardware', status: 'verified' });
  const shop2 = await add({ name: 'Sai', as: 'shop', category: 'medical', place: 'Padi' });
  assert.equal((await q<any>('select business_name from members where phone = $1', [shop2.j.phone]))[0].business_name, 'Sai Store');
  for (const as of ['broker', 'owner']) {
    const r = await add({ name: `Test ${as}`, as, place: 'Mogappair' });
    assert.equal(r.status, 200);
    assert.equal((await q<any>('select role, status from members where phone = $1', [r.j.phone]))[0].status, 'verified');
  }
  const c = await add({ name: 'Plain', as: 'customer' });
  assert.equal(c.j.consent_version ?? null, null);
  assert.equal((await q<any>('select count(*)::int as n from members where phone = $1', [c.j.phone]))[0].n, 0);
});

test('bad choices are refused', async () => {
  assert.equal((await add({ name: 'X', as: 'worker', place: 'Padi' })).status, 400);
  assert.equal((await add({ name: 'X', as: 'worker', category: 'hardware', place: 'Padi' })).status, 400, 'a shop type is not a trade');
  assert.equal((await add({ name: 'X', as: 'broker', place: 'Chennai Central' })).status, 400);
  assert.equal((await add({ name: 'X', as: 'admin' })).status, 400);
});

test('time-skip from the simulator: up-next timers, skip to one, skip by minutes, logged', async () => {
  const c = await get('/sim/api/clock');
  const t = c.upcoming.find((j: any) => j.type === 'request.round_timeout');
  assert.ok(t, 'the open request from the carpenter test has a round timer waiting');
  assert.equal(t.label, 'No reply yet: ask the next 3 people');
  const before = new Date(c.now).getTime();
  const r = await post('/sim/api/clock/skip', { untilJob: t.id });
  assert.equal(r.status, 200);
  const j = await r.json() as any;
  assert.ok(j.jobsRun >= 1);
  assert.ok(new Date(j.now).getTime() >= new Date(t.runAt).getTime(), 'clock moved to the timer');
  assert.ok(new Date(j.now).getTime() > before);
  assert.equal((await q<any>('select status from jobs where id = $1', [t.id]))[0].status, 'done');
  assert.ok(!j.upcoming.some((x: any) => x.id === t.id));
  assert.equal((await post('/sim/api/clock/skip', { untilJob: t.id })).status, 404, 'already ran');

  const m = await (await post('/sim/api/clock/skip', { minutes: 60 })).json() as any;
  assert.ok(new Date(m.now).getTime() - new Date(j.now).getTime() >= 59 * 60_000);
  assert.equal((await post('/sim/api/clock/skip', { minutes: -5 })).status, 400);
  const logs = await q<any>("select reason, data from audit_log where action = 'admin.clock_skipped' order by id");
  assert.equal(logs.length, 2);
  assert.ok(logs.every((l) => l.reason === 'Demo time-skip (simulator)'));
  assert.equal(logs[1].data.minutes, 60);
});
