// A house the seeker chose stays on their page (photos, details, contact) for 7 days after choosing,
// even if the lister closes the listing meanwhile. It cannot be chosen again; a suspended lister's page stops at once.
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
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const say = (phone: string, body: unknown) => post(`/sim/api/phones/${phone}/inbound`, body);
const text = (phone: string, t: string) => say(phone, { kind: 'text', text: t });
const tap = (phone: string, id: string) => say(phone, { kind: 'choice', id, title: id });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const lastOut = async (phone: string) => (await q<any>("select body from messages where phone = $1 and direction = 'out' order by id desc limit 1", [phone]))[0];
const ready = async (body: unknown) => (await (await post('/sim/api/phones', body)).json()).phone as string;
const skip = (minutes: number) => post('/admin/api/clock/skip', { minutes });

async function list(phone: string, rent: string) {
  await tap(phone, 'prop:go:list'); await tap(phone, 'prop:lp:rent'); await tap(phone, 'prop:t:flat'); await tap(phone, 'prop:b:2');
  await text(phone, rent); await text(phone, '900');
  await say(phone, { kind: 'location', lat: 13.1150, lng: 80.1560, name: 'Home', address: 'Ambattur' });
  await say(phone, { kind: 'image', dataUrl: PNG }); await say(phone, { kind: 'image', dataUrl: PNG });
  await tap(phone, 'prop:ph:done'); await text(phone, 'Lift and parking'); await tap(phone, 'prop:publish');
  return (await q<any>('select l.* from listings l join members m on m.id = l.member_id where m.phone = $1 order by l.id desc limit 1', [phone]))[0];
}
async function chosenLink(seekerName: string, listing: any) {
  const s = await ready({ name: seekerName });
  await text(s, 'hi'); await tap(s, 'consent:yes:en');
  await text(s, `PROPERTY ${listing.property_id}`);
  const url = /http\S+/.exec((await lastOut(s)).body.text)![0];
  assert.equal((await fetch(`${url}/choose`, { method: 'POST', redirect: 'manual' })).status, 303);
  return url;
}

before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  await cancelJobs('privacy.retention'); await cancelJobs('reports.monthly'); await cancelJobs('billing.daily');
});
after(async () => { await app.stop(); });

test('the lister closes a chosen house: the seeker keeps its page, photos and contact for 7 days, then it ends', async () => {
  const broker = await ready({ name: 'Senthil', as: 'broker', place: 'Ambattur OT', business: 'Senthil Realty' });
  const l = await list(broker, '14000');
  const url = await chosenLink('Kavya', l);
  const { closeListing } = await import('../src/property/listings.js');
  assert.ok(await closeListing(Number(l.id), 'test'));

  const res = await fetch(url);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /The lister has closed this listing since you chose it/);
  assert.match(html, /Senthil Realty \(broker, ID Verified\)/);
  assert.equal((await fetch(`${url}/photo/0`)).status, 200, 'the photos stay with the page');
  assert.equal((await fetch(`${url}/choose`, { method: 'POST', redirect: 'manual' })).status, 410, 'cannot be chosen again');

  // A listing closed with no recent choice loses its photos at once, as before
  const other = await list(broker, '15000');
  assert.ok(await closeListing(Number(other.id), 'test'));
  assert.equal((await q('select 1 from listing_files where listing_id = $1', [other.id])).length, 0);

  await skip(7 * 24 * 60 + 5);
  assert.equal((await fetch(url)).status, 410, 'after 7 days the page ends');
});

test('a suspended lister: their pages stop at once, even a chosen one', async () => {
  const broker = await ready({ name: 'Ravi', as: 'broker', place: 'Ambattur OT', business: 'Ravi Homes' });
  const l = await list(broker, '13000');
  const url = await chosenLink('Arun', l);
  assert.equal((await fetch(url)).status, 200);
  await q("update members set status = 'suspended' where id = $1", [l.member_id]);
  assert.equal((await fetch(url)).status, 410);
});
