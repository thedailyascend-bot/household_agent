// After approval, owners and brokers go straight to listing: the approval message per role, the
// "List my property" button, MY LISTINGS (QR sheet / Renew / Close), search results as private links,
// and the Menu / Join buttons wherever a reply says "send MENU".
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
const { approvalMessage } = await import('../src/messaging/templates.js');
const { withMenuButton } = await import('../src/conversation/router.js');
const { validateOutbound } = await import('../src/messaging/validate.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  await cancelJobs('privacy.retention'); await cancelJobs('reports.monthly'); await cancelJobs('billing.daily');
});
after(async () => { await app.stop(); });

const PNG_PHOTO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const say = (phone: string, body: unknown) => post(`/sim/api/phones/${phone}/inbound`, body);
const text = (phone: string, t: string) => say(phone, { kind: 'text', text: t });
const tap = (phone: string, id: string) => say(phone, { kind: 'choice', id, title: id });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const outs = async (phone: string) => q<any>("select id, kind, body from messages where phone = $1 and direction = 'out' order by id", [phone]);
const lastOut = async (phone: string) => (await outs(phone)).at(-1);
const ids = (m: any) => (m.body.buttons ?? []).map((b: any) => b.id);
const rowIds = (m: any) => (m.body.sections?.[0]?.rows ?? []).map((r: any) => r.id);
const ready = async (body: unknown) => (await (await post('/sim/api/phones', body)).json()).phone as string;
async function customer(name: string) {
  const phone = await ready({ name });
  await text(phone, 'hi');
  await tap(phone, 'consent:yes:en');
  return phone;
}

/** From the "List my property" button: rent, flat, 2 BHK, price, size, pin, photos, description, publish. */
async function listFrom(phone: string, rent: string, photos: number) {
  await tap(phone, 'prop:go:list');
  await tap(phone, 'prop:lp:rent');
  await tap(phone, 'prop:t:flat');
  await tap(phone, 'prop:b:2');
  await text(phone, rent);
  await text(phone, '1000');
  await say(phone, { kind: 'location', lat: 13.1150, lng: 80.1560, name: 'Home', address: 'Ambattur' });
  for (let i = 0; i < photos; i++) await say(phone, { kind: 'image', dataUrl: PNG_PHOTO });
  if (photos < 3) await tap(phone, 'prop:ph:done');
  await text(phone, '-');
  await tap(phone, 'prop:publish');
  return (await q<any>('select l.* from listings l join members m on m.id = l.member_id where m.phone = $1 order by l.id desc limit 1', [phone]))[0];
}

test('the approval message fits each role: owners and brokers are offered listing, workers get requests', () => {
  const owner = approvalMessage('owner', 'en', 'Jaga', 'House owner') as any;
  assert.match(owner.fallbackText, /You can list your property now/);
  assert.doesNotMatch(owner.fallbackText, /requests|leads/i, 'an owner is not promised requests or leads');
  assert.deepEqual(owner.buttons.map((b: any) => [b.id, b.title]), [['prop:go:list', 'List my property'], ['nav:menu', 'Menu']]);
  const broker = approvalMessage('broker', 'en', 'Senthil', 'Broker') as any;
  assert.match(broker.fallbackText, /list properties now/);
  assert.match(broker.fallbackText, /when someone chooses one, they get your number and you are told/);
  assert.doesNotMatch(broker.fallbackText, /leads/i, 'brokers are not promised seekers\' details');
  assert.deepEqual(broker.buttons.map((b: any) => b.id), ['prop:go:list', 'nav:menu']);
  const worker = approvalMessage('worker', 'en', 'Ravi', 'Worker') as any;
  assert.match(worker.fallbackText, /start getting requests near you/);
  assert.deepEqual(worker.buttons.map((b: any) => b.id), ['nav:menu']);
  for (const role of ['owner', 'broker', 'worker', 'shop']) for (const lang of ['en', 'ta'] as const) validateOutbound(approvalMessage(role, lang, 'Jaga', 'X'));
});

test('a reply that says "send MENU" carries a Menu button; tapping it opens the menu', async () => {
  const m = withMenuButton('en', { kind: 'text', text: 'Send MENU anytime.' }) as any;
  assert.equal(m.kind, 'buttons');
  assert.deepEqual(ids({ body: m }), ['nav:menu']);
  assert.equal(withMenuButton('en', { kind: 'text', text: 'Thank you.' }).kind, 'text');
  const p = await customer('Menu tapper');
  await text(p, 'help');
  const help = await lastOut(p);
  assert.equal(help.kind, 'buttons');
  assert.deepEqual(ids(help), ['nav:menu']);
  await tap(p, 'nav:menu');
  assert.ok(JSON.stringify((await lastOut(p)).body).includes('menu:property'));
});

test('a non-member who taps "List my property" gets the two ways to join that fit, and Menu', async () => {
  const p = await customer('Not yet a member');
  await tap(p, 'prop:go:list');
  const m = await lastOut(p);
  assert.match(m.body.text, /Only ID-verified house owners and brokers/);
  assert.deepEqual(ids(m), ['prop:join:owner', 'prop:join:broker', 'nav:menu']);
  await tap(p, 'menu:register'); // the full list is still there from the menu
  assert.match(JSON.stringify((await lastOut(p)).body), /reg:/, 'joining starts at once');
});

let owner = '', broker = '';
test('a ready-made owner: the approval offers listing; "List my property" goes straight in and publishes with a QR sheet', async () => {
  owner = await ready({ name: 'Jaga', as: 'owner', place: 'Ambattur OT' });
  const approved = await lastOut(owner);
  assert.match(approved.body.text, /You can list your property now/);
  assert.deepEqual(ids(approved), ['prop:go:list', 'nav:menu']);
  const l = await listFrom(owner, '15000', 2);
  assert.equal(l.status, 'active');
  const msgs = await outs(owner);
  const published = msgs.find((m) => JSON.stringify(m.body).includes(`Property ID is ${l.property_id}`));
  assert.deepEqual(ids(published), ['prop:mine', 'nav:menu']);
  assert.ok(msgs.some((m) => m.kind === 'document' && m.body.filename === `${l.property_id}.pdf`), 'the QR sheet PDF is sent');
});

test('a ready-made broker (agency) lists the same way and gets the sheet', async () => {
  broker = await ready({ name: 'Senthil', as: 'broker', place: 'Ambattur OT', business: 'Senthil Realty' });
  assert.match((await lastOut(broker)).body.text, /when someone chooses one/);
  for (const [rent, photos] of [['14000', 1], ['16000', 0], ['17000', 3]] as const) await listFrom(broker, rent, photos);
  assert.equal((await outs(broker)).filter((m) => m.kind === 'document').length, 3);
});

test('search results: 3 private links, More options for the next; the photos are on the page, not in the chat', async () => {
  const s = await customer('Seeker');
  await text(s, 'need 2bhk flat for rent');
  await text(s, '-'); // any budget
  await text(s, 'Ambattur OT');
  const msgs = await outs(s);
  const first = msgs.at(-1);
  assert.match(first.body.text, /^3 verified options near Ambattur OT:\n\n1\. 2 BHK Flat · for rent · ₹[\d,]+ \/ month · [\d.]+ k?m\nNearby: [^\n]+\nhttp:\/\/localhost:\d+\/h\/[\w-]{24}\n\n2\./);
  assert.match(first.body.text, /Each link is only for you\.$/);
  assert.deepEqual(ids(first), ['prop:more', 'prop:area', 'nav:menu']);
  assert.ok(!msgs.some((m) => m.kind === 'image' || m.body.headerImage), 'no photos in the chat');
  await tap(s, 'prop:more');
  const second = await lastOut(s);
  assert.match(second.body.text, /^1 more option near Ambattur OT:/);
  const urls = [...first.body.text.matchAll(/http\S+/g), ...second.body.text.matchAll(/http\S+/g)].map((m) => m[0]);
  assert.equal(new Set(urls).size, 4);
  const html = await (await fetch(urls[0])).text();
  assert.match(html, /2 BHK Flat · for rent/);
  assert.match(html, /Choose this house/);
  const all = JSON.stringify(await outs(s)) + html;
  for (const secret of [owner.slice(2), broker.slice(2), 'Jaga', 'Senthil']) assert.ok(!all.includes(secret), `${secret} shown before choosing`);
});

test('MY LISTINGS: each listing with its state and enquiries; QR sheet, Renew, and Close (asked once more)', async () => {
  await text(owner, 'my listings');
  const list = await lastOut(owner);
  assert.equal(list.kind, 'list');
  assert.equal(list.body.text, 'Your listing. Tap it for its sheet, to edit, renew or close it.');
  const rows = list.body.sections[0].rows;
  assert.match(rows[0].description, /^Live · 60 days left · ₹15,000 \/ month · chosen by 0 people$/);
  assert.equal(rows.at(-1).id, 'prop:go:list');
  await tap(owner, rows[0].id);
  const one = await lastOut(owner);
  const pid = one.body.text.split(' · ')[0];
  assert.deepEqual(rowIds(one), [`prop:act:sheet:${pid}`, `prop:act:edit:${pid}`, `prop:act:renew:${pid}`, `prop:act:close:${pid}`]);
  await tap(owner, `prop:act:sheet:${pid}`);
  assert.equal((await lastOut(owner)).kind, 'document');
  await tap(owner, `prop:act:close:${pid}`);
  assert.match((await lastOut(owner)).body.text, /^Close .* photos and sheet are deleted/);
  assert.equal((await q<any>('select status from listings where property_id = $1', [pid]))[0].status, 'active', 'nothing closed before "Yes"');
  await tap(owner, `prop:act:closeok:${pid}`);
  assert.match((await lastOut(owner)).body.text, new RegExp(`^Closed ${pid}`));
  await text(owner, 'my listings');
  assert.deepEqual(ids(await lastOut(owner)), ['prop:go:list', 'nav:menu'], 'no listings left: offer to add one');

  // Only the lister: someone else's ID is refused
  const other = await customer('Stranger');
  const bpid = (await q<any>("select l.property_id from listings l join members m on m.id = l.member_id where m.phone = $1 and l.status = 'active' limit 1", [broker]))[0].property_id;
  await tap(other, `prop:act:closeok:${bpid}`);
  assert.match((await lastOut(other)).body.text, /not yours|only the person who listed/i);
  assert.equal((await q<any>('select status from listings where property_id = $1', [bpid]))[0].status, 'active');
});

test('the property menu shows "My listings" to owners and brokers only', async () => {
  await tap(broker, 'menu:property');
  assert.ok(JSON.stringify((await lastOut(broker)).body).includes('prop:mine'));
  const c = await customer('Plain customer');
  await tap(c, 'menu:property');
  assert.ok(!JSON.stringify((await lastOut(c)).body).includes('prop:mine'));
});

test('EDIT a listing from My listings: price, rooms, details, photos and area, one at a time; only the lister', async () => {
  const l = (await q<any>("select l.* from listings l join members m on m.id = l.member_id where m.phone = $1 and l.status = 'active' order by l.id limit 1", [broker]))[0];
  const pid = l.property_id;
  await tap(broker, `prop:mine:${l.id}`);
  await tap(broker, `prop:act:edit:${pid}`);
  const pick = await lastOut(broker);
  assert.equal(pick.body.text, `What do you want to change in ${pid}?`);
  assert.deepEqual(rowIds(pick), ['price', 'bhk', 'size', 'where', 'photos', 'desc'].map((f) => `prop:ed:${f}:${pid}`).concat(`prop:mine:${l.id}`));
  assert.match(pick.body.sections[0].rows[0].description, /₹/, 'each row shows what it is now');

  // price
  await tap(broker, `prop:ed:price:${pid}`);
  assert.match((await lastOut(broker)).body.text, /rent/i);
  await text(broker, '9,500');
  const saved = (await outs(broker)).slice(-2);
  assert.equal(saved[0].body.text, `Saved. ${pid} now shows: ₹9,500 / month`);
  assert.equal(saved[1].kind, 'list', 'the listing is shown again');
  assert.match(saved[1].body.text, /₹9,500 \/ month/);
  // rooms
  await tap(broker, `prop:ed:bhk:${pid}`);
  await tap(broker, 'prop:b:3');
  // details
  await tap(broker, `prop:ed:desc:${pid}`);
  await text(broker, 'Near metro, covered car parking, 24h water');
  // size removed with "-"
  await tap(broker, `prop:ed:size:${pid}`);
  await text(broker, '-');
  // area by name
  await tap(broker, `prop:ed:where:${pid}`);
  await text(broker, 'Padi');
  let now = (await q<any>('select price, bhk, description, size_sqft, area, status, expires_at from listings where id = $1', [l.id]))[0];
  assert.deepEqual([Number(now.price), now.bhk, now.description, now.size_sqft, now.area], [9500, 3, 'Near metro, covered car parking, 24h water', null, 'Padi']);
  assert.equal(now.status, 'active');
  assert.equal(new Date(now.expires_at).getTime(), new Date(l.expires_at).getTime(), 'editing does not change the 60 days');
  // photos: the new ones replace the old ones
  const before = await q<any>("select file from listing_files where listing_id = $1 and kind = 'photo'", [l.id]);
  await tap(broker, `prop:ed:photos:${pid}`);
  await say(broker, { kind: 'image', dataUrl: PNG_PHOTO });
  await tap(broker, 'prop:ph:done');
  const after = await q<any>("select file from listing_files where listing_id = $1 and kind = 'photo'", [l.id]);
  assert.equal(after.length, 1);
  assert.ok(!before.some((b: any) => b.file === after[0].file));
  assert.match((await outs(broker)).at(-2).body.text, /now shows: 📷 1/);
  // "Keep old photos" changes nothing
  await tap(broker, `prop:ed:photos:${pid}`);
  await tap(broker, 'prop:ph:skip');
  assert.equal((await lastOut(broker)).body.text, `No change made to ${pid}.`);
  assert.equal((await q<any>("select count(*)::int as n from listing_files where listing_id = $1 and kind = 'photo'", [l.id]))[0].n, 1);
  // a bad price is asked again, nothing saved
  await tap(broker, `prop:ed:price:${pid}`);
  await text(broker, 'cheap');
  assert.equal(Number((await q<any>('select price from listings where id = $1', [l.id]))[0].price), 9500);
  await text(broker, '10000');
  assert.equal(Number((await q<any>('select price from listings where id = $1', [l.id]))[0].price), 10000);
  // in the log
  assert.ok((await q<any>("select count(*)::int as n from audit_log where action = 'listing.edited'"))[0].n >= 6);

  // in plain words (backup rules, the AI is off here): straight to the change
  await text(broker, 'change my listing rent to 12000');
  assert.match((await lastOut(broker)).body.text, /^Your 3 listings/, 'several listings and no ID: they pick which one');
  assert.equal(Number((await q<any>('select price from listings where id = $1', [l.id]))[0].price), 10000);
  await text(broker, `change ${pid} rent to 12000`);
  now = (await q<any>('select price from listings where id = $1', [l.id]))[0];
  assert.equal(Number(now.price), 12000, 'the words were enough');

  // someone else cannot edit it
  const other = await customer('Edit Stranger');
  await tap(other, `prop:act:edit:${pid}`);
  assert.match((await lastOut(other)).body.text, /not yours|only the person who listed/i);
  await tap(other, `prop:ed:price:${pid}`);
  await text(other, '100');
  assert.equal(Number((await q<any>('select price from listings where id = $1', [l.id]))[0].price), 12000);
});
