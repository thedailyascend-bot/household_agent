// Phase 5 tests: listing (verified owners/brokers), Property ID, PDF sheet with QR, 60-day expiry, search,
// enquiries, broker leads, priority placement, privacy before enquiry, deletion. Uses the real Edge for the PDF.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on', RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', AGENT_WHATSAPP_NUMBER: '', PUBLIC_SITE_URL: '',
});

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';
import jsQR from 'jsqr';
import { PNG } from 'pngjs';

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { clock } = await import('../src/clock.js');
const { config, filesDir } = await import('../src/config.js');
const { cancelJobs } = await import('../src/jobs/queue.js');
const { parsePrice, formatPrice, pushLead } = await import('../src/property/listings.js');
const { qrPng } = await import('../src/property/sheet.js');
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

const PNG_PHOTO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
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
/** The private house links in a message, in order. */
const linksIn = (m: any): string[] => [...(String(m.body.text ?? '').match(/https?:\/\/\S+\/h\/[A-Za-z0-9_-]{24}/g) ?? [])];
const pidOf = async (url: string) => (await q<any>('select l.property_id from property_links k join listings l on l.id = k.listing_id where k.token = $1', [url.split('/h/')[1]]))[0]?.property_id;
/** The seeker's link to a listing, as the chat sends it (an older "view" button now sends the link). */
async function linkFor(seeker: string, listingId: number) {
  await tap(seeker, `prop:view:${listingId}`);
  const url = linksIn(await lastOut(seeker))[0];
  assert.ok(url, 'a house link was sent');
  return url;
}
const choose = (url: string) => fetch(`${url}/choose`, { method: 'POST', redirect: 'manual' });

let seq = 0;
async function member(role: 'owner' | 'broker', name: string, business: string | null, lat: number, lng: number) {
  const phone = `9160000${String(++seq).padStart(5, '0')}`;
  const now = clock.now();
  await q(`insert into contacts (phone, ref, channel, display_name, lang, consent_version, consented_at, last_inbound_app_at, last_inbound_real_at, created_at)
           values ($1, $2, 'sim', $3, 'en', $4, $5, $5, $5, $5)`, [phone, `c_p${seq}`, name, CONSENT_VERSION, now]);
  const m = (await q<{ id: number }>(
    `insert into members (ref, phone, role, status, full_name, business_name, birth_year, location, created_at, updated_at, verified_at)
     values ($1, $2, $3, 'verified', $4, $5, 1975, st_setsrid(st_makepoint($6, $7), 4326)::geography, $8, $8, $8) returning id`,
    [`m_p${seq}`, phone, role, name, business, lng, lat, now]))[0];
  return { phone, id: Number(m.id), name };
}
async function customer(name: string) {
  const phone = (await (await post('/sim/api/phones', { name })).json()).phone;
  await text(phone, 'hi');
  await tap(phone, 'consent:yes:en');
  return phone;
}

/** Lists a 2BHK flat for rent through the chat, with a street-address pin and photos. */
async function listFlat(phone: string, rent: string, photos = 2) {
  await tap(phone, 'menu:property');
  await tap(phone, 'prop:go:list');
  await tap(phone, 'prop:lp:rent');
  await tap(phone, 'prop:t:flat');
  await tap(phone, 'prop:b:2');
  await text(phone, rent);
  await text(phone, '1,100');
  await say(phone, { kind: 'location', lat: 13.1150, lng: 80.1560, name: 'My House', address: '12, 3rd Street, Ambattur' });
  for (let i = 0; i < photos; i++) await say(phone, { kind: 'image', dataUrl: PNG_PHOTO });
  if (photos < 3) await tap(phone, 'prop:ph:done');
  await text(phone, 'near bus stand, car parking');
  assert.match(bodyText(await lastOut(phone)), /Publish now/);
  await tap(phone, 'prop:publish');
  return (await q<any>('select * from listings where member_id = (select id from members where phone = $1 limit 1) order by id desc limit 1', [phone]))[0];
}

test('prices: typed the way people type them', () => {
  assert.equal(parsePrice('15000'), 15000);
  assert.equal(parsePrice('15,000'), 15000);
  assert.equal(parsePrice('15k'), 15000);
  assert.equal(parsePrice('45 lakh'), 4500000);
  assert.equal(parsePrice('45L'), 4500000);
  assert.equal(parsePrice('1.2 crore'), 12000000);
  assert.equal(parsePrice('Rs. 8,500'), 8500);
  assert.equal(parsePrice('cheap'), undefined);
  assert.equal(formatPrice(15000, 'rent', 'en'), '₹15,000 / month');
  assert.equal(formatPrice(4500000, 'sale', 'en'), '₹45 lakh');
});

test('QR: the text to send now; a wa.me click-to-chat link once the agent number is set', async () => {
  const decode = async (pid: string) => {
    const png = PNG.sync.read(await qrPng(pid));
    const read = jsQR as unknown as (d: Uint8ClampedArray, w: number, h: number) => { data: string } | null; // CJS default export
    return read(new Uint8ClampedArray(png.data), png.width, png.height)?.data;
  };
  assert.equal(await decode('AMB-1001'), 'PROPERTY AMB-1001');
  (config as any).agentWhatsAppNumber = '919800012345';
  try {
    assert.equal(await decode('AMB-1001'), 'https://wa.me/919800012345?text=PROPERTY%20AMB-1001');
  } finally { (config as any).agentWhatsAppNumber = ''; }
});

let owner: any, broker: any, ownerListing: any, brokerListing: any;

test('only ID-verified owners and brokers can list', async () => {
  const p = await customer('Not a member');
  await tap(p, 'menu:property');
  await tap(p, 'prop:go:list');
  assert.match(bodyText(await lastOut(p)), /Only ID-verified house owners and brokers/);
});

test('owner lists a flat: Property ID, 60 days, photos moved, PDF sheet sent; the area is the locality, never the pin label', async () => {
  owner = await member('owner', 'Meena Sundaram', null, 13.12, 80.16);
  ownerListing = await listFlat(owner.phone, '15000');
  assert.match(ownerListing.property_id, /^AMB-\d{4}$/);
  assert.equal(ownerListing.status, 'active');
  assert.equal(ownerListing.area, 'Ambattur OT');
  assert.equal(Number(ownerListing.price), 15000);
  assert.equal(ownerListing.size_sqft, 1100);
  const days = (new Date(ownerListing.expires_at).getTime() - new Date(ownerListing.published_at).getTime()) / 86400_000;
  assert.equal(Math.round(days), 60);
  const files = await q<any>('select kind, file from listing_files where listing_id = $1 order by kind, id', [ownerListing.id]);
  assert.deepEqual(files.map((f) => f.kind), ['photo', 'photo', 'sheet']);
  for (const f of files) assert.ok(existsSync(path.join(filesDir(), f.file)), `${f.file} missing`);
  const sheet = files.find((f) => f.kind === 'sheet');
  assert.equal(readFileSync(path.join(filesDir(), sheet.file)).subarray(0, 4).toString(), '%PDF');
  const msgs = await outs(owner.phone);
  assert.ok(msgs.some((m) => m.kind === 'document' && m.body.file === sheet.file));
  assert.ok(msgs.some((m) => bodyText(m).includes(`Property ID is ${ownerListing.property_id}`)));
  assert.ok(!JSON.stringify(await q('select * from listings')).includes('3rd Street'));
  assert.equal((await q("select 1 from jobs where key = $1 and status = 'pending'", [`listing:${ownerListing.ref}:expire`])).length, 1);
});

test('search: 3 private links, priority first then nearest; no photos, pin, name or number in the chat; no broker offer', async () => {
  broker = await member('broker', 'Senthil Raj', 'Senthil Realty', 13.11, 80.155);
  brokerListing = await listFlat(broker.phone, '18000', 0);
  const s = await customer('Divya');
  await tap(s, 'menu:property');
  await tap(s, 'prop:go:rent');
  await tap(s, 'prop:t:flat');
  await tap(s, 'prop:b:2');
  await text(s, '20000');
  await text(s, 'Ambattur OT');
  const msgs = await outs(s);
  const res = await lastOut(s);
  assert.equal(res.kind, 'buttons');
  assert.match(res.body.text, /^2 verified options near Ambattur OT:\n\n1\. 2 BHK Flat · for rent · ₹18,000 \/ month · [\d.]+ k?m\nNearby: [^\n]+\nhttp:\/\/localhost:\d+\/h\/[\w-]{24}\n\n2\. 2 BHK Flat · for rent · ₹15,000 \/ month/);
  const urls = linksIn(res);
  assert.deepEqual([await pidOf(urls[0]), await pidOf(urls[1])], [brokerListing.property_id, ownerListing.property_id]); // priority first
  assert.deepEqual(res.body.buttons.map((b: any) => b.id), ['prop:area', 'nav:menu']); // only 2: no "More options"
  assert.ok(!msgs.some((m) => m.kind === 'image' || m.kind === 'list' && bodyText(m).includes('prop:view')), 'no photos or result lists in the chat');
  assert.ok(!msgs.some((m) => /brokers near|Yes, share/.test(bodyText(m))), 'no offer to share the seeker with brokers');
  const all = JSON.stringify(msgs);
  for (const secret of [owner.phone.slice(2), broker.phone.slice(2), '3rd Street', 'My House', 'Meena', 'Senthil']) assert.ok(!all.includes(secret), `${secret} shown in the chat`);

  // Over budget is filtered out
  const cheap = await customer('Budget seeker');
  await tap(cheap, 'menu:property');
  await tap(cheap, 'prop:go:rent');
  await tap(cheap, 'prop:t:any');
  await tap(cheap, 'prop:b:any');
  await text(cheap, '16000');
  await text(cheap, 'Ambattur OT');
  const r2 = await lastOut(cheap);
  // The one within budget first; the ₹18,000 one follows as a close option, with how it differs
  assert.match(r2.body.text, /^2 verified options near Ambattur OT:\n\n1\. .*₹15,000 \/ month.*\nNearby: [^\n]+\nhttp\S+\n\n2\. .*₹18,000 \/ month.*\n\(₹2,000 \/ month above your budget\)\nNearby: [^\n]+\nhttp/);
  assert.equal((await Promise.all(linksIn(r2).map(pidOf)))[0], ownerListing.property_id);
});

let divya = '';
test('the house page: photos and details, area only; choose -> the seeker gets the contact, the owner only learns that someone chose it', async () => {
  divya = (await q<any>("select phone from contacts where display_name = 'Divya'"))[0].phone;
  const url = await linkFor(divya, ownerListing.id);
  const res = await fetch(url);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('x-robots-tag') ?? '', /noindex/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const html = await res.text();
  assert.match(html, /2 BHK Flat · for rent/);
  assert.match(html, /₹15,000 \/ month/);
  assert.match(html, /Ambattur OT/);
  assert.match(html, /near bus stand, car parking/);
  const token = url.split('/h/')[1];
  assert.equal((html.match(new RegExp(`src="/h/${token}/photo/\\d"`, 'g')) ?? []).length, 2);
  for (const secret of [owner.phone.slice(2), 'Meena', '3rd Street', 'My House']) assert.ok(!html.includes(secret), `${secret} on the page before choosing`);
  const photo = await fetch(`${url}/photo/0`);
  assert.equal(photo.status, 200);
  assert.match(photo.headers.get('content-type') ?? '', /^image\//);
  assert.equal((await fetch(`${url}/photo/2`)).status, 404);
  assert.match(await (await fetch(`${url}?choose=1`)).text(), new RegExp(`action="/h/${token}/choose"`));
  assert.equal((await q('select 1 from enquiries')).length, 0); // nothing before "Yes"

  const r = await choose(url);
  assert.equal(r.status, 303);
  const after = await (await fetch(url)).text();
  assert.match(after, /Meena Sundaram \(owner, ID Verified\)/);
  assert.ok(after.replace(/\s/g, '').includes(owner.phone.slice(2)), 'the page shows the owner number');
  const toSeeker = await lastOut(divya);
  assert.match(toSeeker.body.text, /^✅ You chose AMB-\d+ · 2 BHK Flat · for rent, ₹15,000 \/ month\nMeena Sundaram \(owner, ID Verified\) · 📞/);
  assert.match(toSeeker.body.text, /without your name or number/);
  const toOwner = await lastOut(owner.phone);
  assert.match(bodyText(toOwner), new RegExp(`Someone chose your ${ownerListing.property_id} \\(2 BHK Flat · for rent\\)`));
  for (const secret of ['Divya', divya.slice(2)]) assert.ok(!bodyText(toOwner).includes(secret), `the owner was given ${secret}`);
  assert.equal((await q("select delivery from enquiries where listing_id = $1", [ownerListing.id]))[0].delivery, 'sent');
  assert.equal((await q("select 1 from audit_log where action = 'listing.chosen'")).length, 1);
});

test('links cannot be guessed: a Property ID or a made-up code opens nothing', async () => {
  const base = (await linkFor(divya, ownerListing.id)).split('/h/')[0];
  assert.equal((await fetch(`${base}/h/${ownerListing.property_id}`)).status, 404);
  assert.equal((await fetch(`${base}/h/AAAAAAAAAAAAAAAAAAAAAAAA`)).status, 404);
  assert.equal((await fetch(`${base}/h/AAAAAAAAAAAAAAAAAAAAAAAA/photo/0`)).status, 404);
  assert.equal((await fetch(`${base}/h/AAAAAAAAAAAAAAAAAAAAAAAA/choose`, { method: 'POST', redirect: 'manual' })).status, 404);
});

test('the old broker "share my details" offer is gone: an old button shares nothing', async () => {
  const s = await customer('Lead seeker');
  await tap(s, 'menu:property');
  await tap(s, 'prop:go:sale');
  await tap(s, 'prop:t:house');
  await tap(s, 'prop:b:3');
  await text(s, '80 lakh');
  await text(s, 'Ambattur OT');
  const none = await lastOut(s);
  assert.match(none.body.text, /No listing matches yet near Ambattur OT/);
  assert.deepEqual(none.body.buttons.map((b: any) => b.id), ['act:yes:property_alert:', 'prop:area', 'nav:menu']);
  assert.equal((await q("select 1 from demand_log where reason = 'no_listing'")).length, 1);
  const before = (await outs(broker.phone)).length;
  await tap(s, 'prop:lead:yes');
  assert.equal((await lastOut(s)).body.text, 'This option has ended. Nothing was shared.');
  assert.equal((await q('select 1 from leads')).length, 0);
  assert.equal((await outs(broker.phone)).length, before);
});

test('choosing again (or an old Enquire button) shows the contact again; the owner is not told twice', async () => {
  const before = (await outs(owner.phone)).length;
  const url = await linkFor(divya, ownerListing.id);
  assert.equal((await choose(url)).status, 303);
  assert.match(await (await fetch(url)).text(), /Meena Sundaram/);
  await tap(divya, `prop:enqok:${ownerListing.id}`); // an older "Yes, share" button
  assert.match((await lastOut(divya)).body.text, /choose it here:\nhttp/);
  assert.equal((await outs(owner.phone)).length, before);
  assert.equal((await q('select 1 from enquiries where listing_id = $1 and seeker_phone = $2', [ownerListing.id, divya])).length, 1);
  assert.equal((await outs(divya)).filter((m) => /^✅ You chose/.test(m.body.text ?? '')).length, 1);
});

test('at most 5 houses chosen a day per person', async () => {
  // Four more listings (made directly; the sheet is not needed here) -> choices 2..5 succeed, the 6th is refused.
  const ids: number[] = [];
  for (let i = 0; i < 5; i++) {
    const r = await q<{ id: number }>(
      `insert into listings (ref, property_id, member_id, purpose, ptype, bhk, price, location, area, status, published_at, expires_at, created_at, updated_at)
       values ($1, $2, $3, 'rent', 'flat', 1, 9000, st_setsrid(st_makepoint(80.155, 13.112), 4326)::geography, 'Ambattur OT', 'active', $4, $5, $4, $4) returning id`,
      [`l_cap${i}`, `CAP-${100 + i}`, broker.id, clock.now(), new Date(clock.now().getTime() + 30 * 86400_000)]);
    ids.push(Number(r[0].id));
  }
  for (let i = 0; i < 4; i++) assert.equal((await choose(await linkFor(divya, ids[i]))).status, 303);
  assert.equal((await q('select 1 from enquiries where seeker_phone = $1', [divya])).length, 5);
  const sixth = await choose(await linkFor(divya, ids[4]));
  assert.equal(sixth.status, 429);
  assert.match(await sixth.text(), /chosen 5 houses today/);
  assert.equal((await q('select 1 from enquiries where seeker_phone = $1', [divya])).length, 5);
});

test('More options sends the next 3; Change area asks the area again', async () => {
  const s = await customer('Many options');
  await tap(s, 'menu:property');
  await tap(s, 'prop:go:rent');
  await tap(s, 'prop:t:any');
  await tap(s, 'prop:b:any');
  await text(s, '-');
  await text(s, 'Ambattur OT');
  const first = await lastOut(s);
  assert.match(first.body.text, /^3 verified options near Ambattur OT:/);
  assert.deepEqual(first.body.buttons.map((b: any) => b.id), ['prop:more', 'prop:area', 'nav:menu']);
  await tap(s, 'prop:more');
  const second = await lastOut(s);
  assert.match(second.body.text, /^3 more options near Ambattur OT:/);
  const seen = [...linksIn(first), ...linksIn(second)];
  assert.equal(new Set(await Promise.all(seen.map(pidOf))).size, 6, 'no house sent twice');
  await tap(s, 'prop:more');
  const third = await lastOut(s);
  assert.match(third.body.text, /^1 more option near Ambattur OT:/);
  assert.deepEqual(third.body.buttons.map((b: any) => b.id), ['prop:area', 'nav:menu']); // nothing left
  await tap(s, 'prop:area');
  assert.match((await lastOut(s)).body.text, /Which area\?/);
  await text(s, 'Ambattur OT');
  assert.match((await lastOut(s)).body.text, /^3 verified options near Ambattur OT:/);
  // A new request typed while looking at results starts that search at once
  await text(s, 'need 1bhk flat for rent');
  assert.match((await lastOut(s)).body.text, /the most you can pay in a month\?/); // what it did not say is asked
  await text(s, '8000');
  assert.match((await lastOut(s)).body.text, /Got it: 1 BHK Flat to rent, up to ₹8,000 \/ month\.\nIs it Ambattur OT again, like last time\?/); // a new search: the last area is offered, not assumed
  await text(s, 'Korattur'); // nothing that cheap here: the closest instead
  assert.doesNotMatch((await lastOut(s)).body.text, /no listing matches/);
});

test('PROPERTY <ID> works for anyone; CLOSE only for the lister; "close to bus stand" is not a command', async () => {
  const s = await customer('QR scanner');
  await text(s, `PROPERTY ${ownerListing.property_id}`);
  assert.match((await lastOut(s)).body.text, new RegExp(`^${ownerListing.property_id} · 2 BHK Flat · for rent · ₹15,000 / month\nSee the photos and details, and choose it here:\nhttp://localhost:\\d+/h/[\\w-]{24}$`));
  await text(s, `close ${ownerListing.property_id}`);
  assert.match(bodyText(await lastOut(s)), /Only the person who listed/);
  await text(s, 'close to bus stand');
  assert.doesNotMatch(bodyText(await lastOut(s)), /Only the person who listed/);
  await text(s, 'PROPERTY AMB-9999');
  assert.match(bodyText(await lastOut(s)), /There is no property AMB-9999/);
});

test('a suspended lister disappears from search at once, and their house links stop working', async () => {
  const link = await linkFor(divya, brokerListing.id);
  await q("update members set status = 'suspended' where id = $1", [broker.id]);
  const s = await customer('After suspension');
  await text(s, `PROPERTY ${brokerListing.property_id}`);
  assert.match(bodyText(await lastOut(s)), /no longer available/);
  const page = await fetch(link);
  assert.equal(page.status, 410);
  assert.match(await page.text(), /no longer available/);
  assert.equal((await fetch(`${link}/photo/0`)).status, 404);
  assert.equal((await choose(link)).status, 410);
  await q("update members set status = 'verified' where id = $1", [broker.id]);
});

test('60 days later the listing ends and the owner is told; RENEW brings it back; CLOSE deletes photos and sheet', async () => {
  const link = (await q<any>("select token from property_links where listing_id = $1 and seeker_phone = $2", [ownerListing.id, divya]))[0].token;
  await skip(60 * 24 * 60 + 5);
  const expired = await fetch(`http://localhost:${(app.webhook.address() as AddressInfo).port}/h/${link}`);
  assert.equal(expired.status, 410); // house links last 7 days
  assert.match(await expired.text(), /This link has expired/);
  const l = (await q<any>('select status from listings where id = $1', [ownerListing.id]))[0];
  assert.equal(l.status, 'expired');
  assert.match(bodyText(await lastOut(owner.phone)), new RegExp(`Your listing ${ownerListing.property_id} has ended after 60 days`));
  await text(owner.phone, `RENEW ${ownerListing.property_id}`);
  assert.match(bodyText(await lastOut(owner.phone)), /Renewed/);
  assert.equal((await q<any>('select status from listings where id = $1', [ownerListing.id]))[0].status, 'active');
  const files = await q<any>('select file from listing_files where listing_id = $1', [ownerListing.id]);
  await text(owner.phone, `CLOSE ${ownerListing.property_id}`);
  assert.match(bodyText(await lastOut(owner.phone)), /Closed/);
  for (const f of files) assert.ok(!existsSync(path.join(filesDir(), f.file)));
  assert.equal((await q("select 1 from jobs where key = $1 and status = 'pending'", [`listing:${ownerListing.ref}:expire`])).length, 0);
});

test('a broker deletes their data: listings, files and timers go; the lead seeker\'s details leave the broker chat', async () => {
  const files = await q<any>('select f.file from listing_files f join listings l on l.id = f.listing_id where l.member_id = $1', [broker.id]);
  await text(broker.phone, 'DELETE MY DATA');
  await tap(broker.phone, 'delete:yes');
  assert.equal((await q('select 1 from listings where member_id = $1', [broker.id])).length, 0);
  for (const f of files) assert.ok(!existsSync(path.join(filesDir(), f.file)));
  assert.equal((await q("select 1 from jobs where key = $1 and status = 'pending'", [`listing:${brokerListing.ref}:expire`])).length, 0);
});

test('an owner deletes their data: their name and number leave the seeker\'s chat', async () => {
  const digits = owner.phone.slice(2);
  assert.ok((await outs(divya)).some((m) => bodyText(m).includes('Meena') && bodyText(m).replace(/\s/g, '').includes(digits)));
  await text(owner.phone, 'DELETE MY DATA');
  await tap(owner.phone, 'delete:yes');
  const after = JSON.stringify(await outs(divya));
  assert.ok(!after.includes('Meena'), 'lister name left in seeker chat');
  assert.ok(!after.replace(/\s/g, '').includes(digits), 'lister number left in seeker chat');
});

test('dashboard: listings, leads; opening a listing is logged', async () => {
  const o = await member('owner', 'Kala Devi', null, 13.1, 80.17);
  await q(`insert into listings (ref, property_id, member_id, purpose, ptype, price, location, area, status, published_at, expires_at, created_at, updated_at)
           values ('l_dash', 'DSH-100', $1, 'sale', 'plot', 3500000, st_setsrid(st_makepoint(80.17, 13.1), 4326)::geography, 'Mogappair', 'active', $2, $3, $2, $2)`,
    [o.id, clock.now(), new Date(clock.now().getTime() + 30 * 86400_000)]);
  const list = await get('/admin/api/listings');
  assert.ok(list.length >= 1);
  const d = await get(`/admin/api/listings/${list[0].id}`);
  assert.ok(d.listing.property_id);
  assert.equal((await q("select 1 from audit_log where action = 'admin.viewed_listing'")).length, 1);
  const leads = await get('/admin/api/leads');
  assert.equal(leads.length, 0); // seekers are no longer shared with brokers from the chat
  const s = await get('/admin/api/settings');
  assert.equal(s.property.agentWhatsAppNumber, null);
  assert.equal(s.property.pdfBrowser, 'found');
});

test('broker lead check-in after 24 hours: a problem (report the broker), found a place, still looking', async () => {
  const b = await member('broker', 'Arul Kumar', 'Arul Homes', 13.114, 80.155);
  const lead = async (name: string) => {
    const s = await customer(name);
    await tap(s, 'menu:property');
    await tap(s, 'prop:go:sale');
    await tap(s, 'prop:t:house');
    await tap(s, 'prop:b:3');
    await text(s, '80 lakh');
    await text(s, 'Ambattur OT');
    // The chat no longer offers to share seekers with brokers; the lead machinery is kept and tested directly.
    const d = (await q<any>('select data from conversation_state where phone = $1', [s]))[0].data;
    const r = await pushLead({ purpose: d.purpose, ptype: d.ptype, bhk: d.bhk, budget: d.budget, lat: d.lat, lng: d.lng, area: d.area }, s);
    assert.ok(r.delivered >= 1);
    const l = (await q<any>('select id, ref from leads where seeker_phone = $1', [s]))[0];
    return { s, id: Number(l.id), ref: l.ref as string };
  };
  const a = await lead('Check-in A');
  // Waiting for 24 hours; the dashboard can send it now.
  const job = (await q<any>("select run_at from jobs where key = $1 and status = 'pending'", [`lead:${a.ref}:followup`]))[0];
  assert.equal(Math.round((new Date(job.run_at).getTime() - clock.now().getTime()) / 3600_000), 24);
  assert.equal((await get('/admin/api/leads')).find((x: any) => x.id === a.id).followup_pending, true);
  assert.equal((await post(`/admin/api/leads/${a.id}/followup-now`)).status, 200);
  const ask = await lastOut(a.s);
  assert.equal(ask.body.kind, 'buttons'); // inside the 24-hour window the template goes as a normal message
  assert.match(ask.body.text, /verified brokers to contact you about a place for sale · House · 3 BHK in Ambattur OT\. How is it going\?/);
  assert.deepEqual(ask.body.buttons.map((x: any) => x.id), [`lf:found:${a.id}`, `lf:look:${a.id}`, `lf:prob:${a.id}`]);
  assert.equal((await post(`/admin/api/leads/${a.id}/followup-now`)).status, 409); // only once

  // A problem: one broker, so straight to what went wrong. A report counts against that broker.
  await tap(a.s, `lf:prob:${a.id}`);
  const rows = (await lastOut(a.s)).body.sections[0].rows.map((r: any) => r.id);
  assert.deepEqual(rows, ['nocall', 'rude', 'spam', 'misleading', 'advance_payment', 'fraud', 'harassment', 'other'].map((c) => `lr:${a.id}:${b.id}:${c}`));
  await tap(a.s, `lr:${a.id}:${b.id}:spam`);
  const rep = (await q<any>('select level, status, lead_id, request_id from reports where member_id = $1', [b.id]))[0];
  assert.deepEqual({ ...rep, lead_id: Number(rep.lead_id) }, { level: 'minor', status: 'confirmed', lead_id: a.id, request_id: null });
  assert.match(bodyText(await lastOut(b.phone)), /A customer reported a problem/);
  assert.equal((await q<any>('select outcome from leads where id = $1', [a.id]))[0].outcome, 'problem');
  await tap(a.s, `lf:found:${a.id}`); // the first answer counts
  assert.match(bodyText(await lastOut(a.s)), /already have an answer/);
  await text(a.s, 'REPORT'); // brokers from leads are listed too
  assert.ok((await lastOut(a.s)).body.sections[0].rows.some((r: any) => r.id === `lr:${a.id}:${b.id}:start`));
  await tap(a.s, `lr:${a.id}:${b.id}:rude`);
  assert.equal((await q('select 1 from reports where lead_id = $1', [a.id])).length, 1); // one report per broker per lead

  // Found a place, and which broker helped.
  const c = await lead('Check-in B');
  await post(`/admin/api/leads/${c.id}/followup-now`);
  await tap(c.s, `lf:found:${c.id}`);
  assert.deepEqual((await lastOut(c.s)).body.sections[0].rows.map((r: any) => r.id), [`lf:helped:${c.id}:${b.id}`, `lf:helped:${c.id}:0`]);
  await tap(c.s, `lf:helped:${c.id}:${b.id}`);
  assert.match(bodyText(await lastOut(c.s)), /How many stars for Arul Homes/);
  await tap(c.s, `lf:rate:${c.id}:5`);
  assert.match(bodyText(await lastOut(c.s)), /Glad you found a place/);
  const row = (await get('/admin/api/leads')).find((x: any) => x.id === c.id);
  assert.deepEqual([row.outcome, row.helped_by, row.followup_pending], ['found', 'Arul Homes', false]);

  // Still looking: the clock reaches 24 hours; nobody called.
  const d = await lead('Check-in C');
  await skip(24 * 60);
  assert.deepEqual((await lastOut(d.s)).body.buttons.map((x: any) => x.id), [`lf:found:${d.id}`, `lf:look:${d.id}`, `lf:prob:${d.id}`]);
  await tap(d.s, `lf:look:${d.id}`);
  assert.deepEqual((await lastOut(d.s)).body.buttons.map((x: any) => x.id), ['menu:property', `lf:nocall:${d.id}`]);
  await tap(d.s, `lf:nocall:${d.id}`);
  assert.match(bodyText(await lastOut(d.s)), /Thanks for telling us/);
  assert.ok((await q<any>('select no_contact_at from lead_recipients where lead_id = $1', [d.id]))[0].no_contact_at);
  assert.equal((await q('select 1 from reports where lead_id = $1', [d.id])).length, 0); // "nobody called" is not a report

  // Two brokers with the same name: the list still works (different titles).
  const b2 = await member('broker', 'Arul Kumar', 'Arul Homes', 13.115, 80.156);
  const e = await lead('Check-in D');
  await post(`/admin/api/leads/${e.id}/followup-now`);
  await tap(e.s, `lf:prob:${e.id}`);
  const two = (await lastOut(e.s)).body.sections[0].rows;
  assert.deepEqual(two.map((r: any) => r.id), [`lr:${e.id}:${b.id}:start`, `lr:${e.id}:${b2.id}:start`]);
  assert.notEqual(two[0].title, two[1].title);
  await tap(e.s, `lr:${e.id}:${b2.id}:start`);
  assert.match((await lastOut(e.s)).body.text, /What went wrong with Arul Homes/);
  await text(e.s, 'REPORT');
  const titles = (await lastOut(e.s)).body.sections[0].rows.map((r: any) => r.title);
  assert.equal(new Set(titles).size, titles.length);

  // Someone else's lead: nothing happens.
  await tap(c.s, `lr:${d.id}:${b.id}:fraud`);
  await tap(c.s, `lf:prob:${d.id}`);
  assert.equal((await q('select 1 from reports where lead_id = $1', [d.id])).length, 0);
  assert.equal((await q<any>('select outcome from leads where id = $1', [d.id]))[0].outcome, 'looking');
});
