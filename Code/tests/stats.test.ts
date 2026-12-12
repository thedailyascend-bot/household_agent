// Stats page: leaderboards per kind of member with a category filter, the broker score (stars from
// the lead check-in, "never contacted me", customers helped), score-ranked leads, and editable weights.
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
const { clock } = await import('../src/clock.js');
const { cancelJobs } = await import('../src/jobs/queue.js');
const { CONSENT_VERSION } = await import('../src/privacy/policy.js');
const { computeScore } = await import('../src/safety/score.js');
const { brokersNear } = await import('../src/property/listings.js');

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
const tap = (phone: string, id: string) => say(phone, { kind: 'choice', id, title: id });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const lastOut = async (phone: string) => (await q<any>("select body from messages where phone = $1 and direction = 'out' order by id desc limit 1", [phone]))[0];

let seq = 0;
async function member(role: 'worker' | 'broker', name: string, lat: number, lng: number, slug?: string) {
  const phone = `9170000${String(++seq).padStart(5, '0')}`;
  const now = clock.now();
  await q(`insert into contacts (phone, ref, channel, display_name, lang, consent_version, consented_at, last_inbound_app_at, last_inbound_real_at, created_at)
           values ($1, $2, 'sim', $3, 'en', $4, $5, $5, $5, $5)`, [phone, `c_s${seq}`, name, CONSENT_VERSION, now]);
  const cat = slug ? (await q<{ id: number }>('select id from categories where slug = $1', [slug]))[0].id : null;
  const m = (await q<{ id: number }>(
    `insert into members (ref, phone, role, status, full_name, category_id, birth_year, location, location_name, created_at, updated_at, verified_at)
     values ($1, $2, $3, 'verified', $4, $5, 1980, st_setsrid(st_makepoint($6, $7), 4326)::geography, 'Ambattur OT', $8, $8, $8) returning id`,
    [`m_s${seq}`, phone, role, name, cat, lng, lat, now]))[0];
  return { phone, id: Number(m.id), name };
}

/** A broker lead already answered: helped by `helped` (with stars), or "never contacted me" for `noContact`. */
async function answeredLead(brokers: number[], o: { helped?: number; stars?: number; noContact?: number[] }) {
  const now = clock.now();
  const l = (await q<{ id: number }>(
    `insert into leads (ref, seeker_phone, purpose, area, created_at, outcome, outcome_at, helped_member_id)
     values ($1, null, 'rent', 'Ambattur OT', $2, $3, $2, $4) returning id`,
    [`ld_s${++seq}`, now, o.helped ? 'found' : 'looking', o.helped ?? null]))[0];
  for (const b of brokers) {
    await q('insert into lead_recipients (lead_id, member_id, delivery, rating, rated_at, no_contact_at) values ($1, $2, $3, $4, $5, $6)',
      [l.id, b, 'sent', b === o.helped ? o.stars ?? null : null, b === o.helped && o.stars ? now : null, o.noContact?.includes(b) ? now : null]);
  }
}

test('broker score: called the customer and customers helped come from the lead check-in', () => {
  const now = clock.now();
  const s = { id: 1, role: 'broker', categoryId: null, matchedJobs: 12, ratings: Array.from({ length: 10 }, () => ({ r: 5, at: now })),
    completed: 0, noShow: 0, problem: 0, delivered: 0, available: 0, medianResponseSec: null, lastActivity: now, minus: 0,
    leads: 12, answered: 10, noContact: 0, helped: 4 };
  const good = computeScore(s, now, { rating: 4, score: 75 });
  assert.deepEqual(good.parts, { rating: 35, reliability: 30, recency: 20, response: 15 });
  const bad = computeScore({ ...s, noContact: 10, helped: 0 }, now, { rating: 4, score: 75 });
  assert.equal(bad.parts.reliability, 0);
  assert.equal(bad.parts.response, 0);
  // Weights decide how much each part can give.
  const w = computeScore(s, now, { rating: 4, score: 75 }, { rating: 10, reliability: 50, recency: 10, response: 30 });
  assert.deepEqual(w.parts, { rating: 10, reliability: 50, recency: 10, response: 30 });
  assert.deepEqual(w.weights, { rating: 10, reliability: 50, recency: 10, response: 30 });
});

test('leaderboard per kind, with a category filter; brokers ranked by stars and the check-in', async () => {
  await member('worker', 'Plumber One', 13.114, 80.155, 'plumber');
  await member('worker', 'Plumber Two', 13.115, 80.156, 'plumber');
  await member('worker', 'Electric One', 13.116, 80.157, 'electrician');
  const all = await get('/admin/api/stats?role=worker');
  assert.equal(all.rows.length, 3);
  assert.ok(all.categories.some((c: any) => c.name === 'Plumber'));
  const plumberId = all.categories.find((c: any) => c.name === 'Plumber').id;
  const plumbers = await get(`/admin/api/stats?role=worker&category=${plumberId}`);
  assert.deepEqual(plumbers.rows.map((r: any) => r.name).sort(), ['Plumber One', 'Plumber Two']);
  assert.deepEqual(plumbers.rows.map((r: any) => r.rank), [1, 2]);
  assert.deepEqual(all.weights, { rating: 35, reliability: 30, recency: 20, response: 15 });
  assert.equal(all.labels.reliability.label, 'Finished jobs');

  const good = await member('broker', 'Good Homes', 13.12, 80.16);
  const poor = await member('broker', 'Slow Realty', 13.12, 80.16);
  for (let i = 0; i < 6; i++) await answeredLead([good.id, poor.id], { helped: good.id, stars: 5, noContact: [poor.id] });
  const b = await get('/admin/api/stats?role=broker');
  assert.deepEqual(b.rows.map((r: any) => r.name), ['Good Homes', 'Slow Realty']);
  const top = b.rows[0];
  assert.deepEqual([top.stars, top.ratings, top.leads, top.answered, top.helped, top.noContact], [5, 6, 6, 6, 6, 0]);
  assert.equal(b.rows[1].noContact, 6);
  assert.deepEqual(b.categories, []);
  assert.equal(b.labels.reliability.label, 'Called the customer');
  assert.equal((await fetch(`${base}/admin/api/stats?role=owner`)).status, 400);
});

test('leads go to the best-scored brokers nearby, not just the nearest', async () => {
  // Three nearer brokers who never call, and one a little farther who helps customers.
  const near = [];
  for (let i = 0; i < 3; i++) near.push(await member('broker', `Near ${i}`, 13.0982, 80.1689));
  const far = await member('broker', 'Far But Good', 13.105, 80.175);
  for (let i = 0; i < 6; i++) await answeredLead([...near.map((n) => n.id), far.id], { helped: far.id, stars: 5, noContact: near.map((n) => n.id) });
  const picked = await brokersNear({ purpose: 'rent', lat: 13.0982, lng: 80.1689, area: 'Ambattur Estate' }, '919999999999');
  assert.equal(picked[0].id, far.id);
  assert.equal(picked.length, 3);
});

test('weights: checked, previewed without saving, saved with a legal log entry, used by the score', async () => {
  assert.equal((await post('/admin/api/stats/weights', { role: 'broker', weights: { rating: 50, reliability: 30, recency: 20, response: 15 } })).status, 400); // 115
  assert.equal((await post('/admin/api/stats/weights', { role: 'broker', weights: { rating: 50.5, reliability: 29.5, recency: 20, response: 0 } })).status, 400);
  const w = { rating: 0, reliability: 0, recency: 100, response: 0 };
  const prev = await (await post('/admin/api/stats/preview', { role: 'broker', weights: w })).json() as any;
  assert.ok(prev.rows.length >= 2);
  assert.ok(prev.rows.every((r: any) => r.oldRank >= 1 && typeof r.oldScore === 'number'));
  assert.ok(prev.rows.every((r: any) => r.parts.rating === 0 && r.parts.recency === 100 || r.isNew));
  assert.deepEqual((await get('/admin/api/stats?role=broker')).weights, { rating: 35, reliability: 30, recency: 20, response: 15 }); // nothing saved
  assert.equal((await post('/admin/api/stats/weights', { role: 'broker', weights: w })).status, 200);
  const after = await get('/admin/api/stats?role=broker');
  assert.deepEqual(after.weights, w);
  assert.deepEqual(after.defaults, { rating: 35, reliability: 30, recency: 20, response: 15 });
  assert.deepEqual((await get('/admin/api/stats?role=worker')).weights, { rating: 35, reliability: 30, recency: 20, response: 15 }); // other kinds unchanged
  const log = (await q<any>("select data from audit_log where action = 'admin.score_weights_changed'"))[0];
  assert.ok(log);
  assert.deepEqual(log.data.after, w);
  // Back to the defaults.
  assert.equal((await post('/admin/api/stats/weights', { role: 'broker', weights: after.defaults })).status, 200);
});

test('the customer rates the broker who helped (once); the stars count for that broker', async () => {
  const br = await member('broker', 'Star Homes', 13.0982, 80.1689);
  const s = (await (await post('/sim/api/phones', { name: 'Rater' })).json()).phone;
  await say(s, { kind: 'text', text: 'hi' });
  await tap(s, 'consent:yes:en');
  const l = (await q<{ id: number }>(`insert into leads (ref, seeker_phone, purpose, area, created_at) values ('ld_rate', $1, 'rent', 'Ambattur', $2) returning id`, [s, clock.now()]))[0];
  await q("insert into lead_recipients (lead_id, member_id, delivery) values ($1, $2, 'sent')", [l.id, br.id]);
  await tap(s, `lf:found:${l.id}`);
  await tap(s, `lf:helped:${l.id}:${br.id}`);
  const ask = (await lastOut(s)).body;
  assert.match(ask.text, /How many stars for Star Homes/);
  assert.deepEqual(ask.sections[0].rows.map((r: any) => r.id), [5, 4, 3, 2, 1].map((n) => `lf:rate:${l.id}:${n}`));
  await tap(s, `lf:rate:${l.id}:4`);
  assert.match((await lastOut(s)).body.text, /Glad you found a place/);
  await tap(s, `lf:rate:${l.id}:1`); // only once
  assert.match((await lastOut(s)).body.text, /already have an answer/);
  assert.equal((await q<any>('select rating from lead_recipients where lead_id = $1', [l.id]))[0].rating, 4);
  const row = (await get('/admin/api/stats?role=broker')).rows.find((r: any) => r.name === 'Star Homes');
  assert.deepEqual([row.stars, row.ratings, row.helped], [4, 1, 1]);
});
