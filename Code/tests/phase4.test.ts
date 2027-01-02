// Phase 4 tests: shop item requests, "customer is coming", 24 h stock check, capped reversible point loss.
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
  await cancelJobs('privacy.retention'); await cancelJobs('reports.monthly'); await cancelJobs('billing.daily'); // tested in phase7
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
const outs = async (phone: string) => q<any>("select id, kind, body from messages where phone = $1 and direction = 'out' order by id", [phone]);
const lastOut = async (phone: string) => (await outs(phone)).at(-1);
const bodyText = (m: any) => JSON.stringify(m.body);

let seq = 0;
async function member(role: 'shop' | 'worker', owner: string, business: string | null, slug: string, lat: number, lng: number, jobs = 0) {
  const phone = `9170000${String(++seq).padStart(5, '0')}`;
  const now = clock.now();
  await q(`insert into contacts (phone, ref, channel, display_name, lang, consent_version, consented_at, last_inbound_app_at, last_inbound_real_at, created_at)
           values ($1, $2, 'sim', $3, 'en', $4, $5, $5, $5, $5)`, [phone, `c_s${seq}`, owner, CONSENT_VERSION, now]);
  const m = (await q<{ id: number }>(
    `insert into members (ref, phone, role, status, full_name, business_name, birth_year, category_id, location, location_name, created_at, updated_at, verified_at)
     values ($1, $2, $3, 'verified', $4, $5, 1980, (select id from categories where slug = $6), st_setsrid(st_makepoint($7, $8), 4326)::geography, 'Shop pin', $9, $9, $9) returning id`,
    [`m_s${seq}`, phone, role, owner, business, slug, lng, lat, now]))[0];
  for (let i = 0; i < jobs; i++) {
    await q(`insert into requests (ref, module, seeker_phone, category_id, urgency, location, status, assigned_member_id, created_at, updated_at)
             values ($1, 'shop', $2, (select id from categories where slug = $3), 'now', st_setsrid(st_makepoint($4, $5), 4326)::geography, 'assigned', $6, $7, $7)`,
      [`r_s${seq}_${i}`, phone, slug, lng, lat, m.id, now]);
  }
  return { phone, id: Number(m.id), owner, business };
}
async function customer(name: string) {
  const phone = (await (await post('/sim/api/phones', { name })).json()).phone;
  await text(phone, 'hi');
  await tap(phone, 'consent:yes:en');
  return phone;
}
const openReq = async (phone: string) => (await q<any>('select * from requests where seeker_phone = $1 order by id desc limit 1', [phone]))[0];
const alertsOf = async (requestId: number) =>
  q<any>('select a.*, m.phone, m.business_name from alerts a join members m on m.id = a.member_id where a.request_id = $1 order by a.id', [requestId]);

test('worker or item: decided from the wording, asked when it could be either', async () => {
  const u = async (s: string): Promise<any> => keywordUnderstander.understand(s);
  const pdf = await u('2 metre PVC pipe venum, Ambattur'); // the PDF's own example (p6)
  assert.equal(pdf.module, 'shop');
  assert.equal(pdf.categorySlug, 'hardware');
  assert.equal((await u('pipe leak, need plumber now')).module, 'service');
  assert.equal((await u('tap leaking in bathroom')).module, 'service');
  assert.equal((await u('dolo 650 tablet venum')).categorySlug, 'medical');
  assert.equal((await u('LED bulb 9W')).categorySlug, 'electrical');
  assert.ok('ambiguous' in (await u('need pipe')));
});

let balaji: any, murugan: any, newShop: any, anitha = '';

test('item request: 3 verified shops asked "in stock?"; the card shows the SHOP name; the shop learns only "a customer is coming"', async () => {
  balaji = await member('shop', 'Lakshmi Narayanan', 'Sri Balaji Hardware', 'hardware', 13.1180, 80.1560, 41);
  murugan = await member('shop', 'Murugan Pillai', 'Murugan Traders', 'hardware', 13.1200, 80.1600, 12);
  newShop = await member('shop', 'Kavi Raj', 'Kavi Hardwares', 'hardware', 13.1150, 80.1555, 0);
  await member('shop', 'Medi Owner', 'Apollo-like Pharmacy', 'medical', 13.1144, 80.1549, 20); // wrong category
  await member('worker', 'Ravi Plumber', null, 'plumber', 13.1145, 80.1549, 20);              // a worker, not a shop

  anitha = await customer('Anitha');
  await text(anitha, '2 metre PVC pipe venum in Ambattur OT');
  const r = await openReq(anitha);
  assert.equal(r.module, 'shop');
  assert.equal(r.urgency, 'now');
  const a = await alertsOf(r.id);
  assert.deepEqual(a.map((x) => x.business_name).sort(), ['Kavi Hardwares', 'Murugan Traders', 'Sri Balaji Hardware']);
  assert.match(bodyText(await lastOut(anitha)), /checking with 3 verified shops near you for: 2 metre PVC pipe/);
  const alert = await lastOut(balaji.phone);
  assert.match(bodyText(alert), /Do you have this in stock/);
  assert.deepEqual(alert.body.buttons.map((b: any) => b.title), ['Available', 'Not in stock']);
  assert.ok(!bodyText(alert).includes('Anitha') && !bodyText(alert).includes(anitha.slice(2)));

  const ba = a.find((x) => x.business_name === 'Sri Balaji Hardware');
  await tap(balaji.phone, `job:avail:${ba.id}`);
  const card = await lastOut(anitha);
  assert.match(bodyText(card), /Sri Balaji Hardware has it/);
  assert.match(bodyText(card), /ID Verified · 41 customers/);
  assert.ok(!bodyText(card).includes('Lakshmi'), "owner's personal name must not be shown");
  await tap(anitha, `job:pick:${ba.id}`);

  const toCustomer = (await outs(anitha)).slice(-3, -1); // the last message is the "Report a problem" button (Phase 6)
  assert.match(bodyText(toCustomer[0]), /Sri Balaji Hardware has it/);
  assert.match(bodyText(toCustomer[0]), /📞/);
  assert.equal(toCustomer[1].kind, 'location');
  const toShop = await lastOut(balaji.phone);
  assert.match(bodyText(toShop), /A customer is coming for: 2 metre PVC pipe/);
  assert.doesNotMatch(bodyText(toShop), /points/, 'no warning to a shop that did nothing wrong');
  assert.ok(!bodyText(toShop).includes('Anitha') && !bodyText(toShop).includes(anitha.slice(2)), 'shop must not get the customer name or number');
  assert.notEqual((await lastOut(balaji.phone)).kind, 'location');
});

test('"could be either": one question, then the chosen path', async () => {
  const p = await customer('Unsure');
  await text(p, 'need pipe');
  assert.deepEqual((await lastOut(p)).body.buttons.map((b: any) => b.id), ['svc:kind:service', 'svc:kind:shop']);
  await tap(p, 'svc:kind:shop');
  assert.equal((await lastOut(p)).kind, 'location_request');
  await text(p, 'Ambattur OT');
  assert.equal((await openReq(p)).module, 'shop');
  await text(p, 'CANCEL');
});

test('"Find an item" menu: unknown item -> shop type list -> area', async () => {
  const p = await customer('Menu shopper');
  await tap(p, 'menu:shop');
  assert.match(bodyText(await lastOut(p)), /What do you need\? The size or number/);
  await text(p, 'rangoli kolam powder');
  assert.equal((await lastOut(p)).kind, 'list');
  const stationery = (await q<any>("select id from categories where slug = 'stationery'"))[0].id;
  await tap(p, `svc:shopcat:${stationery}`);
  await text(p, 'Korattur');
  const r = await openReq(p);
  assert.equal(r.description, 'rangoli kolam powder');
  assert.equal(r.status, 'unanswered'); // no stationery shops: honest answer at once
});

test('24 h later the customer is asked "did they have it?"; "No" costs 3 points once; others cannot answer', async () => {
  const r = await openReq(anitha);
  await skip(24 * 60 + 1);
  const ask = await lastOut(anitha);
  assert.match(bodyText(ask), /Did Sri Balaji Hardware have 2 metre PVC pipe/);
  assert.deepEqual(ask.body.buttons.map((b: any) => b.id), [`fb:stock:yes:${r.id}`, `fb:stock:no:${r.id}`, `fb:stock:skip:${r.id}`]);

  const stranger = await customer('Competitor');
  const strangerBefore = (await outs(stranger)).length;
  await tap(stranger, `fb:stock:no:${r.id}`); // not the matched customer
  assert.equal((await q('select 1 from member_penalties')).length, 0);
  assert.equal((await outs(stranger)).length, strangerBefore); // no reply at all

  await tap(anitha, `fb:stock:no:${r.id}`);
  await tap(anitha, `fb:stock:no:${r.id}`); // twice: counted once
  const pen = await q<any>('select * from member_penalties where member_id = $1', [balaji.id]);
  assert.equal(pen.length, 1);
  assert.equal(pen[0].points, 3);
  assert.match(bodyText(await lastOut(balaji.phone)), /costs points: -3/);
  assert.equal((await openReq(anitha)).stock_feedback, 'not_in_stock');
  assert.ok(!JSON.stringify(await q("select * from audit_log where action = 'member.penalty'")).includes(anitha));
});

test('point loss is capped at 15 per 30 days, and an admin can reverse one', async () => {
  // Five more "not in stock" reports against Murugan: 3+3+3+3+3 = 15, the sixth adds 0.
  for (let i = 0; i < 6; i++) {
    const p = await customer(`Buyer ${i}`);
    await q(`insert into requests (ref, module, seeker_phone, category_id, description, urgency, location, status, assigned_member_id, created_at, updated_at, assigned_at)
             values ($1, 'shop', $2, (select id from categories where slug = 'hardware'), 'cement bag', 'now', st_setsrid(st_makepoint(80.15, 13.11), 4326)::geography, 'assigned', $3, $4, $4, $4)`,
      [`r_cap${i}`, p, murugan.id, clock.now()]);
    const rid = (await openReq(p)).id;
    await tap(p, `fb:stock:no:${rid}`);
  }
  const pts = await q<any>('select points, id from member_penalties where member_id = $1 order by id', [murugan.id]);
  assert.deepEqual(pts.map((x) => x.points), [3, 3, 3, 3, 3, 0]);
  const notices = (await outs(murugan.phone)).filter((m) => bodyText(m).includes('costs points'));
  assert.equal(notices.length, 5); // no "-0" notice at the cap
  assert.equal((await post(`/admin/api/penalties/${pts[0].id}/reverse`)).status, 200);
  assert.equal((await post(`/admin/api/penalties/${pts[0].id}/reverse`)).status, 409);
  assert.equal((await q<any>('select status from member_penalties where id = $1', [pts[0].id]))[0].status, 'reversed');
  const detail = await get(`/admin/api/members/${murugan.id}`);
  assert.equal(detail.penalties.length, 6);
});

test('"I didn\'t go" costs nothing; a worker request gets "How did it go?" instead of a stock question', async () => {
  const p = await customer('Kind buyer');
  await q(`insert into requests (ref, module, seeker_phone, category_id, description, urgency, location, status, assigned_member_id, created_at, updated_at, assigned_at)
           values ('r_ok', 'shop', $1, (select id from categories where slug = 'hardware'), 'nails', 'now', st_setsrid(st_makepoint(80.15, 13.11), 4326)::geography, 'assigned', $2, $3, $3, $3)`,
    [p, newShop.id, clock.now()]);
  await tap(p, `fb:stock:skip:${(await openReq(p)).id}`);
  assert.equal((await q('select 1 from member_penalties where member_id = $1', [newShop.id])).length, 0);

  const w = await customer('Needs plumber');
  await text(w, 'pipe leak now in Ambattur OT');
  const r = await openReq(w);
  const [a] = await alertsOf(r.id);
  await tap(a.phone, `job:avail:${a.id}`);
  await tap(w, `job:pick:${a.id}`);
  await skip(24 * 60 + 1);
  const ask = await lastOut(w);
  assert.match(bodyText(ask), /How did it go/); // Phase 6 follow-up, not a stock question
  assert.doesNotMatch(bodyText(ask), /have/);
  assert.ok((await openReq(w)).followup_sent_at);
});

test('dashboard: Shop referrals list shows only shop requests with the customer answer', async () => {
  const rows = await get('/admin/api/requests?module=shop');
  assert.ok(rows.length >= 3 && rows.every((r: any) => r.module === 'shop'));
  assert.ok(rows.some((r: any) => r.stock_feedback === 'not_in_stock'));
});
