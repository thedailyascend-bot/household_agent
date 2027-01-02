// A property search with no exact match sends the closest options instead of "nothing found":
// one bedroom more or fewer, up to 25% over budget, a house for a flat, or a little further away;
// each says how it differs. "No listing" only when nothing is close. Rent and sale never mix.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on', RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', AGENT_WHATSAPP_NUMBER: '', PUBLIC_SITE_URL: '',
});

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { cancelJobs } = await import('../src/jobs/queue.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
const OT = { lat: 13.1143, lng: 80.1548 };      // Ambattur OT
const FAR = { lat: 13.1720, lng: 80.1548 };     // about 6.4 km north: outside 5 km, inside 8 km
const TOO_FAR = { lat: 13.2100, lng: 80.1548 }; // about 10.6 km

const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const say = (phone: string, body: unknown) => post(`/sim/api/phones/${phone}/inbound`, body);
const text = (phone: string, t: string) => say(phone, { kind: 'text', text: t });
const tap = (phone: string, id: string) => say(phone, { kind: 'choice', id, title: id });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const lastOut = async (phone: string) => (await q<any>("select body from messages where phone = $1 and direction = 'out' order by id desc limit 1", [phone]))[0];
const ids = (m: any) => (m.body.buttons ?? []).map((b: any) => b.id);
const ready = async (body: unknown) => (await (await post('/sim/api/phones', body)).json()).phone as string;

async function list(phone: string, o: { purpose: 'rent' | 'sale'; type: 'flat' | 'house'; bhk: number; price: string; at: { lat: number; lng: number } }) {
  await tap(phone, 'prop:go:list');
  await tap(phone, `prop:lp:${o.purpose}`);
  await tap(phone, `prop:t:${o.type}`);
  await tap(phone, `prop:b:${o.bhk}`);
  await text(phone, o.price);
  await text(phone, '900');
  await say(phone, { kind: 'location', ...o.at, name: 'Home', address: 'Ambattur' });
  await tap(phone, 'prop:ph:done');
  await text(phone, '-');
  await tap(phone, 'prop:publish');
  const l = (await q<any>('select l.property_id from listings l join members m on m.id = l.member_id where m.phone = $1 order by l.id desc limit 1', [phone]))[0];
  assert.ok(l, 'listing published');
}

async function search(name: string, o: { purpose: 'rent' | 'sale'; type: 'flat' | 'house'; bhk: number; budget: string }) {
  const s = await ready({ name });
  await text(s, 'hi');
  await tap(s, 'consent:yes:en');
  await tap(s, `prop:go:${o.purpose}`);
  await tap(s, `prop:t:${o.type}`);
  await tap(s, `prop:b:${o.bhk}`);
  await text(s, o.budget);
  await text(s, 'Ambattur OT');
  return s;
}

before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  await cancelJobs('privacy.retention'); await cancelJobs('reports.monthly'); await cancelJobs('billing.daily');
  // Nothing here is a 2 BHK flat for rent at ₹10,000 or less within 5 km of Ambattur OT.
  const b1 = await ready({ name: 'Broker One', as: 'broker', place: 'Ambattur OT', business: 'One Realty' });
  await list(b1, { purpose: 'rent', type: 'flat', bhk: 2, price: '12000', at: OT });      // ₹2,000 over budget (within 25%)
  await list(b1, { purpose: 'rent', type: 'flat', bhk: 1, price: '9000', at: OT });       // 1 BHK
  await list(b1, { purpose: 'rent', type: 'house', bhk: 2, price: '10000', at: OT });     // a house
  const b2 = await ready({ name: 'Broker Two', as: 'broker', place: 'Ambattur OT', business: 'Two Realty' });
  await list(b2, { purpose: 'rent', type: 'flat', bhk: 2, price: '9500', at: FAR });      // a little further away
  await list(b2, { purpose: 'rent', type: 'flat', bhk: 4, price: '9000', at: OT });       // 2 bedrooms more: not close
  await list(b2, { purpose: 'rent', type: 'flat', bhk: 2, price: '20000', at: OT });      // double the budget: not close
  const b3 = await ready({ name: 'Broker Three', as: 'broker', place: 'Ambattur OT', business: 'Three Realty' });
  await list(b3, { purpose: 'rent', type: 'house', bhk: 1, price: '12000', at: OT });     // 3 differences: not close
  await list(b3, { purpose: 'rent', type: 'flat', bhk: 2, price: '9000', at: TOO_FAR });  // over 8 km: not close
  await list(b3, { purpose: 'sale', type: 'flat', bhk: 2, price: '10000', at: OT });      // for sale: never in a rent search
});
after(async () => { await app.stop(); });

test('no exact match: the closest options, each saying how it differs, then More options for the rest', async () => {
  const s = await search('Kavya', { purpose: 'rent', type: 'flat', bhk: 2, budget: '10000' });
  const first = (await lastOut(s)).body;
  assert.match(first.text, /^No exact match near Ambattur OT yet\. 3 close options:\n\n/);
  assert.match(first.text, /1\. 2 BHK Flat · for rent · ₹12,000 \/ month · \d+ m\n\(₹2,000 \/ month above your budget\)\nNearby: [^\n]+\nhttp:\/\/localhost:\d+\/h\/[\w-]{24}/);
  assert.match(first.text, /1 BHK Flat · for rent · ₹9,000 \/ month · \d+ m\n\(1 BHK, you asked for 2 BHK\)\nNearby: [^\n]+\nhttp/);
  assert.match(first.text, /2 BHK House · for rent · ₹10,000 \/ month · \d+ m\n\(House, you asked for Flat\)\nNearby: [^\n]+\nhttp/);
  assert.deepEqual(ids({ body: first }), ['prop:more', 'prop:area', 'act:yes:property_alert:']);
  await tap(s, 'prop:more');
  const second = (await lastOut(s)).body;
  assert.match(second.text, /^1 more option near Ambattur OT:\n\n1\. 2 BHK Flat · for rent · ₹9,500 \/ month · 6\.\d km\n\(in [^)]*, a little further away\)\n(Nearby: [^\n]+\n)?http/);
  assert.deepEqual(ids({ body: second }), ['prop:area', 'act:yes:property_alert:'], 'nothing else is close');
  const all = first.text + second.text;
  for (const not of ['4 BHK', '₹20,000', '₹9,000 / month · 10', 'for sale', '1 BHK House']) assert.ok(!all.includes(not), `${not} is not a close option`);
  // Still noted as demand: nothing matched exactly
  const demand = await q("select count(*)::int as n from demand_log where module = 'property' and reason = 'no_listing'");
  assert.ok(demand[0].n >= 1);
});

test('exact matches come first with no note; close options follow with theirs', async () => {
  const s = await search('Arun', { purpose: 'rent', type: 'flat', bhk: 2, budget: '12000' });
  const msg = (await lastOut(s)).body.text;
  assert.match(msg, /^3 verified options near Ambattur OT:\n\n1\. 2 BHK Flat · for rent · ₹12,000 \/ month · \d+ m\nNearby: [^\n]+\nhttp/);
  assert.match(msg, /\n2\. .*\n\(.*\)\nNearby: [^\n]+\nhttp/, 'the second is a close option with its note');
});

test('nothing close: the 1 or 2 most like it in the neighbourhood, each saying how it differs', async () => {
  const s = await search('Meera', { purpose: 'sale', type: 'house', bhk: 3, budget: '5000' });
  const m = (await lastOut(s)).body;
  assert.match(m.text, /^No exact match near Ambattur OT yet\. 1 close option:/);
  assert.match(m.text, /2 BHK Flat · for sale · .*\n\(2 BHK, you asked for 3 BHK; Flat, you asked for House; .* above your budget\)/);
  assert.ok(!m.text.includes('for rent'), 'rent and sale never mix');
  assert.deepEqual(ids({ body: m }), ['prop:area', 'act:yes:property_alert:']);
});

test('nothing at all in the neighbourhood: "no listing" as before', async () => {
  const s = await ready({ name: 'Far Away' });
  await text(s, 'hi'); await tap(s, 'consent:yes:en');
  await tap(s, 'prop:go:sale'); await tap(s, 'prop:t:flat'); await tap(s, 'prop:b:2'); await text(s, '50 lakh');
  await say(s, { kind: 'location', lat: 12.9249, lng: 80.1000, name: 'Tambaram' }); // about 21 km south
  const m = (await lastOut(s)).body;
  assert.match(m.text, /^No listing matches yet near/);
  assert.deepEqual(ids({ body: m }), ['act:yes:property_alert:', 'prop:area', 'nav:menu']);
});

test('a follow-up in words changes the last search and shows results at once: no questions', async () => {
  const s = await search('Follow-up Farah', { purpose: 'rent', type: 'flat', bhk: 2, budget: '10000' });
  assert.match((await lastOut(s)).body.text, /near Ambattur OT/);
  await text(s, 'give same house option around chennai');
  const city = (await lastOut(s)).body.text as string;
  assert.match(city, /near Chennai/);
  assert.match(city, /2 BHK Flat · for rent · ₹9,000 \/ month · 10\.\d km/, 'the flat 10.6 km away is in reach now');
  assert.doesNotMatch(city, /How many|Maximum monthly|Which area/);

  await text(s, 'show 1bhk instead');
  assert.match((await lastOut(s)).body.text, /1 BHK Flat · for rent · ₹9,000/);

  await text(s, 'menu'); // left the property chat: the last search is still remembered
  await text(s, 'same flat in Korattur, under 15k');
  const k = (await lastOut(s)).body.text as string;
  assert.match(k, /Korattur/);
  assert.doesNotMatch(k, /Maximum monthly|How many/);

  // a job is never a search change
  await text(s, 'tap leaking in Padi, need plumber');
  const job = await q<any>('select c.slug, r.location_name from requests r join categories c on c.id = r.category_id where r.seeker_phone = $1', [s]);
  assert.deepEqual(job.map((r) => [r.slug, r.location_name]), [['plumber', 'Padi']], (await lastOut(s)).body.text);
});
