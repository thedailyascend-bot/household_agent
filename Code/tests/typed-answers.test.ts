// Answers as people really type them ("around 15k", "tmrw after 4", "late by 30 mins"), with the AI off.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', AGENT_WHATSAPP_NUMBER: '', PUBLIC_SITE_URL: '',
});

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { cancelJobs } = await import('../src/jobs/queue.js');
const { laterThan } = await import('../src/flows/workerSays.js');
const { eveningGone, readWhen, specificWhen } = await import('../src/services/when.js');
const { readAmount, readSize } = await import('../src/property/listings.js');
const { readYears } = await import('../src/members/card.js');
const { readEta } = await import('../src/flows/workerSays.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const text = (phone: string, t: string) => post(`/sim/api/phones/${phone}/inbound`, { kind: 'text', text: t });
const tap = (phone: string, id: string) => post(`/sim/api/phones/${phone}/inbound`, { kind: 'choice', id, title: id });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const outs = async (phone: string, n = 1) => (await q<any>(`select body from messages where phone = $1 and direction = 'out' order by id desc limit ${n}`, [phone])).map((r) => r.body);
const last = async (phone: string) => (await outs(phone))[0];
const said = async (phone: string) => String((await last(phone)).text ?? (await last(phone)).fallbackText);
const reqs = (phone: string) => q<any>('select r.*, c.slug from requests r join categories c on c.id = r.category_id where seeker_phone = $1 order by r.id', [phone]);

before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  for (const k of ['privacy.retention', 'reports.monthly', 'billing.daily', 'members.weekly', 'ops.backup', 'ops.rate']) await cancelJobs(k);
  // one of each trade near Ambattur OT, and a second plumber
  await member('Ravi Kumar', 'plumber'); await member('Suresh Babu', 'plumber'); await member('Senthil Murugan', 'electrician');
  await member('Lakshmi', 'hardware', 'Sri Balaji Hardware'); await member('Fathima', 'medical', 'Nalam Medicals');
});
after(async () => { await app.stop(); });

const phones = new Map<string, string>();
async function person(name: string, agreed = true) {
  const phone = (await (await post('/sim/api/phones', { name })).json()).phone as string;
  if (agreed) { await text(phone, 'hi'); await tap(phone, 'consent:yes:en'); }
  return phone;
}
let n = 0;
async function member(name: string, slug: string, business?: string) {
  const phone = await person(name);
  await q(`insert into members (ref, phone, role, status, full_name, business_name, category_id, location, created_at, updated_at, verified_at)
           values ($1, $2, $3, 'verified', $4, $5, (select id from categories where slug = $6), st_setsrid(st_makepoint($7, 13.1143), 4326)::geography, now(), now(), now())`,
    [`m_f${++n}`, phone, business ? 'shop' : 'worker', name, business ?? null, slug, 80.1548 + n / 2000]);
  phones.set(name, phone);
  return phone;
}
const alertsOf = (reqId: number) => q<any>('select a.id, m.full_name, m.phone from alerts a join members m on m.id = a.member_id where a.request_id = $1 order by a.id', [reqId]);
const now = new Date('2027-01-02T08:08:00Z'); // Saturday 1:38 pm in India

test('"after 4" and "in 2 hours" are times; "after 2 coats" is not', () => {
  const want: Array<[string, string | undefined]> = [['tmrw after 4', 'Sun 3 Jan, after 4:00 pm'], ['after 6', 'Sat 2 Jan, after 6:00 pm'], ['in 2 hours', 'Sat 2 Jan, 3:40 pm'], ['after 1 hour', 'Sat 2 Jan, 2:40 pm'],
    ['tomorrow 10am', 'Sun 3 Jan, 10:00 am'], ['not today, tomorrow', 'Sun 3 Jan, 10:00 am'], ['paint peeling after 2 coats', undefined], ['no water since 2 hours', undefined]];
  for (const [s, l] of want) assert.equal(specificWhen(s, now)?.label, l, s);
  assert.equal(readWhen('after 2 days leak again', now), undefined);
  assert.equal(eveningGone(now), false); assert.equal(eveningGone(new Date('2027-01-02T12:00:00Z')), true);
});

test('late is counted from the time they gave, not from now', () => {
  assert.equal(laterThan('Sat 2 Jan, 5:30 pm', 'will be late by 30 mins', now), '6:00 pm');
  assert.equal(laterThan('3:00 pm', 'one hour late', now), '4:00 pm');
  assert.equal(laterThan('1:00 pm', '30 mins late', now), '2:10 pm', 'that time has passed: from now');
  assert.equal(laterThan('Sun 3 Jan, 10:00 am', 'late by 30 mins', now), 'Sun 3 Jan, 10:30 am');
  assert.equal(laterThan(null, 'late by 30 mins', now), '2:10 pm');
});

test('amounts as people say them', () => {
  const rent: Array<[string, number | undefined]> = [['around 15k', 15000], ['15 to 20k', 20000], ['fifteen thousand', 15000], ['twenty five thousand', 25000], ['15', 15000], ['15,000 per month', 15000], ['10000-12000', 12000], ['below 15000 only', 15000], ['2 bhk', undefined], ['korattur', undefined], ['1', undefined]];
  for (const [s, v] of rent) assert.equal(readAmount(s, 'rent'), v, s);
  const sale: Array<[string, number | undefined]> = [['60', 6e6], ['45L', 4.5e6], ['1.2 crore', 1.2e7], ['50 to 60 lakhs', 6e6], ['4500000', 4.5e6], ['45 lakh negotiable', 4.5e6]];
  for (const [s, v] of sale) assert.equal(readAmount(s, 'sale'), v, s);
});

test('a rent budget in words goes on to the search', async () => {
  const c = await person('Budget Words');
  await text(c, 'need 2 bhk flat for rent in padi');
  assert.match(await said(c), /most you can pay/);
  await text(c, '15 to 20k');
  assert.doesNotMatch(await said(c), /amount as a number/);
});

test('"i dont need a plumber" starts nothing; "i need a plumber" still does', async () => {
  const c = await person('Needs Nobody');
  await text(c, 'i dont need a plumber');
  assert.doesNotMatch(await said(c), /Got it: Plumber/);
  await text(c, 'i dont need a plumber, i need an electrician');
  assert.match(await said(c), /Electrician/);
});

test('with a request open: not urgent, found someone, wrong area, not today', async () => {
  const c = await person('Changes Mind');
  await text(c, 'need plumber today in padi, tap leaking');
  await text(c, 'not urgent');
  assert.doesNotMatch(await said(c), /as urgent\?/);
  await text(c, 'not today, tomorrow');
  assert.match(await said(c), /The time is now \w+ \d+ \w+/);
  await text(c, 'tmrw after 4');
  assert.match(await said(c), /after 4:00 pm/);
  await text(c, 'wrong area, i am in korattur');
  assert.match(await said(c), /near Korattur instead of Padi/);
  await text(c, 'no');
  await text(c, 'i found someone');
  assert.match(await said(c), /Shall we cancel your Plumber request/);
  await text(c, 'yes');
  assert.equal((await reqs(c)).at(-1).status, 'cancelled');
});

test('a worker who is late: the customer hears a later time, and "running late" is asked how late', async () => {
  const c = await person('Waits Long');
  await text(c, 'fan not working need electrician today in ambattur ot');
  const a = (await alertsOf((await reqs(c)).at(-1).id))[0]!;
  await tap(a.phone, `job:avail:${a.id}`);
  await text(a.phone, 'in 3 hours');
  await tap(c, `job:pick:${a.id}`);
  const eta = async () => (await q<any>('select eta from alerts where id = $1', [a.id]))[0].eta as string;
  const first = await eta();
  await text(a.phone, 'will be late by 30 mins');
  assert.equal(await eta(), laterThan(first, '30 mins late'));
  assert.ok((await said(c)).includes(await eta()));
  await text(a.phone, 'running late');
  assert.match(await said(a.phone), /customer is waiting[\s\S]*When can you reach/);
});

const booked = async (name: string) => {
  const c = await person(name);
  await text(c, 'fan not working need electrician today in ambattur ot');
  const r = (await reqs(c)).at(-1), a = (await alertsOf(r.id))[0]!;
  await tap(a.phone, `job:avail:${a.id}`);
  await tap(c, `job:pick:${a.id}`);
  return { c, a, id: Number(r.id) };
};

test('a number after the day, "this evening" when it is over, and ranges', () => {
  const night = new Date('2027-01-02T16:30:00Z'); // 10 pm
  assert.equal(readWhen('tomorrow 8', now)?.label, 'Sun 3 Jan, 8:00 am');
  assert.equal(readWhen('today 8', now)?.label, 'Sat 2 Jan, 8:00 pm');
  assert.equal(readWhen('tomorrow 2 people', now)?.label, 'Sun 3 Jan, 10:00 am', 'people are not an hour');
  assert.equal(readWhen('this evening', night), undefined, 'never tomorrow evening');
  assert.equal(readWhen('tonight', night)?.label, 'Sat 2 Jan, night');
  for (const [s, l] of [['4 to 5', 'Sat 2 Jan, 5:00 pm'], ['between 4 and 5 pm', 'Sat 2 Jan, 5:00 pm'], ['evening 6 to 7', 'Sat 2 Jan, 7:00 pm'], ['tomorrow 10-11', 'Sun 3 Jan, 11:00 am'], ['20 to 30 mins', '2:10 pm']] as const) assert.equal(readEta(s, now), l, s);
});

test('years and sizes as people say them', () => {
  for (const [s, n] of [['6 months', 0], ['18 months', 1], ['2 years 6 months', 2], ['one and half years', 1], ['five years', 5], ['anju varusham', 5], ['10 years', 10], ['since 2020', 7], ['house wiring', undefined]] as const) assert.equal(readYears(s), n, s);
  for (const [s, n] of [['900 sqft approx', 900], ['about 900', 900], ['2 grounds', 4800], ['2400 sft', 2400], ['1,200 sq feet', 1200], ['900.', 900], ['big', undefined], ['padi', undefined]] as const) assert.equal(readSize(s), n, s);
  assert.equal(readAmount('not more than 15k', 'rent'), 15000); assert.equal(readAmount('15 ஆயிரம்', 'rent'), 15000);
});

test('another trade named when asked for the area is what they want, or waits its turn', async () => {
  const c = await person('Other Trade');
  await text(c, 'need plumber today');
  await text(c, 'elctrician ambatur ot');
  assert.equal((await reqs(c)).at(-1).slug, 'electrician');
  const d = await person('Both Trades');
  await text(d, 'need plumber today');
  await text(d, 'and also electrician');
  await text(d, 'padi');
  assert.equal((await reqs(d)).at(-1).slug, 'plumber');
  assert.match(JSON.stringify((await q<any>('select later_need from contacts where phone = $1', [d]))[0]), /electrician/);
});

test('"he came" is not yet a good review; "he broke my fan" is no new booking', async () => {
  const { c, id } = await booked('He Came');
  const outcome = async () => (await q<any>('select outcome from requests where id = $1', [id]))[0].outcome;
  await text(c, 'he came');
  assert.match(await said(c), /is with you[\s\S]*agree the price/);
  assert.equal(await outcome(), null);
  const before = (await reqs(c)).length;
  await text(c, 'he broke my fan');
  assert.match(await said(c), /record a complaint about/);
  await text(c, 'no');
  assert.equal((await reqs(c)).length, before);
  await text(c, 'how much will he charge');
  assert.match(await said(c), /price of the work is between you and the worker/);
  await text(c, 'he came and fixed it');
  assert.equal(await outcome(), 'completed');
});

test('Tamil and Tanglish: urgent is offered, and a plain "vendam" asks to cancel', async () => {
  const c = await person('Vendam');
  await text(c, 'plumber venum padi la');
  await text(c, 'udane venum');
  assert.match(await said(c), /as urgent\?/);
  await text(c, 'illa');
  await text(c, 'vendam');
  assert.match(await said(c), /Shall we cancel your Plumber/);
  await text(c, 'ama');
  assert.equal((await reqs(c)).at(-1).status, 'cancelled');
});

test('language, deleting data and a shop to rent are understood; "3 bhk" keeps the house search', async () => {
  const c = await person('Asks Things');
  await text(c, 'change language');
  assert.deepEqual((await last(c)).buttons.map((b: any) => b.id), ['lang:en', 'lang:ta']);
  await text(c, 'how do i delete my data');
  assert.match(await said(c), /permanently delete/);
  assert.equal((await q('select 1 from contacts where phone = $1', [c])).length, 1, 'only asked');
  const d = await person('Shop To Rent');
  await text(d, 'need shop for rent in padi');
  assert.match(await said(d), /most you can pay/);
  const e = await person('More Rooms');
  await text(e, 'need 2 bhk flat for rent in padi'); await text(e, 'i dont know'); await text(e, '3 bhk');
  const s = (await q<any>('select last_property_search as s from contacts where phone = $1', [e]))[0].s;
  assert.equal(s.bhk, 3); assert.equal(s.area, 'Padi');
});

test('"yes have" from a shop is Available; "found another plumber" asks to cancel', async () => {
  const c = await person('Pipe Buyer');
  await text(c, 'need 2 metre pvc pipe in ambattur ot');
  const a = (await alertsOf((await reqs(c)).at(-1).id))[0]!;
  await text(a.phone, 'yes have');
  assert.equal((await q<any>('select response from alerts where id = $1', [a.id]))[0].response, 'available');
  const d = await person('Found One');
  await text(d, 'need plumber today in padi, tap leaking');
  await text(d, 'found another plumber');
  assert.match(await said(d), /Shall we cancel your Plumber/);
});
