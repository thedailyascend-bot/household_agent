// A member's own profile photo (PHOTO) is shown to customers on the "X is available" card; it goes with
// their data. In-memory DB, no keys.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on', AGENT_WHATSAPP_NUMBER: '', RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '',
});

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { clock } = await import('../src/clock.js');
const { cancelJobs } = await import('../src/jobs/queue.js');
const { filesDir } = await import('../src/config.js');
const { CONSENT_VERSION } = await import('../src/privacy/policy.js');
const { deleteContactData } = await import('../src/privacy/delete.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const say = (phone: string, body: unknown) => post(`/sim/api/phones/${phone}/inbound`, body);
const text = (phone: string, t: string) => say(phone, { kind: 'text', text: t });
const tap = (phone: string, id: string) => say(phone, { kind: 'choice', id, title: id });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const lastOut = async (phone: string) => (await q<any>("select body from messages where phone = $1 and direction = 'out' order by id desc limit 1", [phone]))[0].body;
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const OT = { lat: 13.1143, lng: 80.1548 };

before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  await cancelJobs('privacy.retention'); await cancelJobs('reports.monthly'); await cancelJobs('billing.daily');
});
after(async () => { await app.stop(); });

async function worker(name: string) {
  const phone = '918000099001', now = clock.now();
  await q(`insert into contacts (phone, ref, channel, display_name, lang, consent_version, consented_at, last_inbound_app_at, last_inbound_real_at, created_at)
           values ($1, 'c_pp1', 'sim', $2, 'en', $3, $4, $4, $4, $4)`, [phone, name, CONSENT_VERSION, now]);
  const m = (await q<{ id: number }>(
    `insert into members (ref, phone, role, status, full_name, birth_year, category_id, location, location_name, created_at, updated_at, verified_at)
     values ('m_pp1', $1, 'worker', 'verified', $2, 1985, (select id from categories where slug = 'electrician'), st_setsrid(st_makepoint($3, $4), 4326)::geography, 'OT', $5, $5, $5) returning id`,
    [phone, name, OT.lng, OT.lat, now]))[0];
  return { phone, id: Number(m.id) };
}

test('PHOTO: a member sends their photo; customers see it on the "available" card; it goes with their data', async () => {
  const w = await worker('Dinesh');
  await text(w.phone, 'photo');
  assert.match((await lastOut(w.phone)).text, /Send a clear photo of yourself/);
  await text(w.phone, 'ok tomorrow'); // not a photo: asked again
  assert.match((await lastOut(w.phone)).text, /Please send a photo/);
  await say(w.phone, { kind: 'image', dataUrl: PNG });
  assert.match((await lastOut(w.phone)).text, /Customers will see this photo/);
  const file = (await q<any>('select profile_photo from members where id = $1', [w.id]))[0].profile_photo as string;
  assert.ok(file && existsSync(path.join(filesDir(), file)), 'kept in the files folder');

  // a customer asks; the worker is available; the card carries the photo
  const c = (await (await post('/sim/api/phones', { name: 'Anitha' })).json()).phone as string;
  await text(c, 'hi'); await tap(c, 'consent:yes:en');
  await text(c, 'switch board sparking, need electrician');
  await say(c, { kind: 'location', lat: OT.lat, lng: OT.lng });
  const alert = (await q<any>('select a.id from alerts a join requests r on r.id = a.request_id where r.seeker_phone = $1', [c]))[0];
  assert.ok(alert, 'the worker was alerted');
  await tap(w.phone, `job:avail:${alert.id}`);
  const card = await lastOut(c);
  assert.match(card.text, /Dinesh, your [\w ]+, is free/);
  assert.equal(card.headerImage, file);

  // not a member: no photo step
  await text(c, 'photo');
  assert.match((await lastOut(c)).text, /Profile photos are for members/);

  await deleteContactData(w.phone, { actor: 'system', reasonCode: 'owner_request' });
  assert.ok(!existsSync(path.join(filesDir(), file)), 'deleted with their data');
});

test('no photo yet: tapping Available asks for one (once in 3 days); the next card shows it', async () => {
  const phone = '918000099002', now = clock.now();
  await q(`insert into contacts (phone, ref, channel, display_name, lang, consent_version, consented_at, last_inbound_app_at, last_inbound_real_at, created_at)
           values ($1, 'c_pp2', 'sim', 'Ravi', 'en', $2, $3, $3, $3, $3)`, [phone, CONSENT_VERSION, now]);
  const id = Number((await q<{ id: number }>(
    `insert into members (ref, phone, role, status, full_name, birth_year, category_id, location, location_name, created_at, updated_at, verified_at)
     values ('m_pp2', $1, 'worker', 'verified', 'Ravi Kumar', 1985, (select id from categories where slug = 'carpenter'), st_setsrid(st_makepoint($2, $3), 4326)::geography, 'OT', $4, $4, $4) returning id`,
    [phone, OT.lng, OT.lat, now]))[0].id);
  const ask = async (name: string) => {
    const c = (await (await post('/sim/api/phones', { name })).json()).phone as string;
    await text(c, 'hi'); await tap(c, 'consent:yes:en');
    await text(c, 'cupboard door broken, need carpenter');
    await say(c, { kind: 'location', lat: OT.lat, lng: OT.lng });
    const a = (await q<any>('select a.id from alerts a join requests r on r.id = a.request_id where r.seeker_phone = $1 and a.member_id = $2', [c, id]))[0];
    await tap(phone, `job:avail:${a.id}`);
    return c;
  };
  const c1 = await ask('Priya');
  // the photo reminder, then "when can you reach?"
  const [reach, thanks] = (await q<any>("select body from messages where phone = $1 and direction = 'out' order by id desc limit 2", [phone])).map((r) => r.body);
  assert.match(reach.text, /When can you reach/);
  assert.match(thanks.text, /customer is choosing[\s\S]*you have no photo yet/);
  assert.deepEqual(thanks.buttons.map((b: any) => b.id), ['pp:start']);
  assert.equal((await lastOut(c1)).headerImage, undefined, 'no photo to show yet');

  const c2 = await ask('Kavya');
  assert.doesNotMatch((await lastOut(phone)).text, /no photo yet/, 'asked at most every 3 days');
  assert.ok(c2);

  await tap(phone, 'pp:start');
  await say(phone, { kind: 'image', dataUrl: PNG });
  assert.match((await lastOut(phone)).text, /Customers will see this photo/);
  const c3 = await ask('Meena');
  const card = await lastOut(c3);
  assert.match(card.text, /Ravi Kumar, your [\w ]+, is free/);
  assert.ok(card.headerImage, 'the card now shows the photo');
});
