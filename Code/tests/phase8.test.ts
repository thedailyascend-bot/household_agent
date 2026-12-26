// Phase 8 tests: billing switched ON in this file only (BILLING_ENABLED=true). Announce with 30 days'
// notice per member, the 10x rule, free tier (round 2, 2 jobs/week), wallet (charged at release, once,
// never below zero, low-balance alert, upgrade offer), monthly plan (early discount, price lock), owner
// listing fee, broker teaser/unlock, test checkout (POST only, once, live keys refused), customers never charged.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on', AGENT_WHATSAPP_NUMBER: '',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', LAUNCH_DATE: '', BILLING_ENABLED: 'true',
});

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { clock } = await import('../src/clock.js');
const { config } = await import('../src/config.js');
const { cancelJobs } = await import('../src/jobs/queue.js');
const { entitlement, balance, ledger, release } = await import('../src/billing/billing.js');
const { createPayment } = await import('../src/billing/payments.js');
const { CONSENT_VERSION } = await import('../src/privacy/policy.js');
const { pushLead } = await import('../src/property/listings.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  (config as any).port = (app.local.address() as AddressInfo).port; // payment links point at this test server
  for (const k of ['privacy.retention', 'reports.monthly', 'billing.daily']) await cancelJobs(k);
  (await import('../src/services/engine.js')).setScoreProvider(async (_tx, ids) => new Map(ids.map((id) => [id, 50])));
});
after(async () => { await app.stop(); });

const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
/** Announce or start charging the way the dashboard does: the typed words and the admin's own password. */
const bill = async (role: string, action: 'announce' | 'start', password?: string) =>
  post(`/admin/api/billing/${role}/${action}`, { confirm: `${action} ${role}`.toUpperCase(), password: password ?? (await import('./auth-helper.js')).testPassword });
const get = async (p: string) => (await fetch(base + p)).json() as Promise<any>;
const say = (phone: string, body: unknown) => post(`/sim/api/phones/${phone}/inbound`, body);
const text = (phone: string, t: string) => say(phone, { kind: 'text', text: t });
const tap = (phone: string, id: string) => say(phone, { kind: 'choice', id, title: id });
const skip = (minutes: number) => post('/admin/api/clock/skip', { minutes });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const outs = async (phone: string) => q<any>("select id, kind, body from messages where phone = $1 and direction = 'out' order by id", [phone]);
const lastOut = async (phone: string) => (await outs(phone)).at(-1);
const bodyText = (m: any) => JSON.stringify(m?.body ?? null);
const mode = async (id: number) => entitlement(await getDb(), id);

let seq = 0;
async function member(role: string, name: string, slug: string | null, lat = 13.115, lng = 80.1555) {
  const phone = `9130000${String(++seq).padStart(5, '0')}`;
  const now = clock.now();
  await q(`insert into contacts (phone, ref, channel, display_name, lang, consent_version, consented_at, last_inbound_app_at, last_inbound_real_at, created_at)
           values ($1, $2, 'sim', $3, 'en', $4, $5, $5, $5, $5)`, [phone, `c_b${seq}`, name, CONSENT_VERSION, now]);
  const m = (await q<{ id: number; ref: string }>(
    `insert into members (ref, phone, role, status, full_name, birth_year, category_id, location, created_at, updated_at, verified_at)
     values ($1, $2, $3, 'verified', $4, 1985, (select id from categories where slug = $5), st_setsrid(st_makepoint($6, $7), 4326)::geography, $8, $8, $8) returning id, ref`,
    [`m_b${seq}`, phone, role, name, slug, lng, lat, now]))[0];
  return { phone, id: Number(m.id), ref: m.ref, name };
}
async function customer(name: string) {
  const phone = (await (await post('/sim/api/phones', { name })).json()).phone;
  await text(phone, 'hi');
  await tap(phone, 'consent:yes:en');
  return phone;
}
/** Past matched jobs in the last 30 days (they count toward the 10x rule). */
async function pastJobs(memberId: number, n: number, slug = 'plumber') {
  const c = await customer(`Past ${seq}`);
  for (let i = 0; i < n; i++) {
    await q(`insert into requests (ref, module, seeker_phone, category_id, urgency, location, status, assigned_member_id, assigned_at, outcome, created_at, updated_at)
             values ($1, 'service', $2, (select id from categories where slug = $3), 'now', st_setsrid(st_makepoint(80.15, 13.11), 4326)::geography, 'assigned', $4, $5, 'completed', $5, $5)`,
      [`r_pj${++seq}`, c, slug, memberId, clock.now()]);
  }
}
/** A customer asks; returns the request and whether `memberId` was alerted, after up to `rounds` rounds. */
async function ask(customerPhone: string, phrase = 'pipe leak now in Ambattur OT') {
  await text(customerPhone, phrase);
  return (await q<any>('select * from requests where seeker_phone = $1 order by id desc limit 1', [customerPhone]))[0];
}
const alertFor = async (requestId: number, memberId: number) => (await q<any>('select * from alerts where request_id = $1 and member_id = $2', [requestId, memberId]))[0];
async function matchWith(c: string, r: any, m: { id: number; phone: string }) {
  const a = await alertFor(r.id, m.id);
  assert.ok(a, 'member was not alerted');
  await tap(m.phone, `job:avail:${a.id}`);
  await tap(c, `job:pick:${a.id}`);
  return (await q<any>('select * from releases where item_key = $1', [`req:${r.id}`]))[0];
}
/** The simulated checkout's attempt call (what the page sends when the payer finishes). */
const payAttempt = (ref: string, outcome: 'success' | 'failure') =>
  fetch(`${base}/pay/test/${ref}/attempt`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method: 'upi', detail: outcome === 'success' ? 'success@razorpay' : 'failure@razorpay', outcome }) });
async function payFromLastLink(phone: string) {
  const url = /http:\/\/localhost:\d+\/pay\/test\/(pay_[a-z0-9-]+)/.exec(bodyText(await lastOut(phone)))!;
  assert.ok(url, 'no payment link');
  const page = await (await fetch(`${base}/pay/test/${url[1]}`)).text();
  assert.match(page, /TEST MODE/);
  assert.match(page, /No real money moves/);
  const res = await payAttempt(url[1], 'success');
  assert.equal(res.status, 200);
  return url[1];
}

let ravi: any, early: any;

test('announcing needs the master switch, a typed confirmation and the password; every member gets a notice with their figures', async () => {
  ravi = await member('worker', 'Ravi Kumar', 'plumber');
  early = ravi;
  await pastJobs(ravi.id, 2);
  assert.equal((await post('/admin/api/billing/worker/announce', {})).status, 400);
  (config as any).billingEnabled = false;
  assert.equal((await bill('worker', 'announce')).status, 409);
  (config as any).billingEnabled = true;
  // The right words are not enough: no password or a wrong one announces nothing and tells nobody.
  const before = (await outs(ravi.phone)).length;
  assert.equal((await post('/admin/api/billing/worker/announce', { confirm: 'ANNOUNCE WORKER' })).status, 403);
  assert.equal((await bill('worker', 'announce', 'not the password')).status, 403);
  assert.equal((await q<any>("select status from billing_categories where role = 'worker'"))[0].status, 'off');
  assert.equal((await outs(ravi.phone)).length, before);
  assert.equal((await q("select 1 from audit_log where action = 'admin.password_check_failed'")).length, 1);
  assert.equal((await bill('worker', 'start')).status, 409); // not announced yet
  const r = await (await bill('worker', 'announce')).json();
  assert.equal(r.delivered, 1);
  const notice = bodyText(await lastOut(ravi.phone));
  assert.match(notice, /Notice: from .*job alerts cost ₹119 a month, or ₹15 per job/); // early-member 20% off ₹149
  assert.match(notice, /won 2 jobs\/customers .*about ₹1,500 \(estimated\)/);
  assert.match(notice, /free tier stays open: 2 jobs a week/);
  assert.match(notice, /10x the fee/);
  assert.equal(await mode(ravi.id), 'grace'); // not before the 30 days
});

test('30 days later a person starts charging, with the password; members under 10x the fee still pay nothing', async () => {
  const status = async () => (await q<any>("select status from billing_categories where role = 'worker'"))[0].status;
  assert.equal((await bill('worker', 'start')).status, 409); // the 30 days are not over
  await skip(30 * 24 * 60 + 10);
  assert.equal(await status(), 'announced'); // it never starts by itself
  assert.equal((await get('/admin/api/billing')).categories.find((c: any) => c.role === 'worker').canStart, true);
  assert.equal((await post('/admin/api/billing/worker/start', { confirm: 'START WORKER' })).status, 403);
  assert.equal((await bill('worker', 'start', 'not the password')).status, 403);
  assert.equal(await status(), 'announced');
  assert.equal((await bill('worker', 'start')).status, 200);
  assert.equal(await status(), 'on');
  assert.equal(await mode(ravi.id), 'grace'); // the 2 jobs are now older than 30 days: under 10x
  await pastJobs(ravi.id, 2); // 2 x ₹750 = ₹1,500 >= 10 x ₹149
  assert.equal(await mode(ravi.id), 'free_tier');
  const newcomer = await member('worker', 'New Nathan', 'plumber', 13.2, 80.2);
  await pastJobs(newcomer.id, 3);
  assert.equal(await mode(newcomer.id), 'grace'); // their own notice is not 30 days old (never sent yet)
});

test('free tier: asked from round 2 (owner to confirm), 2 jobs a week, then not asked at all', async () => {
  for (let i = 0; i < 2; i++) {
    const c = await customer(`Free ${i}`);
    const r = await ask(c);
    assert.equal(await alertFor(r.id, ravi.id), undefined); // round 1: not asked
    assert.match(bodyText((await outs(c)).find((m) => bodyText(m).includes('We are checking'))), /checking with 1 verified/);
    await skip(3);
    const rel = await matchWith(c, r, ravi);
    assert.equal(rel.mode, 'free_tier');
    assert.equal(rel.amount, 0);
  }
  assert.equal(await mode(ravi.id), 'blocked');
  const c = await customer('Third');
  const r = await ask(c);
  assert.equal(r.status, 'unanswered'); // the only plumber has used the free tier this week
});

test('wallet: the test checkout credits only a verified successful attempt, once; a job is charged ₹15 at release, once', async () => {
  await text(ravi.phone, 'TOPUP');
  const link = /\/pay\/test\/(pay_[a-z0-9-]+)/.exec(bodyText(await lastOut(ravi.phone)))![1];
  await fetch(`${base}/pay/test/${link}`); // just opening the page
  assert.equal(await balance(await getDb(), ravi.ref), 0);
  assert.equal((await payAttempt(link, 'failure')).status, 402); // a failed try credits nothing and can be retried
  assert.equal(await balance(await getDb(), ravi.ref), 0);
  const ok = await (await payAttempt(link, 'success')).json();
  assert.ok(ok.ok && /^pay_\w{14}$/.test(ok.paymentId) && /^order_\w{14}$/.test(ok.orderId) && ok.signature);
  assert.equal((await payAttempt(link, 'success')).status, 402); // a second press credits nothing
  assert.equal(await balance(await getDb(), ravi.ref), 200);
  const events = (await q<any>("select e.event from payment_events e join payments p on p.id = e.payment_id where p.ref = $1 order by e.id", [link])).map((e) => e.event);
  assert.deepEqual(events, ['order.created', 'payment.failed', 'payment.authorized', 'payment.captured', 'order.paid']);
  assert.match(bodyText(await lastOut(ravi.phone)), /Wallet topped up with ₹200/);
  assert.equal(await mode(ravi.id), 'wallet');
  const c = await customer('Wallet customer');
  const r = await ask(c); // wallet members are asked in round 1
  const rel = await matchWith(c, r, ravi);
  assert.deepEqual([rel.mode, rel.amount], ['wallet', 15]);
  assert.equal(await balance(await getDb(), ravi.ref), 185);
  const db = await getDb();
  await db.transaction((tx) => release(tx, ravi.id, `req:${r.id}`)); // the same item again: no second charge
  assert.equal(await balance(db, ravi.ref), 185);
});

test('the wallet never goes below zero; the low-balance alert comes at ₹50', async () => {
  const db = await getDb();
  await db.transaction((tx) => ledger(tx, ravi, 'adjustment', -125, 'adj:test'));
  assert.equal(await balance(db, ravi.ref), 60);
  const ok = await db.transaction((tx) => ledger(tx, ravi, 'charge', -100, 'too:much'));
  assert.equal(ok.ok, false);
  assert.equal(await balance(db, ravi.ref), 60);
  const c = await customer('Low balance customer');
  await matchWith(c, await ask(c), ravi);
  assert.equal(await balance(db, ravi.ref), 45);
  assert.ok((await outs(ravi.phone)).some((m) => /wallet balance is ₹45/.test(bodyText(m))));
});

test('wallet spend passing the monthly price brings the switch offer once', async () => {
  const w = await member('worker', 'Spender Siva', 'plumber', 13.1149, 80.101); // in Avadi, away from the others
  const db = await getDb();
  await db.transaction(async (tx) => { await ledger(tx, w, 'topup', 500, null); await ledger(tx, w, 'charge', -110, 'old:1'); });
  // The 10x rule and notice for this member:
  await pastJobs(w.id, 2);
  await q("insert into billing_notices (member_id, role, delivery, delivered_at, created_at) values ($1, 'worker', 'sent', $2, $2)", [w.id, new Date(clock.now().getTime() - 31 * 86400_000)]);
  for (let i = 0; i < 3; i++) {
    const c = await customer(`Spend ${i}`);
    await matchWith(c, await ask(c, 'pipe leak now'.concat(' in Avadi')), w);
  }
  const offers = (await outs(w.phone)).filter((m) => /more than the ₹149 monthly plan/.test(bodyText(m)));
  assert.equal(offers.length, 1); // 110 + 15 + 15 + 15 = 155 > 149, offered once
});

test('monthly plan: early-member discount, price locked 6 months; matched jobs cost nothing more', async () => {
  await text(early.phone, 'PLAN');
  const plan = await lastOut(early.phone);
  assert.match(bodyText(plan), /Monthly: ₹119 \(early-member discount/);
  assert.deepEqual(plan.body.buttons.map((b: any) => b.id), ['bill:monthly', 'bill:topup', 'bill:free']);
  await tap(early.phone, 'bill:monthly');
  await payFromLastLink(early.phone);
  const ms = (await q<any>('select * from memberships where member_id = $1', [early.id]))[0];
  assert.equal(ms.price, 119);
  assert.ok(new Date(ms.price_locked_until).getTime() > clock.now().getTime() + 170 * 86400_000);
  assert.equal(await mode(early.id), 'monthly');
  const before = await balance(await getDb(), early.ref);
  const c = await customer('Monthly customer');
  const rel = await matchWith(c, await ask(c), early);
  assert.deepEqual([rel.mode, rel.amount], ['monthly', 0]);
  assert.equal(await balance(await getDb(), early.ref), before);
});

test('customers are never charged; live keys are refused', async () => {
  const c = await customer('Just a customer');
  await text(c, 'TOPUP');
  assert.match(bodyText(await lastOut(c)), /Customers are never charged/);
  await assert.rejects(createPayment(999999, 'topup', 200), /members only/);
  assert.equal((await q('select 1 from payments where member_id is null')).length, 0);
  (config as any).razorpay.keyId = 'rzp_live_abc';
  try {
    await assert.rejects(createPayment(ravi.id, 'topup', 200), /Live payment keys are refused/);
  } finally { (config as any).razorpay.keyId = ''; }
});

test('house owners: ₹99 per listing once owner billing is on; the listing goes live when paid', async () => {
  const o = await member('owner', 'Meena Sundaram', null);
  await bill('owner', 'announce');
  await skip(30 * 24 * 60 + 10);
  assert.equal((await bill('owner', 'start')).status, 200);
  await tap(o.phone, 'menu:property');
  await tap(o.phone, 'prop:go:list');
  await tap(o.phone, 'prop:lp:rent');
  await tap(o.phone, 'prop:t:flat');
  await tap(o.phone, 'prop:b:2');
  await text(o.phone, '15000');
  await text(o.phone, '-');
  await say(o.phone, { kind: 'location', lat: 13.115, lng: 80.156 });
  await tap(o.phone, 'prop:ph:skip');
  await text(o.phone, '-');
  await tap(o.phone, 'prop:publish');
  const l = (await q<any>('select * from listings where member_id = $1', [o.id]))[0];
  assert.equal(l.status, 'awaiting_payment');
  assert.match(bodyText(await lastOut(o.phone)), /one-time listing fee of ₹99/);
  await payFromLastLink(o.phone);
  assert.equal((await q<any>('select status from listings where id = $1', [l.id]))[0].status, 'active');
  assert.ok((await outs(o.phone)).some((m) => m.kind === 'document'));
});

test('brokers: free tier = 3 listings and no pushed leads; a wallet broker gets a teaser and pays ₹25 to unlock', async () => {
  const b = await member('broker', 'Senthil Raj', null);
  const seeker = await customer('Lead seeker');
  // 10x for brokers: 4 leads x ₹600 >= ₹1,990
  const lead0 = (await q<{ id: number }>("insert into leads (ref, seeker_phone, purpose, area, created_at) values ('ld_x', $1, 'rent', 'Ambattur OT', $2) returning id", [seeker, clock.now()]))[0];
  for (let i = 0; i < 4; i++) {
    const L = (await q<{ id: number }>(`insert into leads (ref, seeker_phone, purpose, area, created_at) values ($1, $2, 'rent', 'Ambattur OT', $3) returning id`, [`ld_${i}`, seeker, clock.now()]))[0];
    await q("insert into lead_recipients (lead_id, member_id, delivery) values ($1, $2, 'sent')", [L.id, b.id]);
  }
  assert.ok(lead0);
  await bill('broker', 'announce');
  await q("update billing_notices set delivered_at = $2 where member_id = $1", [b.id, new Date(clock.now().getTime() - 31 * 86400_000)]);
  await q("update billing_categories set status = 'on', charging_from = $1 where role = 'broker'", [clock.now()]);
  for (let i = 0; i < 4; i++) await q(`insert into lead_recipients (lead_id, member_id, delivery) select id, $1, 'sent' from leads where ref = $2 on conflict do nothing`, [b.id, `ld_${i}`]);
  assert.equal(await mode(b.id), 'blocked'); // brokers have no free per-use allowance: free tier
  for (let i = 0; i < 3; i++) {
    await q(`insert into listings (ref, property_id, member_id, purpose, ptype, bhk, price, location, area, status, published_at, expires_at, created_at, updated_at)
             values ($1, $2, $3, 'rent', 'flat', 1, 9000, st_setsrid(st_makepoint(80.155, 13.112), 4326)::geography, 'Ambattur OT', 'active', $4, $5, $4, $4)`,
      [`l_bk${i}`, `BRK-${100 + i}`, b.id, clock.now(), new Date(clock.now().getTime() + 30 * 86400_000)]);
  }
  await tap(b.phone, 'menu:property');
  await tap(b.phone, 'prop:go:list');
  assert.match(bodyText(await lastOut(b.phone)), /reached the number of active listings/);
  const search = async () => {
    await tap(seeker, 'menu:property');
    await tap(seeker, 'prop:go:rent');
    await tap(seeker, 'prop:t:any');
    await tap(seeker, 'prop:b:any');
    await text(seeker, '-');
    await text(seeker, 'Ambattur OT');
  };
  await search();
  assert.ok(!(await outs(seeker)).some((m) => /verified brokers near/.test(bodyText(m))), 'a free broker must not be offered leads');
  const db = await getDb();
  await db.transaction((tx) => ledger(tx, b, 'topup', 200, null));
  assert.equal(await mode(b.id), 'wallet');
  await search();
  // The chat no longer offers to share seekers with brokers; the wallet lead path is kept and tested directly.
  const d = (await q<any>('select data from conversation_state where phone = $1', [seeker]))[0].data;
  await pushLead({ purpose: d.purpose, ptype: d.ptype, bhk: d.bhk, budget: d.budget, lat: d.lat, lng: d.lng, area: d.area }, seeker);
  const teaser = await lastOut(b.phone);
  assert.match(bodyText(teaser), /Unlock the contact for ₹25/);
  assert.ok(!bodyText(teaser).includes(seeker.slice(2)), 'teaser must not carry the contact');
  const leadId = /lead:unlock:(\d+)/.exec(bodyText(teaser))![1];
  await tap(b.phone, `lead:unlock:${leadId}`);
  assert.match(bodyText(await lastOut(b.phone)), /Contact: Lead seeker .* \(charged ₹25\)/);
  await tap(b.phone, `lead:unlock:${leadId}`); // again: no second charge
  assert.equal(await balance(db, b.ref), 175);
});

test('a broker cannot unlock leads once the wallet is empty (no contact is sent)', async () => {
  const b = (await q<any>("select id, ref, phone from members where full_name = 'Senthil Raj'"))[0];
  const seeker = (await q<any>("select phone from contacts where display_name = 'Lead seeker'"))[0].phone;
  const db = await getDb();
  const start = await balance(db, b.ref); // ₹175 after the first unlock
  const ids: number[] = [];
  for (let i = 0; i < 8; i++) {
    const L = (await q<{ id: number }>(`insert into leads (ref, seeker_phone, purpose, area, created_at) values ($1, $2, 'rent', 'Ambattur OT', $3) returning id`, [`ld_w${i}`, seeker, clock.now()]))[0];
    await q("insert into lead_recipients (lead_id, member_id, delivery) values ($1, $2, 'sent')", [L.id, b.id]);
    ids.push(Number(L.id));
  }
  let unlocked = 0;
  for (const id of ids) {
    await tap(b.phone, `lead:unlock:${id}`);
    if (/Contact: /.test(bodyText(await lastOut(b.phone)))) unlocked++;
  }
  assert.equal(unlocked, Math.floor(start / 25)); // 7 of 8
  assert.match(bodyText(await lastOut(b.phone)), /balance is too low/);
  assert.equal(await balance(db, b.ref), start % 25);
  assert.equal((await q('select 1 from lead_recipients where lead_id = $1 and unlocked_at is not null', [ids[7]])).length, 0);
});

test('RENEW: an owner pays the listing fee again for the next 60 days', async () => {
  const o = (await q<any>("select id, phone from members where full_name = 'Meena Sundaram'"))[0];
  const l = (await q<any>("select * from listings where member_id = $1 and status = 'active'", [o.id]))[0];
  await text(o.phone, `RENEW ${l.property_id}`);
  assert.match(bodyText(await lastOut(o.phone)), /still live/);
  await skip(61 * 24 * 60);
  assert.equal((await q<any>('select status from listings where id = $1', [l.id]))[0].status, 'expired');
  await text(o.phone, `RENEW ${l.property_id}`);
  assert.match(bodyText(await lastOut(o.phone)), /listing fee of ₹99/);
  await payFromLastLink(o.phone);
  assert.equal((await q<any>('select status from listings where id = $1', [l.id]))[0].status, 'active');
});

test('the daily billing job: a late notice to a member who joined after the announcement, and the free shop digest', async () => {
  const shop = await member('shop', 'Digest Durai', 'hardware');
  await bill('shop', 'announce');
  await q("update billing_categories set status = 'on', charging_from = $1 where role = 'shop'", [clock.now()]);
  await q("update billing_notices set delivered_at = $2 where member_id = $1", [shop.id, new Date(clock.now().getTime() - 31 * 86400_000)]);
  await pastJobs(shop.id, 12, 'hardware'); // 12 customers x ₹85 >= 10 x ₹99
  assert.equal(await mode(shop.id), 'free_tier');
  const late = await member('shop', 'Late Lalitha', 'hardware', 13.2, 80.25); // verified after the announcement
  const c = await customer('Digest customer');
  await q(`insert into requests (ref, module, seeker_phone, category_id, description, urgency, location, status, created_at, updated_at)
           values ('r_dig', 'shop', $1, (select id from categories where slug = 'hardware'), 'cement', 'now', st_setsrid(st_makepoint(80.1556, 13.1151), 4326)::geography, 'unanswered', $2, $2)`,
    [c, clock.now()]);
  const { ensureBillingDailyScheduled } = await import('../src/billing/announce.js');
  await ensureBillingDailyScheduled();
  const job = (await q<{ run_at: Date }>("select run_at from jobs where key = 'billing.daily' and status = 'pending'"))[0];
  await skip(Math.ceil((new Date(job.run_at).getTime() - clock.now().getTime()) / 60000) + 1);
  assert.match(bodyText(await lastOut(shop.phone)), /Yesterday 1 customers near you asked/);
  assert.match(bodyText(await lastOut(late.phone)), /Notice: from .*live customer alerts cost ₹99 a month/);
  await cancelJobs('billing.daily');
});

test('DELETE MY DATA: the member is told a balance is lost; the books record where it went', async () => {
  const w = await member('worker', 'Leaving Leela', 'plumber', 13.25, 80.27);
  const db = await getDb();
  await db.transaction((tx) => ledger(tx, w, 'topup', 200, null));
  await text(w.phone, 'DELETE MY DATA');
  assert.match(bodyText(await lastOut(w.phone)), /wallet balance of ₹200 will be lost/);
  await tap(w.phone, 'delete:yes');
  const rows = await q<any>('select kind, amount, item_key, balance_after, member_id from wallet_ledger where member_ref = $1 order by id', [w.ref]);
  assert.deepEqual(rows.map((r) => [r.kind, r.amount, r.balance_after]), [['topup', 200, 200], ['adjustment', -200, 0]]);
  assert.equal(rows[1].item_key, 'closed_on_deletion');
  assert.equal(rows[0].member_id, null); // the person is gone; the money record stays, by ref only
});

test('the 10x mark stays once reached: a free-tier broker does not drift back to free access', async () => {
  const b2 = await member('broker', 'Sticky Sankar', null, 13.3, 80.3);
  const seeker = await customer('Sticky seeker');
  for (let i = 0; i < 4; i++) {
    const L = (await q<{ id: number }>(`insert into leads (ref, seeker_phone, purpose, area, created_at) values ($1, $2, 'rent', 'Ambattur OT', $3) returning id`, [`ld_s${i}`, seeker, clock.now()]))[0];
    await q("insert into lead_recipients (lead_id, member_id, delivery) values ($1, $2, 'sent')", [L.id, b2.id]);
  }
  await q("insert into billing_notices (member_id, role, delivery, delivered_at, created_at) values ($1, 'broker', 'sent', $2, $2)", [b2.id, new Date(clock.now().getTime() - 31 * 86400_000)]);
  assert.equal(await mode(b2.id), 'blocked'); // free tier for a broker
  await skip(31 * 24 * 60);
  assert.equal(await mode(b2.id), 'blocked'); // still: no leads for 31 days must not mean "free again"
});

test('the monthly report says what was paid; switching a category off makes it free again', async () => {
  const { sendMonthlyReports, monthOf } = await import('../src/reports/monthly.js');
  const charge = (await q<any>("select created_at from wallet_ledger where member_ref = $1 and kind = 'charge' order by id limit 1", [ravi.ref]))[0];
  await sendMonthlyReports(monthOf(new Date(charge.created_at))); // the month Ravi paid in
  assert.ok((await outs(ravi.phone)).some((m) => /This month you paid ₹/.test(bodyText(m))));
  await post('/admin/api/billing/worker/off', {});
  assert.equal(await mode(ravi.id), 'grace');
  const d = await get('/admin/api/billing');
  assert.equal(d.masterSwitch, true);
  assert.ok(d.money.paid_in >= 200 + 119 + 99);
});

test('five wrong passwords lock announcing and charging, even with the right one after that', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await bill('worker', 'announce', `wrong ${i}`)).status, 403);
  assert.equal((await bill('worker', 'announce')).status, 429);
  assert.equal((await q<any>("select status from billing_categories where role = 'worker'"))[0].status, 'off');
});
