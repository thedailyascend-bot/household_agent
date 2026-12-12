// The 16 additions: notify me, book again, a set time, PIN codes / landmarks / misspellings, voice notes and
// problem photos, on / off duty, weekly summary, property alerts, changes to a request, questions to shops,
// close / renew in words, backups, flood limits, team alerts, the live US$ rate. No real AI calls.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', AGENT_WHATSAPP_NUMBER: '', PUBLIC_SITE_URL: '',
});

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const { startServer } = await import('../src/server.js');
const { getDb, restorePglite } = await import('../src/db/index.js');
const { cancelJobs } = await import('../src/jobs/queue.js');
const { findPlace } = await import('../src/services/places.js');
const { specificWhen } = await import('../src/services/when.js');
const { waitlistFor } = await import('../src/services/waitlist.js');
const { cancelOpen } = await import('../src/services/engine.js');
const { floodCheck, resetFlood, PER_MINUTE } = await import('../src/ops/flood.js');
const { refreshRate, getRate } = await import('../src/ops/rate.js');
const { usageReport } = await import('../src/services/aiUsage.js');
const { weekStats, sendWeekly, tipOf } = await import('../src/members/weekly.js');
const { publish } = await import('../src/property/listings.js');
const { offUntil } = await import('../src/members/duty.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const text = (phone: string, t: string) => post(`/sim/api/phones/${phone}/inbound`, { kind: 'text', text: t });
const tap = (phone: string, id: string) => post(`/sim/api/phones/${phone}/inbound`, { kind: 'choice', id, title: id });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const outs = (phone: string) => q<any>("select kind, body from messages where phone = $1 and direction = 'out' order by id", [phone]);
const lastOut = async (phone: string) => (await outs(phone)).at(-1)!.body;
const reqs = (phone: string) => q<any>('select * from requests where seeker_phone = $1 order by id', [phone]);
const ids = (b: any) => (b.buttons ?? []).map((x: any) => x.id) as string[];
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  for (const k of ['privacy.retention', 'reports.monthly', 'billing.daily', 'members.weekly', 'ops.backup', 'ops.rate']) await cancelJobs(k);
});
after(async () => { await app.stop(); });

async function person(name: string) {
  const phone = (await (await post('/sim/api/phones', { name })).json()).phone as string;
  await text(phone, 'hi'); await tap(phone, 'consent:yes:en');
  return phone;
}
let n = 0;
/** A verified member near Korattur (or where given). */
async function member(name: string, slug: string, role = 'worker', at = { lat: 13.1086, lng: 80.184 }, status = 'verified') {
  const phone = await person(name);
  const cat = (await q<{ id: number }>('select id from categories where slug = $1', [slug]))[0]!.id;
  const m = (await q<{ id: number }>(
    `insert into members (ref, phone, role, status, full_name, category_id, location, created_at, updated_at, verified_at)
     values ($1, $2, $3, $4, $5, $6, st_setsrid(st_makepoint($7, $8), 4326)::geography, now(), now(), now()) returning id`,
    [`m_t${++n}`, phone, role, status, name, cat, at.lng, at.lat]))[0]!;
  return { phone, id: Number(m.id) };
}
const alertsOf = (requestId: number) => q<any>('select a.*, m.phone from alerts a join members m on m.id = a.member_id where request_id = $1 order by a.id', [requestId]);

// ---------------------------------------------------------------- places and times (no AI)
test('areas: PIN codes, landmarks and misspellings find the area', () => {
  assert.equal(findPlace('my pincode is 600050')?.name, 'Padi');
  assert.equal(findPlace('near dunlop')?.name, 'Ambattur Estate');
  assert.equal(findPlace('mogapair west')?.name, 'Mogappair');
  assert.equal(findPlace('korathur')?.name, 'Korattur');
  assert.equal(findPlace('somewhere far away'), undefined);
});

test('a set time: "tomorrow 10am" is a time; a bare "today" is not', () => {
  const now = new Date('2026-12-15T04:30:00Z'); // Tue 10:00 am IST
  assert.equal(specificWhen('need plumber today', now), undefined);
  assert.match(specificWhen('come tomorrow 10am', now)!.label, /^Wed 16 Dec, 10:00 am$/);
  assert.match(specificWhen('today 5 pm', now)!.label, /^Tue 15 Dec, 5:00 pm$/);
  assert.equal(offUntil('off today', now).label, 'tomorrow 6 am');
  assert.equal(offUntil('off', now).label, null);
});

// ---------------------------------------------------------------- notify me (waitlist)
test('nobody free -> Notify me -> a carpenter is approved nearby -> asked again by itself', async () => {
  const c = await person('Wait Customer');
  await text(c, 'door hinge broken, need carpenter'); await text(c, 'Korattur');
  const [r] = await reqs(c);
  assert.equal(r.status, 'unanswered');
  assert.ok(ids(await lastOut(c)).includes(`act:yes:notify_me:${r.id}`));
  await tap(c, `act:yes:notify_me:${r.id}`);
  assert.match((await lastOut(c)).text, /as soon as a Carpenter is free/);
  assert.equal((await q('select * from waitlist where seeker_phone = $1 and done_at is null', [c])).length, 1);

  const w = await member('Kumar Carpenter', 'carpenter');
  assert.equal(await waitlistFor(w.id), 1);
  const all = await reqs(c);
  assert.equal(all.length, 2);
  assert.equal((await alertsOf(all[1].id)).length, 1, 'the new carpenter is alerted');
  assert.ok((await outs(c)).some((m) => /now free near Korattur/.test(m.body.text ?? '')));
  assert.equal(await waitlistFor(w.id), 0, 'only once');
  await cancelOpen(c);
});

// ---------------------------------------------------------------- off / on duty
test('OFF: no alerts until ON; ON comes back', async () => {
  const w = (await q<any>("select m.id, m.phone from members m where full_name = 'Kumar Carpenter'"))[0];
  await text(w.phone, 'off');
  assert.match((await lastOut(w.phone)).text, /off duty: no job alerts until you send ON/);
  const c = await person('Off Customer');
  await text(c, 'cupboard door broken, need carpenter'); await text(c, 'Korattur');
  assert.equal((await reqs(c))[0].status, 'unanswered', 'the only carpenter is off');
  await text(w.phone, 'on');
  assert.match((await lastOut(w.phone)).text, /on duty/);
  assert.equal((await q('select off_until from members where id = $1', [w.id]))[0].off_until, null);
});

// ---------------------------------------------------------------- book again
test('book the same carpenter again: they alone are asked first', async () => {
  const kumar = (await q<any>("select id, phone from members where full_name = 'Kumar Carpenter'"))[0];
  await member('Second Carpenter', 'carpenter');
  const c = await person('Again Customer');
  // a past job with Kumar
  await q(`insert into requests (ref, module, seeker_phone, category_id, description, urgency, location, location_name, status, assigned_member_id, assigned_at, created_at, updated_at)
           values ('r_past', 'service', $1, (select id from categories where slug = 'carpenter'), 'window fix', 'today', st_setsrid(st_makepoint(80.184, 13.1086), 4326)::geography, 'Korattur', 'assigned', $2, now(), now(), now())`, [c, kumar.id]);
  await text(c, 'book kumar again please');
  const ask = await lastOut(c);
  assert.match(ask.text, /Kumar Carpenter \(Carpenter\) again first/);
  await tap(c, ids(ask)[0]!);
  const r = (await reqs(c)).at(-1);
  assert.equal(Number(r.preferred_member_id), Number(kumar.id));
  const a = await alertsOf(r.id);
  assert.deepEqual(a.map((x) => Number(x.member_id)), [Number(kumar.id)], 'only Kumar in the first round');
  await cancelOpen(c);
});

// ---------------------------------------------------------------- changes to an open request, photos, voice
test('open request: urgent, more details, a photo, then another area (each after a Yes)', async () => {
  const c = await person('Change Customer');
  await text(c, 'wardrobe hinge loose, need carpenter'); await text(c, 'Korattur');
  const r = (await reqs(c)).at(-1);
  assert.equal(r.status, 'searching');
  const workers = (await alertsOf(r.id)).map((a) => a.phone);
  assert.ok(workers.length >= 1);

  await text(c, 'please make it urgent');
  await tap(c, ids(await lastOut(c))[0]!);
  assert.equal((await reqs(c)).at(-1).urgency, 'now');
  assert.ok((await outs(workers[0])).some((m) => /Update on the Carpenter request near Korattur: .*now URGENT/.test(JSON.stringify(m.body))));

  await text(c, 'add: the wardrobe is in the bedroom');
  const ask = await lastOut(c);
  assert.match(ask.text, /the wardrobe is in the bedroom/);
  await tap(c, ids(ask)[0]!);
  assert.match((await reqs(c)).at(-1).description, /bedroom/);
  assert.ok((await outs(workers[0])).some((m) => /More details from the customer: the wardrobe is in the bedroom/.test(JSON.stringify(m.body))));

  await post(`/sim/api/phones/${c}/inbound`, { kind: 'image', dataUrl: PNG });
  assert.match((await lastOut(c)).text, /Photo added/);
  assert.ok((await reqs(c)).at(-1).photo);
  assert.match(JSON.stringify(await lastOut(workers[0])), /added a photo of the problem\. Tap Available/);
  const first = (await alertsOf(r.id))[0];
  await tap(first.phone, `job:avail:${first.id}`);
  assert.equal((await lastOut(first.phone)).kind, 'image', 'the photo comes with Available');

  await post(`/sim/api/phones/${c}/inbound`, { kind: 'voice' });
  assert.match((await lastOut(c)).text, /cannot listen to voice messages/);

  await text(c, 'change the area to padi');
  const ca = await lastOut(c);
  assert.match(ca.text, /near Padi instead of Korattur/);
  await tap(c, ids(ca)[0]!);
  const all = await reqs(c);
  assert.equal(all.at(-2).status, 'cancelled');
  assert.equal(all.at(-1).location_name, 'Padi');
  await cancelOpen(c);
});

test('a typed time is kept and shown to the people asked', async () => {
  const c = await person('Time Customer');
  await text(c, 'door lock broken, need carpenter tomorrow 10am'); await text(c, 'Korattur');
  const r = (await reqs(c)).at(-1);
  assert.match(r.preferred_label, /10:00 am/);
  const [a] = await alertsOf(r.id);
  assert.match(JSON.stringify((await outs(a.phone)).at(-1).body), /10:00 am/);
  await cancelOpen(c);
});

// ---------------------------------------------------------------- questions to the shops
test('a question to the shops that have the item; their Yes reaches the customer', async () => {
  const shop = await member('Sri Hardware', 'hardware', 'shop');
  const c = await person('Shop Customer');
  await text(c, '2 metre pvc pipe venum'); await text(c, 'Korattur');
  const r = (await reqs(c)).at(-1);
  const [a] = await alertsOf(r.id);
  await tap(shop.phone, `job:avail:${a.id}`);
  await text(c, 'do they have it in 1 inch?');
  const ask = await lastOut(c);
  assert.match(ask.text, /Shall I ask the 1 shops that have it/);
  await tap(c, ids(ask)[0]!);
  const toShop = await lastOut(shop.phone);
  assert.match(toShop.text, /do they have it in 1 inch\?/);
  await tap(shop.phone, ids(toShop)[0]!);
  assert.match((await lastOut(c)).text, /Sri Hardware says YES to: do they have it in 1 inch\?/);
  await tap(shop.phone, ids(toShop)[0]!);
  assert.match((await lastOut(shop.phone)).text, /already answered/);
});

// ---------------------------------------------------------------- property alerts, close in words
test('no house yet -> Notify me -> a matching listing goes live -> they get its link; close it in words', async () => {
  const c = await person('House Seeker');
  await text(c, '2bhk flat for rent in Padi');
  await text(c, '-'); // any budget
  const none = await lastOut(c);
  assert.ok(ids(none).includes('act:yes:property_alert:'), JSON.stringify(none));
  await tap(c, 'act:yes:property_alert:');
  assert.match((await lastOut(c)).text, /When a matching place is listed near Padi/);

  const broker = await member('Ravi Broker', 'plumber', 'broker', { lat: 13.097, lng: 80.187 });
  const l = await publish({ memberId: broker.id, purpose: 'rent', ptype: 'flat', bhk: 2, price: 15000, lat: 13.097, lng: 80.187, area: 'Padi', photos: [], listerPhone: broker.phone });
  assert.match((await lastOut(c)).text, /New listing that matches your search: .*\n.*\/h\//);

  await text(broker.phone, `close my listing ${l.property_id}`);
  const ask = await lastOut(broker.phone);
  assert.ok(ids(ask)[0]!.startsWith('act:yes:close_listing:'), JSON.stringify(ask));
  await tap(broker.phone, ids(ask)[0]!);
  assert.equal((await q('select status from listings where id = $1', [l.id]))[0].status, 'closed');
});

// ---------------------------------------------------------------- running it
test('flood limit: over 15 messages a minute is told once, then ignored', () => {
  resetFlood();
  const got = Array.from({ length: PER_MINUTE + 3 }, () => floodCheck('919999999999'));
  assert.equal(got.filter((x) => x === 'ok').length, PER_MINUTE);
  assert.deepEqual(got.slice(PER_MINUTE), ['warn', 'drop', 'drop']);
});

test('team alert: 3 requests nobody answered for one job type in one area', async () => {
  for (const name of ['P1', 'P2', 'P3']) {
    const c = await person(`Paint ${name}`);
    await text(c, 'wall painting needed, need painter'); await text(c, 'Mogappair');
  }
  const rows = await q<any>("select * from team_alerts where kind = 'no_supply'");
  assert.equal(rows.length, 1);
  assert.match(rows[0].title, /Nobody free for Painter near Mogappair/);
  const ops = await (await fetch(`${base}/admin/api/ops`)).json();
  assert.ok(ops.alerts.some((a: any) => a.kind === 'no_supply'));
  assert.equal((await (await post('/admin/api/ops/alerts/seen', { id: 'all' })).json()).ok, true);
  assert.equal((await (await fetch(`${base}/admin/api/ops`)).json()).alerts.length, 0);
});

test('backup: the database dumps to one file and loads back', async () => {
  const db = await getDb();
  const blob = await db.dump!();
  assert.ok(blob.size > 100_000);
  await restorePglite(blob, 'memory');
});

test('live rate: saved from the rate service and used for rupees', async () => {
  const fake = (async () => new Response(JSON.stringify({ date: '2026-12-11', rates: { INR: 86.42 } }), { status: 200 })) as unknown as typeof fetch;
  await refreshRate('test', fake);
  assert.deepEqual(await getRate(), { rate: 86.42, date: '2026-12-11', source: 'ecb' });
  assert.equal((await usageReport()).usdToInr, 86.42);
  const bad = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(refreshRate('test', bad));
  assert.equal((await getRate()).rate, 86.42, 'kept');
});

test('weekly summary: counts and one tip, once a week; MY WEEK any time', async () => {
  const kumar = (await q<any>("select id, phone from members where full_name = 'Kumar Carpenter'"))[0];
  const next = new Date(Date.now() + 7 * 86400_000);
  const [w] = await weekStats([Number(kumar.id)], next);
  assert.ok(w!.alerts >= 1);
  assert.equal(tipOf(w!), 'wk_tip_photo');
  assert.ok((await sendWeekly(next)) >= 1);
  assert.match(JSON.stringify((await lastOut(kumar.phone))), /Your week, Kumar/);
  assert.equal(await sendWeekly(next), 0, 'not twice');
  await text(kumar.phone, 'my week');
  assert.match((await lastOut(kumar.phone)).text, /Your week, Kumar:\nJob alerts:/);
});
