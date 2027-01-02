// Phase 3 tests: reading requests, 2 ranked + 1 new matching, 3-minute rounds, pick, auto-assign,
// details only after the match, deletion reaching the other side's chat. In-memory DB, no .env keys.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on', AGENT_WHATSAPP_NUMBER: '', RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '',
});

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { clock } = await import('../src/clock.js');
const { cancelJobs } = await import('../src/jobs/queue.js');
const { keywordUnderstander } = await import('../src/services/understand.js');
const { CONSENT_VERSION } = await import('../src/privacy/policy.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  await cancelJobs('privacy.retention'); await cancelJobs('reports.monthly'); await cancelJobs('billing.daily'); // tested in phase7 // retention is tested in phase2
  // Phase 3-5 tests check matching order with a neutral score (the real score is tested in phase6).
  (await import('../src/services/engine.js')).setScoreProvider(async (_tx, ids) => new Map(ids.map((id) => [id, 50])));
});
after(async () => { await app.stop(); });

const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const get = async (p: string) => (await fetch(base + p)).json() as Promise<any>;
const say = (phone: string, body: unknown) => post(`/sim/api/phones/${phone}/inbound`, body);
const text = (phone: string, t: string) => say(phone, { kind: 'text', text: t });
const tap = (phone: string, id: string) => say(phone, { kind: 'choice', id, title: id });
const skip = (minutes: number) => post('/admin/api/clock/skip', { minutes });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const outs = async (phone: string) => (await q<any>("select id, kind, body from messages where phone = $1 and direction = 'out' order by id", [phone]));
const lastOut = async (phone: string) => (await outs(phone)).at(-1);
const bodyText = (m: any) => JSON.stringify(m.body);

let seq = 0;
/** A verified worker created directly (registration is tested in phase2). jobs = past matched jobs. */
async function worker(name: string, slug: string, lat: number, lng: number, opts: { jobs?: number; status?: string } = {}) {
  const phone = `9180000${String(++seq).padStart(5, '0')}`;
  const now = clock.now();
  await q(`insert into contacts (phone, ref, channel, display_name, lang, consent_version, consented_at, last_inbound_app_at, last_inbound_real_at, created_at)
           values ($1, $2, 'sim', $3, 'en', $4, $5, $5, $5, $5)`, [phone, `c_w${seq}`, name, CONSENT_VERSION, now]);
  const m = (await q<{ id: number }>(
    `insert into members (ref, phone, role, status, full_name, birth_year, category_id, location, location_name, created_at, updated_at, verified_at)
     values ($1, $2, 'worker', $3, $4, 1985, (select id from categories where slug = $5), st_setsrid(st_makepoint($6, $7), 4326)::geography, $8, $9, $9, $9) returning id`,
    [`m_w${seq}`, phone, opts.status ?? 'verified', name, slug, lng, lat, name + ' base', now]))[0];
  for (let i = 0; i < (opts.jobs ?? 0); i++) { // past matched jobs make an "established" member
    await q(`insert into requests (ref, module, seeker_phone, category_id, urgency, location, status, assigned_member_id, created_at, updated_at)
             values ($1, 'service', $2, (select id from categories where slug = $3), 'today', st_setsrid(st_makepoint($4, $5), 4326)::geography, 'assigned', $6, $7, $7)`,
      [`r_old${seq}_${i}`, phone, slug, lng, lat, m.id, now]);
  }
  return { phone, id: Number(m.id), name };
}

async function customer(name: string) {
  const phone = (await (await post('/sim/api/phones', { name })).json()).phone;
  await text(phone, 'hi');
  await tap(phone, 'consent:yes:en');
  return phone;
}

const alertsOf = async (requestId: number, round?: number) =>
  q<any>(`select a.*, m.phone, m.full_name from alerts a join members m on m.id = a.member_id where a.request_id = $1 ${round ? 'and a.round = $2' : ''} order by a.id`,
    round ? [requestId, round] : [requestId]);
const openReq = async (phone: string) => (await q<any>('select * from requests where seeker_phone = $1 order by id desc limit 1', [phone]))[0];
const OT = { lat: 13.1143, lng: 80.1548 };

// ---- understanding ----
test('reads English, Tanglish and Tamil requests; unclear text is not guessed', async () => {
  const u = async (s: string): Promise<any> => keywordUnderstander.understand(s);
  const a = await u('Pipe leak in kitchen, need plumber urgently, Ambattur OT');
  assert.equal(a?.categorySlug, 'plumber');
  assert.equal(a?.urgency, 'now');
  assert.equal(a?.place?.name, 'Ambattur OT');
  assert.equal((await u('veetla current illa, fan odala'))?.categorySlug, 'electrician');
  assert.equal((await u('குழாய் கசிவு, உடனே வேண்டும்'))?.categorySlug, 'plumber');
  assert.equal((await u('குழாய் கசிவு, உடனே வேண்டும்'))?.urgency, 'now');
  assert.equal((await u('AC not cooling, today'))?.categorySlug, 'ac');
  assert.equal(await u('my back hurts'), null); // "ac" inside "back" must not count
  assert.equal(await u('asdfgh'), null);
  assert.equal(await u('hello'), null);
  assert.equal((await u('need painter in Ambattur Estate'))?.place?.name, 'Ambattur Estate');
});

// ---- the main flow ----
let est1: any, est2: any, est3: any, newA: any, newB: any;
let anitha = '';

test('setup: verified plumbers near Ambattur OT, plus ones that must never be alerted', async () => {
  est1 = await worker('Ravi Kumar', 'plumber', 13.1150, 80.1555, { jobs: 12 });     // ~100 m, established
  est2 = await worker('Suresh Babu', 'plumber', 13.1200, 80.1600, { jobs: 15 });    // ~800 m, established
  est3 = await worker('Mani Vel', 'plumber', 13.1300, 80.1650, { jobs: 11 });       // ~2 km, established
  newA = await worker('Arun New', 'plumber', 13.1160, 80.1560, { jobs: 0 });        // new
  newB = await worker('Babu New', 'plumber', 13.1250, 80.1620, { jobs: 2 });        // new
  await worker('Far Away', 'plumber', 13.2500, 80.1548, { jobs: 20 });              // ~15 km: outside 5 km
  await worker('Pending Pete', 'plumber', 13.1145, 80.1549, { jobs: 20, status: 'pending_review' }); // not verified
  await worker('Suspended Sam', 'plumber', 13.1146, 80.1550, { jobs: 20, status: 'suspended' });
  await worker('Electric Eli', 'electrician', 13.1144, 80.1549, { jobs: 20 });    // wrong category
});

test('free text -> location -> exactly 2 ranked + 1 new are alerted, with area only', async () => {
  anitha = await customer('Anitha');
  await text(anitha, 'pipe leak, need plumber now');
  assert.equal((await lastOut(anitha)).kind, 'location_request');
  await say(anitha, { kind: 'location', lat: OT.lat, lng: OT.lng, name: 'Ambattur OT' });
  const r = await openReq(anitha);
  assert.equal(r.status, 'searching');
  assert.equal(r.round, 1);
  const a = await alertsOf(r.id, 1);
  assert.deepEqual(a.map((x) => x.full_name).sort(), ['Arun New', 'Ravi Kumar', 'Suresh Babu']); // nearest 2 established + 1 new
  assert.deepEqual(a.map((x) => x.slot).sort(), ['new', 'ranked', 'ranked']);
  assert.match(bodyText(await lastOut(anitha)), /checking with 3 verified people/);
  for (const x of a) {
    const alert = await lastOut(x.phone);
    assert.equal(alert.kind, 'buttons');
    assert.match(bodyText(alert), /Ambattur OT/);
    assert.ok(!bodyText(alert).includes(anitha.slice(2)), 'alert must not contain the customer number');
    assert.ok(!bodyText(alert).includes('Anitha'), 'alert must not contain the customer name');
  }
});

test('"Available" -> customer sees name, badge, distance (no number) -> picks -> both get details', async () => {
  const r = await openReq(anitha);
  const [ravi] = (await alertsOf(r.id, 1)).filter((x) => x.full_name === 'Ravi Kumar');
  const [arun] = (await alertsOf(r.id, 1)).filter((x) => x.full_name === 'Arun New');
  await tap(ravi.phone, `job:avail:${ravi.id}`);
  const thanks = (await outs(ravi.phone)).slice(-2).map(bodyText).join('\n'); // the photo reminder, then "when can you reach?"
  assert.match(thanks, /customer is choosing/); assert.match(thanks, /When can you reach/);
  const offer = await lastOut(anitha);
  assert.match(bodyText(offer), /Ravi Kumar, your [\w ]+, is free/);
  assert.match(bodyText(offer), /ID Verified · 12 jobs/);
  assert.ok(!bodyText(offer).includes(ravi.phone.slice(2)), 'no number before the pick');
  await tap(arun.phone, `job:avail:${arun.id}`);
  assert.match(bodyText(await lastOut(anitha)), /NEW · ID Verified/);
  assert.equal((await openReq(anitha)).status, 'offered');

  await tap(ravi.phone, `job:pick:${ravi.id}`); // a worker cannot pick for the customer
  assert.equal((await openReq(anitha)).status, 'offered');
  await tap(anitha, `job:pick:${arun.id}`);
  const done = await openReq(anitha);
  assert.equal(done.status, 'assigned');
  assert.equal(Number(done.assigned_member_id), newA.id);
  assert.equal(done.auto_assigned, false);

  const toCustomer = (await outs(anitha)).slice(-3, -1); // the last message is the "Report a problem" button (Phase 6)
  assert.match(bodyText((await outs(anitha)).at(-1)), /Report a problem/);
  assert.match(bodyText(toCustomer[0]), /Arun New/);
  assert.match(bodyText(toCustomer[0]), /90000|80000/); // the worker's number, now shared
  assert.equal(toCustomer[1].kind, 'location');
  const toWorker = (await outs(arun.phone)).slice(-2);
  assert.match(bodyText(toWorker[0]), /Anitha/);
  assert.match(bodyText(toWorker[0]), /Request confirmed/);
  assert.equal(toWorker[1].kind, 'location');
  assert.match(bodyText(await lastOut(ravi.phone)), /chose someone else/);

  // Late taps change nothing and share nothing twice.
  const before = (await outs(anitha)).length;
  await tap(anitha, `job:pick:${ravi.id}`);
  assert.match(bodyText(await lastOut(anitha)), /Arun New is already arranged/); // answered, but the number is not sent again
  assert.doesNotMatch(bodyText(await lastOut(anitha)), /\d{5}/);
  const [suresh] = (await alertsOf(r.id, 1)).filter((x) => x.full_name === 'Suresh Babu');
  await tap(suresh.phone, `job:avail:${suresh.id}`);
  assert.match(bodyText(await lastOut(suresh.phone)), /no longer open/);
  assert.equal((await outs(anitha)).length, before + 1);
  assert.equal((await q("select 1 from audit_log where action = 'request.assigned'")).length, 1);
});

test('no choice within 3 minutes of the first "Available" -> highest-ranked responder is assigned', async () => {
  const kala = await customer('Kala');
  await text(kala, 'tap leaking urgently in Ambattur OT');
  const r = await openReq(kala);
  const round1 = await alertsOf(r.id, 1);
  assert.equal(round1.filter((x) => x.slot === 'new')[0].full_name, 'Babu New'); // rotation: Arun was asked last time
  for (const x of round1) await tap(x.phone, `job:avail:${x.id}`);
  await skip(2);
  assert.equal((await openReq(kala)).status, 'offered');
  await skip(2);
  const done = await openReq(kala);
  assert.equal(done.status, 'assigned');
  assert.equal(done.auto_assigned, true);
  assert.equal(Number(done.assigned_member_id), est1.id); // same score: the nearest wins
  assert.match(bodyText((await outs(kala)).at(-3)), /did not hear from you for 3 minutes/);
});

test('silence: next 3 every 3 minutes, at most 3 rounds, then an honest answer and a demand-log entry', async () => {
  // Fresh area with exactly 9 painters (3 rounds of 3) + 1 spare, all silent.
  for (let i = 0; i < 10; i++) await worker(`Painter ${i}`, 'painter', 13.09 + i * 0.001, 80.17, { jobs: i < 6 ? 12 : 0 });
  const p = await customer('Priya');
  await text(p, 'need painter today in Mogappair');
  const r = await openReq(p);
  assert.equal((await alertsOf(r.id)).length, 3);
  await skip(10); // one skip covers all three timers, stepped in order
  const done = await openReq(p);
  assert.equal(done.status, 'unanswered');
  assert.equal(done.closed_reason, 'no_response');
  const all = await alertsOf(r.id);
  assert.equal(all.length, 9);
  assert.deepEqual([...new Set(all.map((x) => x.round))], [1, 2, 3]);
  assert.match(bodyText(await lastOut(p)), /Nobody near you is free/);
  const d = await q<any>("select * from demand_log where reason = 'no_response'");
  assert.equal(d.length, 1);
  assert.equal(d[0].area, 'Mogappair');
  assert.ok(!JSON.stringify(d).includes(p), 'demand log holds no personal data');
});

test('nobody nearby at all: honest answer at once (not after 9 minutes)', async () => {
  const p = await customer('Lone');
  await text(p, 'AC not cooling today in Avadi');
  const r = await openReq(p);
  assert.equal(r.status, 'unanswered');
  assert.equal(r.closed_reason, 'no_supply');
  assert.match(bodyText(await lastOut(p)), /do not have a verified/);
});

test('everyone in a round says "Not now" -> the next round goes out at once', async () => {
  const p = await customer('Deepa');
  await text(p, 'pipe leak today in Ambattur OT');
  const r = await openReq(p);
  for (const x of await alertsOf(r.id, 1)) await tap(x.phone, `job:no:${x.id}`);
  assert.equal((await openReq(p)).round, 2);
  await text(p, 'CANCEL');
  assert.equal((await openReq(p)).status, 'cancelled');
  assert.equal((await q("select 1 from jobs where key like $1 and status = 'pending'", [`req:${r.ref}:%`])).length, 0);
});

test('one open request at a time', async () => {
  const p = await customer('Twice');
  await text(p, 'pipe leak today in Ambattur OT');
  await text(p, 'fan not working today in Ambattur OT');
  assert.match(bodyText(await lastOut(p)), /still asking for: Plumber.*look for this instead: Electrician/);
  assert.equal((await q("select 1 from requests where seeker_phone = $1 and status in ('searching', 'offered')", [p])).length, 1);
  await text(p, 'CANCEL');
});

test('menu path: category list -> problem -> when -> typed area', async () => {
  const p = await customer('Menu user');
  await tap(p, 'menu:service');
  const cat = (await q<any>("select id from categories where slug = 'carpenter'"))[0].id;
  await tap(p, `svc:cat:${cat}`);
  await text(p, 'door hinge broken');
  await tap(p, 'svc:when:flexible');
  await text(p, 'Korattur');
  const r = await openReq(p);
  assert.equal(r.description, 'door hinge broken');
  assert.equal(r.urgency, 'flexible');
  assert.equal(r.location_name, 'Korattur');
  assert.equal(r.status, 'unanswered'); // no carpenters: honest answer
});

test('customer deletes their data after a match: the worker\'s chat no longer shows their number or pin', async () => {
  const before = await outs(newA.phone);
  assert.ok(before.some((m) => bodyText(m).includes('Anitha')));
  await text(anitha, 'DELETE MY DATA');
  await tap(anitha, 'delete:yes');
  const after = await outs(newA.phone);
  assert.ok(!after.some((m) => bodyText(m).includes('Anitha')), 'name left in worker chat');
  assert.ok(!after.some((m) => m.kind === 'location' && bodyText(m).includes(String(OT.lat))), 'pin left in worker chat');
  assert.ok(after.some((m) => bodyText(m).includes('Details removed')));
  // The request stays as an anonymous record: the worker keeps the job in their history.
  const r = (await q<any>('select seeker_phone, description, st_y(location::geometry) as lat from requests where assigned_member_id = $1', [newA.id]))[0];
  assert.equal(r.seeker_phone, null);
  assert.equal(r.description, null);
  assert.equal(Number(r.lat), 13.11); // rounded to ~1 km
});

test('a pin\'s street address never reaches alerts, the demand log, or the anonymised request', async () => {
  const p = await customer('Street pin');
  await text(p, 'AC not cooling today');
  await say(p, { kind: 'location', lat: 13.1100, lng: 80.1560, name: 'My House', address: '12, 3rd Street, Ambattur' });
  const r = await openReq(p);
  assert.equal(r.location_name, 'Ambattur OT'); // nearest locality, not the pin label
  await text(p, 'DELETE MY DATA');
  await tap(p, 'delete:yes');
  const everything = JSON.stringify([await q('select * from requests'), await q('select * from demand_log'), await q('select body from messages')]);
  assert.ok(!everything.includes('3rd Street') && !everything.includes('My House'), 'street address leaked');
});

test('consent re-asked (new notice version): the interrupted "Available" tap is replayed after "I agree"', async () => {
  const p = await customer('Replay customer');
  await text(p, 'pipe leak today in Ambattur OT');
  const r = await openReq(p);
  const [a] = await alertsOf(r.id, 1);
  await q("update contacts set consent_version = '2026-12-v1' where phone = $1", [a.phone]); // agreed to the old notice only
  await tap(a.phone, `job:avail:${a.id}`);
  assert.equal(((await outs(a.phone)).at(-1)).body.buttons[0].id, 'consent:yes:en'); // notice first
  assert.equal((await q('select response from alerts where id = $1', [a.id]))[0].response, null);
  await tap(a.phone, 'consent:no'); // agreed before: "No" asks to confirm deletion, deletes nothing yet
  assert.deepEqual((await lastOut(a.phone)).body.buttons.map((b: any) => b.id), ['delete:yes', 'delete:no']);
  assert.equal((await q('select 1 from contacts where phone = $1', [a.phone])).length, 1);
  await tap(a.phone, 'delete:no');
  await tap(a.phone, `job:avail:${a.id}`);
  await tap(a.phone, 'consent:yes:en');
  assert.equal((await q('select response from alerts where id = $1', [a.id]))[0].response, 'available');
  assert.equal((await openReq(p)).status, 'offered');
  await text(p, 'CANCEL');
});

test('legal log and job keys carry refs, never phone numbers', async () => {
  const audit = JSON.stringify(await q('select * from audit_log'));
  const jobs = JSON.stringify(await q('select key, payload from jobs'));
  for (const w of [est1, est2, newA]) {
    assert.ok(!audit.includes(w.phone), 'phone in audit');
    assert.ok(!jobs.includes(w.phone), 'phone in jobs');
  }
});

test('dashboard: request timeline, demand log, overview numbers; opening a request is logged', async () => {
  const list = await get('/admin/api/requests');
  assert.ok(list.length >= 5);
  const one = list.find((r: any) => r.status === 'unanswered' && r.closed_reason === 'no_response');
  const d = await get(`/admin/api/requests/${one.id}`);
  assert.equal(d.alerts.length, 9);
  assert.equal(d.request.seeker_phone, undefined);
  assert.equal((await q("select 1 from audit_log where action = 'admin.viewed_request' and subject_ref = $1", [one.ref])).length, 1);
  const demand = await get('/admin/api/demand');
  assert.ok(demand.some((x: any) => x.category === 'Painter' && x.reason === 'no_response'));
  const o = await get('/admin/api/overview');
  assert.ok(o.requests.today >= 5);
  assert.ok(o.requests.answered5 >= 2);
});
