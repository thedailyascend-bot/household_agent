// Phase 6 tests: score (the PDF's own claims), 24 h follow-up + ratings, reports by level, strikes,
// suspension and return as New, critical review, appeals, silent signals, block after deletion.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on', AGENT_WHATSAPP_NUMBER: '',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '',
});

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { clock } = await import('../src/clock.js');
const { cancelJobs } = await import('../src/jobs/queue.js');
const { computeScore, breakdownOf } = await import('../src/safety/score.js');
const { CONSENT_VERSION } = await import('../src/privacy/policy.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  await cancelJobs('privacy.retention'); await cancelJobs('reports.monthly'); await cancelJobs('billing.daily'); // tested in phase7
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
const bodyText = (m: any) => JSON.stringify(m?.body ?? null);
const DAY = 86400_000;

// ---------------------------------------------------------------- the score, as a pure function
const stats = (over: Partial<Parameters<typeof computeScore>[0]> = {}) => ({
  id: 1, role: 'worker', categoryId: 1, matchedJobs: 0, ratings: [], completed: 0, noShow: 0, problem: 0,
  delivered: 0, available: 0, medianResponseSec: null, lastActivity: clock.now(), minus: 0, ...over,
});

test('score: one 5-star rating does not outrank forty ratings averaging 4.8 (PDF p5)', () => {
  const now = clock.now();
  const forty = [...Array(32).fill(5), ...Array(8).fill(4)].map((r, i) => ({ r, at: new Date(now.getTime() - i * DAY) }));
  const veteran = stats({ matchedJobs: 40, ratings: forty, completed: 40, delivered: 50, available: 45, medianResponseSec: 50 });
  const prior = { rating: 4.8, score: computeScore(veteran, now, { rating: 4.8, score: 75 }).own };
  const b = computeScore(veteran, now, prior);
  const a = computeScore(stats({ matchedJobs: 1, ratings: [{ r: 5, at: now }], completed: 1, delivered: 1, available: 1, medianResponseSec: 30 }), now, prior);
  assert.ok(a.total <= b.total, `one 5★ (${a.total}) outranked forty 4.8s (${b.total})`);
  assert.equal(a.isNew, true);
  assert.equal(a.averageStars, null); // no star figure for a new member
});

test('score: a new member starts at the category average, not zero', () => {
  const b = computeScore(stats({ matchedJobs: 0 }), clock.now(), { rating: 4.5, score: 81 });
  assert.equal(b.total, 81);
});

test('score: the first two low ratings count at half weight; a third counts in full', () => {
  const now = clock.now();
  const r = (xs: number[]) => xs.map((x, i) => ({ r: x, at: new Date(now.getTime() - (xs.length - i) * 1000) }));
  const two = computeScore(stats({ matchedJobs: 10, ratings: r([1, 1, 5, 5, 5, 5, 5, 5, 5, 5]) }), now, { rating: 4, score: 75 });
  const avg2 = (0.5 * 1 + 0.5 * 1 + 8 * 5) / 9; // half weight each
  assert.equal(two.parts.rating, +(35 * (avg2 - 1) / 4).toFixed(1));
  const three = computeScore(stats({ matchedJobs: 11, ratings: r([1, 1, 1, 5, 5, 5, 5, 5, 5, 5, 5]) }), now, { rating: 4, score: 75 });
  const avg3 = (0.5 + 0.5 + 1 + 8 * 5) / 10;
  assert.equal(three.parts.rating, +(35 * (avg3 - 1) / 4).toFixed(1));
});

test('score: after 60 days inactive the score slowly falls, and recovers on return', () => {
  const now = clock.now();
  const at = (days: number) => computeScore(stats({ matchedJobs: 20, lastActivity: new Date(now.getTime() - days * DAY) }), now, { rating: 4, score: 75 }).parts.recency;
  assert.equal(at(10), 20);
  assert.equal(at(60), 20);
  assert.equal(at(120), 10);
  assert.equal(at(200), 0);
  assert.equal(at(0), 20); // back again: full
});

test('score: no-shows hurt reliability hardest; confirmed reports are subtracted directly', () => {
  const now = clock.now();
  const good = computeScore(stats({ matchedJobs: 20, completed: 10 }), now, { rating: 4, score: 75 });
  const problem = computeScore(stats({ matchedJobs: 20, completed: 9, problem: 1 }), now, { rating: 4, score: 75 });
  const noShow = computeScore(stats({ matchedJobs: 20, completed: 9, noShow: 1 }), now, { rating: 4, score: 75 });
  assert.ok(noShow.parts.reliability < problem.parts.reliability && problem.parts.reliability < good.parts.reliability);
  const minus = computeScore(stats({ matchedJobs: 20, completed: 10, minus: 7 }), now, { rating: 4, score: 75 });
  assert.equal(+(good.total - minus.total).toFixed(1), 7);
});

// ---------------------------------------------------------------- live flows
let seq = 0;
async function worker(name: string, lat = 13.115, lng = 80.1555, slug = 'plumber') {
  const phone = `9150000${String(++seq).padStart(5, '0')}`;
  const now = clock.now();
  await q(`insert into contacts (phone, ref, channel, display_name, lang, consent_version, consented_at, last_inbound_app_at, last_inbound_real_at, created_at)
           values ($1, $2, 'sim', $3, 'en', $4, $5, $5, $5, $5)`, [phone, `c_x${seq}`, name, CONSENT_VERSION, now]);
  const m = (await q<{ id: number; ref: string }>(
    `insert into members (ref, phone, role, status, full_name, birth_year, category_id, location, created_at, updated_at, verified_at)
     values ($1, $2, 'worker', 'verified', $3, 1985, (select id from categories where slug = $4), st_setsrid(st_makepoint($5, $6), 4326)::geography, $7, $7, $7) returning id, ref`,
    [`m_x${seq}`, phone, name, slug, lng, lat, now]))[0];
  return { phone, id: Number(m.id), ref: m.ref, name };
}
async function customer(name: string) {
  const phone = (await (await post('/sim/api/phones', { name })).json()).phone;
  await text(phone, 'hi');
  await tap(phone, 'consent:yes:en');
  return phone;
}
/** A finished match between a customer and a member (made directly; matching is tested in phase3). */
async function matched(seeker: string, memberId: number, slug = 'plumber') {
  const now = clock.now();
  return Number((await q<{ id: number }>(
    `insert into requests (ref, module, seeker_phone, category_id, description, urgency, location, status, assigned_member_id, assigned_at, created_at, updated_at)
     values ($1, 'service', $2, (select id from categories where slug = $3), 'pipe leak', 'now', st_setsrid(st_makepoint(80.155, 13.115), 4326)::geography,
             'assigned', $4, $5, $5, $5) returning id`, [`r_m${++seq}`, seeker, slug, memberId, now]))[0].id);
}
const memberRow = async (id: number) => (await q<any>('select * from members where id = $1', [id]))[0];

test('24 h follow-up: "Went well" -> stars, once, only by the matched customer', async () => {
  const w = await worker('Ravi Kumar');
  const c = await customer('Anitha');
  await text(c, 'pipe leak now in Ambattur OT');
  const r = (await q<any>('select * from requests where seeker_phone = $1', [c]))[0];
  const [a] = await q<any>('select id from alerts where request_id = $1', [r.id]);
  await tap(w.phone, `job:avail:${a.id}`);
  await tap(c, `job:pick:${a.id}`);
  assert.match(bodyText(await lastOut(c)), /Report a problem/); // the always-available report button
  await skip(24 * 60 + 1);
  const ask = await lastOut(c);
  assert.match(bodyText(ask), /How did it go with Ravi Kumar/);
  const stranger = await customer('Stranger');
  await tap(stranger, `fu:ok:${r.id}`);
  assert.equal((await q<any>('select outcome from requests where id = $1', [r.id]))[0].outcome, null);
  await tap(c, `fu:ok:${r.id}`);
  assert.match(bodyText(await lastOut(c)), /How many stars for Ravi Kumar/);
  await tap(c, `fu:rate:${r.id}:5`);
  await tap(c, `fu:rate:${r.id}:1`); // second answer ignored
  const after = (await q<any>('select outcome, rating from requests where id = $1', [r.id]))[0];
  assert.deepEqual([after.outcome, after.rating], ['completed', 5]);
  assert.equal((await breakdownOf(w.id))?.isNew, true);
});

test('"Send follow-up now" asks "How did it go?" at once, without moving the clock', async () => {
  const w = await worker('Demo Dinesh');
  const c = await customer('Demo customer');
  await text(c, 'pipe leak now in Ambattur OT');
  const r = (await q<any>('select * from requests where seeker_phone = $1 order by id desc', [c]))[0];
  const [a] = await q<any>('select id from alerts where request_id = $1', [r.id]);
  await tap(w.phone, `job:avail:${a.id}`);
  await tap(c, `job:pick:${a.id}`);
  const d = await get(`/admin/api/requests/${r.id}`);
  assert.equal(d.followupPending, true);
  assert.equal(d.request.seeker_channel, 'sim'); // the dashboard asks first only for real WhatsApp customers
  const offset = clock.offsetMs();
  assert.equal((await post(`/admin/api/requests/${r.id}/followup-now`)).status, 200);
  assert.equal(clock.offsetMs(), offset); // the clock did not move
  assert.match(bodyText(await lastOut(c)), /How did it go with Demo Dinesh/);
  assert.equal((await get(`/admin/api/requests/${r.id}`)).followupPending, false);
  assert.equal((await post(`/admin/api/requests/${r.id}/followup-now`)).status, 409); // only once
  await tap(c, `fu:ok:${r.id}`);
  assert.match(bodyText(await lastOut(c)), /fu:rate:/); // the star list
  await tap(c, `fu:rate:${r.id}:5`);
  assert.equal((await q<any>('select rating from requests where id = $1', [r.id]))[0].rating, 5);
  assert.equal((await q<any>("select count(*)::int as n from audit_log where action = 'admin.followup_sent_now' and subject_ref = $1", [r.ref]))[0].n, 1);
  // A request that is not matched has nothing to send.
  const c2 = await customer('Not matched yet');
  await text(c2, 'pipe leak now in Ambattur OT');
  const r2 = (await q<any>('select id from requests where seeker_phone = $1', [c2]))[0];
  assert.equal((await post(`/admin/api/requests/${r2.id}/followup-now`)).status, 409);
});

test('minor report: warning + 2 points; one report per request; nothing in the legal log but codes', async () => {
  const w = await worker('Minor Mani');
  const c = await customer('Kala');
  const rid = await matched(c, w.id);
  await tap(c, `rep:${rid}:start`);
  assert.match(bodyText(await lastOut(c)), /What went wrong/);
  await tap(c, `rep:${rid}:late`);
  assert.match(bodyText(await lastOut(c)), /recorded it/);
  assert.match(bodyText(await lastOut(w.phone)), /This is a warning and costs 2 points/);
  await tap(c, `rep:${rid}:rude`);
  assert.match(bodyText(await lastOut(c)), /already reported/);
  const rep = await q<any>('select level, status, points from reports where member_id = $1', [w.id]);
  assert.deepEqual(rep.map((x) => [x.level, x.status, x.points]), [['minor', 'confirmed', 2]]);
  assert.equal((await breakdownOf(w.id))?.minus, 2);
});

test('3 strikes from 2+ customers in 90 days: paused 30 days, then back as New; one more strike does not re-pause', async () => {
  const w = await worker('Strike Suresh');
  for (const name of ['C1', 'C2', 'C3']) {
    const c = await customer(name);
    await tap(c, `rep:${await matched(c, w.id)}:overcharged`);
  }
  let m = await memberRow(w.id);
  assert.equal(m.status, 'suspended');
  assert.equal(m.suspension_reason, 'three_strikes');
  assert.match(bodyText(await lastOut(w.phone)), /Your account is paused: 3 strikes/);
  assert.deepEqual((await q<any>('select status from strikes where member_id = $1', [w.id])).map((s) => s.status), ['spent', 'spent', 'spent']);
  await skip(30 * 24 * 60 + 5);
  m = await memberRow(w.id);
  assert.equal(m.status, 'verified');
  assert.ok(m.new_since, 'returns as New');
  assert.match(bodyText(await lastOut(w.phone)), /back as a NEW/);
  const c4 = await customer('C4');
  await tap(c4, `rep:${await matched(c4, w.id)}:unfinished`);
  assert.equal((await memberRow(w.id)).status, 'verified'); // spent strikes never count again
});

test('3 strikes all from ONE customer: no pause; a person decides (signal)', async () => {
  const w = await worker('Target Tamil');
  const c = await customer('Same customer');
  for (let i = 0; i < 3; i++) await tap(c, `rep:${await matched(c, w.id)}:unfinished`);
  assert.equal((await memberRow(w.id)).status, 'verified');
  assert.equal((await q("select 1 from signals where member_id = $1 and kind = 'single_reporter_strikes'", [w.id])).length, 1);
});

test('critical: paused at once, even mid-request; nothing decides it automatically; dismiss restores in full', async () => {
  const w = await worker('Critical Chandran', 13.1144, 80.1549);
  // A request is out and the worker has an alert they have not answered yet.
  const other = await customer('Waiting customer');
  await text(other, 'pipe leak now in Ambattur OT');
  const req = (await q<any>('select * from requests where seeker_phone = $1', [other]))[0];
  const alert = (await q<any>('select id from alerts where request_id = $1 and member_id = $2', [req.id, w.id]))[0];
  assert.ok(alert, 'worker was alerted');
  const c = await customer('Victim');
  await tap(c, `rep:${await matched(c, w.id)}:harassment`);
  assert.match(bodyText(await lastOut(c)), /call 112/);
  const m = await memberRow(w.id);
  assert.deepEqual([m.status, m.suspension_reason, m.suspended_until], ['suspended', 'critical_report', null]);
  await tap(w.phone, `job:avail:${alert.id}`); // too late: paused
  assert.match(bodyText(await lastOut(w.phone)), /no longer open/);
  assert.notEqual((await q<any>('select status from requests where id = $1', [req.id]))[0].status, 'assigned');
  const open = (await get('/admin/api/safety')).open.find((r: any) => r.member_id === w.id);
  assert.equal(open.level, 'critical');
  await skip(25 * 60);
  assert.equal((await memberRow(w.id)).status, 'suspended'); // 24 h passes: still a person's decision
  assert.equal((await get('/admin/api/overview')).reviews.overdue_reports >= 1, true);
  assert.equal((await post(`/admin/api/safety/reports/${open.id}/dismiss`, { note: 'Customer withdrew; wrong person' })).status, 200);
  const back = await memberRow(w.id);
  assert.equal(back.status, 'verified');
  assert.equal(back.new_since, null); // full restore, not "returns as New"
  assert.match(bodyText(await lastOut(w.phone)), /Customer withdrew; wrong person/);
  await text(other, 'CANCEL');
});

test('no-show: first is minor, a repeat within 90 days is major; each raises a signal', async () => {
  const w = await worker('Noshow Naren');
  for (const name of ['N1', 'N2']) {
    const c = await customer(name);
    const rid = await matched(c, w.id);
    await q('update requests set followup_sent_at = $2 where id = $1', [rid, clock.now()]);
    await tap(c, `fu:noshow:${rid}`);
  }
  const rep = await q<any>('select level from reports where member_id = $1 order by id', [w.id]);
  assert.deepEqual(rep.map((x) => x.level), ['minor', 'major']);
  assert.equal((await q("select 1 from signals where member_id = $1 and kind = 'no_show'", [w.id])).length, 2);
  assert.equal((await q("select 1 from strikes where member_id = $1 and status = 'active'", [w.id])).length, 1);
});

test('appeal: one tap (or APPEAL), a note, a person answers with a reason; granting removes the strike', async () => {
  const w = await worker('Appeal Arun');
  const c = await customer('Complainer');
  await tap(c, `rep:${await matched(c, w.id)}:overcharged`);
  await tap(w.phone, 'appeal:start');
  assert.match(bodyText(await lastOut(w.phone)), /within 48 hours/);
  await text(w.phone, 'I charged the agreed price, I have the bill');
  await text(w.phone, 'APPEAL');
  assert.match(bodyText(await lastOut(w.phone)), /already with our team/);
  const a = (await get('/admin/api/safety')).appeals.find((x: any) => x.member_id === w.id);
  assert.equal(a.note, 'I charged the agreed price, I have the bill');
  assert.equal((await post(`/admin/api/safety/appeals/${a.id}`, { grant: true, reason: '' })).status, 400); // a reason is required
  assert.equal((await post(`/admin/api/safety/appeals/${a.id}`, { grant: true, reason: 'Bill matches the quote' })).status, 200);
  assert.equal((await q("select 1 from strikes where member_id = $1 and status = 'active'", [w.id])).length, 0);
  assert.match(bodyText(await lastOut(w.phone)), /appeal was accepted.*Bill matches the quote/);
  const audit = JSON.stringify(await q('select * from audit_log'));
  assert.ok(!audit.includes('Bill matches the quote') && !audit.includes('agreed price'), 'free text in the legal log');
});

test('granting an OLD warning appeal never lifts a LATER critical pause', async () => {
  const w = await worker('Layered Logan');
  const c1 = await customer('Warning customer');
  await tap(c1, `rep:${await matched(c1, w.id)}:late`);
  await tap(w.phone, 'appeal:start');           // appeal against the warning
  await text(w.phone, '-');
  const c2 = await customer('Critical customer');
  await tap(c2, `rep:${await matched(c2, w.id)}:theft`);
  assert.equal((await memberRow(w.id)).status, 'suspended');
  const a = (await get('/admin/api/safety')).appeals.find((x: any) => x.member_id === w.id && x.status === 'open');
  assert.equal(a.kind, 'report');
  await post(`/admin/api/safety/appeals/${a.id}`, { grant: true, reason: 'Traffic jam, fine' });
  const m = await memberRow(w.id);
  assert.equal(m.status, 'suspended');             // the critical pause stands
  assert.equal(m.suspension_reason, 'critical_report');
  assert.equal((await q<any>("select status from reports where member_id = $1 and reason = 'late'", [w.id]))[0].status, 'dismissed');
});

test('a critical pause covers every role on that number, and is lifted together', async () => {
  const w = await worker('Two Roles Raj');
  const shop = Number((await q<{ id: number }>(
    `insert into members (ref, phone, role, status, full_name, business_name, birth_year, category_id, location, created_at, updated_at, verified_at)
     values ('m_shop2', $1, 'shop', 'verified', 'Two Roles Raj', 'Raj Hardware', 1985, (select id from categories where slug = 'hardware'),
             st_setsrid(st_makepoint(80.155, 13.115), 4326)::geography, $2, $2, $2) returning id`, [w.phone, clock.now()]))[0].id);
  const c = await customer('Victim two');
  await tap(c, `rep:${await matched(c, w.id)}:fraud`);
  assert.equal((await memberRow(shop)).status, 'suspended');
  const open = (await get('/admin/api/safety')).open.find((r: any) => r.member_id === w.id);
  await post(`/admin/api/safety/reports/${open.id}/dismiss`, { note: 'Not him' });
  assert.equal((await memberRow(w.id)).status, 'verified');
  assert.equal((await memberRow(shop)).status, 'verified');
});

test('after a report there is no follow-up; stale taps get a reply; "rude" still counts as a finished job', async () => {
  const w = await worker('Rude Ramesh');
  const c = await customer('Polite customer');
  const rid = await matched(c, w.id);
  await q("insert into jobs (type, key, run_at, payload, created_at) values ('request.followup', 'k_fu', $1, $2, $1)", [clock.now(), JSON.stringify({ requestId: rid })]);
  await tap(c, `rep:${rid}:rude`);
  assert.equal((await q<any>('select outcome from requests where id = $1', [rid]))[0].outcome, 'completed');
  const before = (await outs(c)).length;
  await skip(1);
  assert.equal((await outs(c)).length, before); // no "How did it go?" after a report
  await tap(c, `fu:ok:${rid}`);
  assert.match(bodyText(await lastOut(c)), /already have an answer/);
});

test('customers see stars only for established members', async () => {
  const w = await worker('Star Selvi', 13.1149, 80.1551, 'electrician');
  const past = await customer('Past buyer');
  for (let i = 0; i < 10; i++) {
    const rid = await matched(past, w.id, 'electrician');
    await q("update requests set outcome = 'completed', rating = $2, rated_at = $3 where id = $1", [rid, i % 2 ? 5 : 4, clock.now()]);
  }
  const c = await customer('Fan customer');
  await text(c, 'fan not working now in Ambattur OT');
  const r = (await q<any>('select * from requests where seeker_phone = $1', [c]))[0];
  const a = (await q<any>('select id from alerts where request_id = $1 and member_id = $2', [r.id, w.id]))[0];
  await tap(w.phone, `job:avail:${a.id}`);
  assert.match(bodyText(await lastOut(c)), /ID Verified · 4\.5 ★ · 10 jobs/);
  await text(c, 'CANCEL');
});

test('a paused member who deletes their data cannot re-register clean (hash only kept)', async () => {
  const w = await worker('Deleter Dev');
  const c = await customer('Reporter');
  await tap(c, `rep:${await matched(c, w.id)}:theft`);
  assert.equal((await memberRow(w.id)).status, 'suspended');
  await text(w.phone, 'DELETE MY DATA');
  await tap(w.phone, 'delete:yes');
  assert.equal((await q('select 1 from members where id = $1', [w.id])).length, 0);
  const blocks = await q<any>('select * from blocked_numbers');
  assert.equal(blocks.length, 1);
  assert.ok(!JSON.stringify(blocks).includes(w.phone), 'the number itself must not be stored');
  // The same number comes back and tries to join again.
  await post('/sim/api/phones', { name: 'Dev again', phone: w.phone });
  await text(w.phone, 'hi');
  await tap(w.phone, 'consent:yes:en');
  await tap(w.phone, 'menu:register');
  await tap(w.phone, 'reg:role:worker');
  assert.match(bodyText(await lastOut(w.phone)), /cannot join until/);
});

test('silent signal: the customer searches again within an hour of a match', async () => {
  const w = await worker('Signal Siva');
  const c = await customer('Searcher');
  await matched(c, w.id);
  await text(c, 'pipe leak now in Ambattur OT');
  assert.equal((await q("select 1 from signals where member_id = $1 and kind = 're_search'", [w.id])).length, 1);
  await text(c, 'CANCEL');
});

test('the real score now ranks alerts: a well-rated member is asked before a badly rated one nearer by', async () => {
  const good = await worker('Good Ganesh', 13.13, 80.17, 'painter');   // ~2.4 km away
  const bad = await worker('Bad Bala', 13.1146, 80.1550, 'painter');    // ~100 m away
  const past = await customer('Past customer');
  for (const [m, stars] of [[good, 5], [bad, 1]] as const) {
    for (let i = 0; i < 12; i++) {
      const rid = await matched(past, m.id, 'painter');
      await q("update requests set outcome = 'completed', rating = $2, rated_at = $3 where id = $1", [rid, stars, clock.now()]);
    }
  }
  assert.equal((await breakdownOf(good.id))?.isNew, false);
  assert.ok((await breakdownOf(good.id))!.total > (await breakdownOf(bad.id))!.total);
  const seeker = await customer('Painter customer');
  await text(seeker, 'need painter today in Ambattur OT');
  const r = (await q<any>('select * from requests where seeker_phone = $1', [seeker]))[0];
  const al = await q<any>('select member_id, rank_score from alerts where request_id = $1 order by rank_score desc', [r.id]);
  assert.equal(Number(al[0].member_id), good.id);
  assert.ok(Number(al[0].rank_score) > Number(al.find((x) => Number(x.member_id) === bad.id).rank_score));
  await text(seeker, 'CANCEL');
});

test('dashboard: member page shows the score; safety page lists reports, appeals and signals', async () => {
  const any = (await q<any>("select id from members where status = 'verified' limit 1"))[0];
  const d = await get(`/admin/api/members/${any.id}`);
  assert.ok(d.score && typeof d.score.total === 'number');
  assert.ok(Array.isArray(d.safety.strikes));
  const s = await get('/admin/api/safety');
  assert.ok(s.recent.length >= 5 && s.signals.length >= 1);
  const settings = await get('/admin/api/settings');
  assert.equal(settings.safety.rules.strikesToSuspend, 3);
});

test('appeal talk: the team asks for more, the answer comes back; deny tells the consequence at once', async () => {
  const w = await worker('Talking Tamil');
  const c = await customer('No-show customer');
  const rid = await matched(c, w.id);
  await q('update requests set followup_sent_at = $2 where id = $1', [rid, clock.now()]);
  await tap(c, `fu:noshow:${rid}`);
  await tap(w.phone, 'appeal:start');
  await text(w.phone, 'my phone had a problem, i could not answer');
  let a = (await get('/admin/api/safety')).appeals.find((x: any) => x.member_id === w.id && x.status === 'open');
  assert.equal((await post(`/admin/api/safety/appeals/${a.id}/ask`, { question: '' })).status, 400);
  assert.equal((await post(`/admin/api/safety/appeals/${a.id}/ask`, { question: 'Then why did you tap Available?' })).status, 200);
  const asked = await lastOut(w.phone);
  assert.match(bodyText(asked), /our team asks: Then why did you tap Available\?/);
  await text(w.phone, 'it was a mistake, i tapped it by accident'); // their next message is the answer
  assert.match(bodyText(await lastOut(w.phone)), /Your answer is with the person reviewing your appeal/);
  a = (await get('/admin/api/safety')).appeals.find((x: any) => x.id === a.id);
  assert.equal(a.waiting_member, false);
  assert.deepEqual(a.messages.map((m: any) => [m.sender, m.body]), [['team', 'Then why did you tap Available?'], ['member', 'it was a mistake, i tapped it by accident']]);
  assert.equal((await post(`/admin/api/safety/appeals/${a.id}`, { decision: 'deny', reason: 'Tap Available only when you can go' })).status, 200);
  assert.match(bodyText(await lastOut(w.phone)), /appeal was not accepted\. The warning stays: 2 points off your score\..*Tap Available only when you can go/);
  const audit = JSON.stringify(await q('select * from audit_log'));
  assert.ok(!audit.includes('tapped it by accident') && !audit.includes('why did you tap'), 'free text in the legal log');
});

test('grant with warning: reversed, and the reason goes as a warning', async () => {
  const w = await worker('Warned Wasim');
  const c = await customer('Overcharge customer');
  await tap(c, `rep:${await matched(c, w.id)}:overcharged`);
  await tap(w.phone, 'appeal:start');
  await text(w.phone, '-');
  const a = (await get('/admin/api/safety')).appeals.find((x: any) => x.member_id === w.id && x.status === 'open');
  await post(`/admin/api/safety/appeals/${a.id}`, { decision: 'grant_warning', reason: 'Agree the price before starting next time' });
  assert.equal((await q("select 1 from strikes where member_id = $1 and status = 'active'", [w.id])).length, 0);
  assert.match(bodyText(await lastOut(w.phone)), /appeal was accepted and the report is removed\. Please take note of this warning.*Agree the price before starting/);
  assert.equal((await q('select with_warning from appeals where id = $1', [a.id]))[0].with_warning, true);
});
