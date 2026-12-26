// Found by running every chat from start to end (26 stories, 26 Dec 2026), one test per kind, with the AI off:
// the plain rules must get these right by themselves.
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
  await member('Ravi Kumar', 'plumber'); await member('Suresh Babu', 'plumber'); await member('Cool Mani', 'ac'); await member('Paint Das', 'painter'); await member('Senthil Murugan', 'electrician');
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
    [`m_z${++n}`, phone, business ? 'shop' : 'worker', name, business ?? null, slug, 80.1548 + n / 2000]);
  phones.set(name, phone);
  return phone;
}
const alertsOf = (reqId: number) => q<any>('select a.id, m.full_name, m.phone from alerts a join members m on m.id = a.member_id where a.request_id = $1 order by a.id', [reqId]);
async function free(c: string, ...names: string[]) {
  const r = (await reqs(c)).at(-1);
  for (const a of await alertsOf(r.id)) if (!names.length || names.includes(a.full_name)) await tap(a.phone, `job:avail:${a.id}`);
}
/** The customer asks in words, that person is free, and is chosen. */
async function book(c: string, words: string, name: string) {
  await text(c, words);
  await free(c, name);
  const r = (await reqs(c)).at(-1);
  await tap(c, `job:pick:${(await alertsOf(r.id)).find((a) => a.full_name === name)!.id}`);
  assert.equal((await reqs(c)).at(-1).status, 'assigned', `${words}: booked`);
  return Number(r.id);
}

const all = async (phone: string, k = 4) => (await outs(phone, k)).map((m) => String(m.text ?? m.fallbackText ?? '')).join('\n');
const state = async (phone: string) => (await q<any>('select flow, step, data from conversation_state where phone = $1', [phone]))[0] ?? {};

test('a worker answers a job in words: "yes available", "after 2 hours", "not available"; "yes available" again is never "cannot come"', async () => {
  const c = await person('Words Answer');
  await text(c, 'pipe leak need plumber in ambattur ot today');
  const r = (await reqs(c)).at(-1), [ravi, suresh] = [phones.get('Ravi Kumar')!, phones.get('Suresh Babu')!];
  await text(suresh, 'not available today sir');
  await text(ravi, 'i can come after 2 hours');
  const a = await q<any>('select m.full_name, a.response, a.eta from alerts a join members m on m.id = a.member_id where a.request_id = $1', [r.id]);
  assert.equal(a.find((x) => x.full_name === 'Suresh Babu').response, 'declined');
  const mine = a.find((x) => x.full_name === 'Ravi Kumar');
  assert.equal(mine.response, 'available'); assert.match(mine.eta, /\d+:\d\d (am|pm)/);
  assert.doesNotMatch(await all(ravi), /When can you reach/, 'the time was given');
  await text(ravi, 'yes available'); assert.match(await said(ravi), /noted as available/);
  await tap(c, `job:pick:${(await alertsOf(r.id)).find((x) => x.full_name === 'Ravi Kumar').id}`);
  await text(ravi, 'i reached'); assert.match(await all(c, 2), /Ravi Kumar has reached/);
  await text(ravi, 'work finished'); assert.match(await said(ravi), /Good work/);
  await text(c, 'he did the work well');
});

test('after booking: the number again, a message for him, the door number, and the other one who was free', async () => {
  const c = await person('After Booking');
  await text(c, 'tap leaking need plumber today in ambattur ot'); await free(c, 'Ravi Kumar', 'Suresh Babu');
  const r = (await reqs(c)).at(-1);
  await tap(c, `job:pick:${(await alertsOf(r.id)).find((x) => x.full_name === 'Suresh Babu').id}`);
  const sp = phones.get('Suresh Babu')!;
  await text(c, 'can you send me his number again'); assert.match(await said(c), new RegExp(`Suresh Babu: \\+91 ${sp.slice(2, 7)}`));
  await text(c, 'tell him to call me'); assert.match(await said(c), /We have told Suresh Babu: "tell him to call me"/);
  assert.match(await said(sp), /the customer says: tell him to call me/);
  await text(c, 'can he come one hour late'); assert.match(await said(sp), /one hour late/);
  await text(c, 'door no 12, gandhi street'); assert.match(await said(sp), /gandhi street/i);
  assert.equal((await reqs(c)).at(-1).status, 'assigned', 'he stays');
  await text(c, 'actually i want Ravi Kumar'); assert.match(await said(c), /change from Suresh Babu to Ravi Kumar/);
  await tap(c, (await last(c)).buttons[0].id);
  const now = await reqs(c); assert.equal(now.length, 2); assert.equal((await alertsOf(now[1].id))[0].full_name, 'Ravi Kumar');
  await text(c, 'cancel');
});

test('a time, a detail and the address said outright are done at once; the address is only for the person chosen', async () => {
  const c = await person('Outright');
  await text(c, 'need plumber in ambattur ot for tap leak');
  await text(c, 'tomorrow morning 9'); assert.match(await said(c), /The time is now .*9:00 am/);
  await text(c, 'also the flush is not working'); assert.match((await reqs(c))[0].description, /flush/);
  await text(c, 'door no 14 gandhi street, call my wife on 9840012345');
  const r = (await reqs(c))[0];
  assert.match(r.address_note, /gandhi street.*9840012345/i); assert.doesNotMatch(r.description, /gandhi|98400/i);
  assert.match(await said(c), /Only the person you choose will see this/);
  await text(c, 'only tamil speaking person'); assert.equal((await q<any>('select lang from contacts where phone = $1', [c]))[0].lang, 'en');
  await text(c, 'cancel');
});

test('three needs in one message: an AC leak is an AC job; the ones that wait can be listed, dropped, and all stopped', async () => {
  const c = await person('Three Needs');
  await text(c, 'ac water leaking and fan making noise and need painter for one room, padi');
  assert.match(await all(c), /AC mechanic[\s\S]*Electrician[\s\S]*Painter/); assert.equal((await reqs(c))[0].slug, 'ac');
  await text(c, 'cancel the painter'); assert.match(await said(c), /not look for this: Painter/); assert.equal((await reqs(c))[0].status, 'searching');
  await text(c, 'what are my requests?'); assert.match(await said(c), /AC mechanic[\s\S]*Electrician/); assert.doesNotMatch(await said(c), /Painter/);
  await text(c, 'cancel everything'); assert.match(await said(c), /stopped everything/);
  assert.deepEqual((await reqs(c)).map((r) => r.status), ['cancelled']);
});

test('joining: work and shop names are not a person; later, back, stop and cancel keep the answers; a known trade is not asked', async () => {
  const p = await person('Joiner');
  await text(p, 'i am a plumber i want work from you'); assert.equal((await state(p)).flow, 'register');
  await text(p, 'Sri Murugan Stores'); assert.match(await said(p), /own full name first/);
  await text(p, 'Saravanan K'); assert.equal((await state(p)).step, 'birth_year');
  await text(p, 'wrong name i typed'); assert.equal((await state(p)).step, 'name');
  await text(p, 'Saravanan Kumar'); await text(p, '1990');
  assert.equal((await state(p)).step, 'location', 'plumber is known already');
  for (const w of ['i will do later', 'stop', 'cancel']) {
    await text(p, w); assert.match(await said(p), /answers are saved/, w);
    await text(p, 'continue joining'); assert.equal((await state(p)).step, 'location', w);
  }
  assert.equal((await q<any>("select full_name from members where phone = $1", [p]))[0].full_name, 'Saravanan Kumar');
  const s = await person('Seeker'); await text(s, 'any job for me?');
  await text(s, 'my son is 15 he wants work'); assert.match(await said(s), /Nobody under 18/);
  await text(s, 'i want to hire 2 delivery boys'); assert.match(await said(s), /stop joining for now and help you with this/);
});

test('writing to the team: thanks and questions are answered, a house need is offered, small talk stays quiet', async () => {
  const c = await person('Team Writer');
  await text(c, 'support'); await text(c, 'my electricity bill problem'); assert.match(await said(c), /our team has your message/);
  const k = (await outs(c, 99)).length; await text(c, 'ok'); assert.equal((await outs(c, 99)).length, k);
  await text(c, 'when will you reply?'); assert.match(await said(c), /Added, our team sees this too/);
  await text(c, 'thank you'); assert.match(await said(c), /You are welcome/);
  await text(c, 'வீடு வாடகைக்கு வேணும்'); assert.match(await said(c), /start looking for it/);
  await text(c, 'yes'); assert.equal((await state(c)).flow, 'property');
});

test('shop: price and closing time give the number; a closed shop offers others; stars typed as a number are kept', async () => {
  const c = await person('Shop Talk');
  await book(c, 'i want to buy 2 led bulbs and hammer and nails in ambattur ot', 'Lakshmi');
  await text(c, 'how much is it'); assert.match(await said(c), /Sri Balaji Hardware can tell you.*\+91/);
  await text(c, 'shop was closed when i went'); assert.match(await said(c), /ask other shops nearby/);
  const d = await person('Star Giver'); await book(d, 'pipe leak need plumber today in ambattur ot', 'Ravi Kumar');
  await text(d, 'he came and finished the work'); await text(d, '4');
  assert.equal((await q<any>('select rating from requests where seeker_phone = $1', [d]))[0]?.rating, 4);
});

test('the AI speaks as "we", never names a price nobody gave, and what was done stays said as done', async () => {
  const { asWe, noMadeUpPrice } = await import('../src/services/ai.js');
  const { saysTheSame } = await import('../src/conversation/readFirst.js');
  assert.equal(asWe('I am checking. Tell me when I can call.'), 'We are checking. Tell us when we can call.');
  assert.equal(asWe('Electrician help panna naan ready-a irukken.'), 'Electrician help panna naanga ready-a irukkom.');
  assert.match(asWe('Tap "I agree" and I will start.'), /"I agree" and we will/);
  assert.equal(noMadeUpPrice('Rents vary. A 1 BHK is about ₹8,000 to ₹12,000. Shall we look?', 'rent for 1bhk'), 'Rents vary. Shall we look?');
  assert.match(noMadeUpPrice('The house is ₹14,000.', '2 BHK 14,000'), /14,000/);
  assert.equal(saysTheSame('Good, you reached them. Confirm the house first.', 'Thanks, we have told the customer.', ''), false);
});

test('small answers: an area we do not cover, a thief who entered, "?", no to deleting, more of the same houses', async () => {
  const c = await person('Small Ones');
  await text(c, 'can you find someone in anna nagar'); assert.match(await said(c), /not in Anna Nagar yet/i);
  await text(c, '?'); assert.match(await said(c), /we are here/);
  await text(c, 'thief entered the house'); assert.match(await said(c), /112/);
  await text(c, 'delete my data'); await text(c, 'no'); assert.match(await said(c), /nothing was deleted/i);
  assert.equal((await q('select 1 from contacts where phone = $1', [c])).length, 1);
});

test('gate codes and "call me before coming" are only for the person chosen; "he says Monday" keeps the booking', async () => {
  const c = await person('Private Notes');
  await text(c, 'fan not working need electrician today in ambattur ot');
  await text(c, 'gate code is 4521'); await text(c, 'call me before coming');
  const r = (await reqs(c))[0];
  assert.match(r.address_note, /4521[\s\S]*call me before coming/); assert.doesNotMatch(r.description, /4521/);
  await free(c, 'Senthil Murugan'); await tap(c, `job:pick:${(await alertsOf(r.id))[0].id}`);
  await text(c, 'he is saying he will come on monday'); assert.match(await said(c), /stays booked/);
  assert.equal((await reqs(c))[0].status, 'assigned');
});

test('a member asks for a change only the team makes: it is written down; the photo step and the join list let them out', async () => {
  const w = await member('Changer', 'carpenter');
  await text(w, 'i changed my number'); assert.equal((await state(w)).flow, 'support'); assert.match(await said(w), /our team has your message/);
  await text(w, 'customer spoke badly to me'); await text(w, 'i also want new timings'); assert.match(await said(w), /Added/);
  await tap(w, 'sup:end');
  await text(w, 'delete my photo'); assert.doesNotMatch(await said(w), /Send a clear photo/);
  await tap(w, 'pp:start'); await text(w, 'i want plumber for my house in padi'); assert.equal((await reqs(w)).length, 1);
  await text(w, 'cancel');
  const c = await person('Join List'); await tap(c, 'menu:register');
  await text(c, 'no leave it'); assert.match(await said(c), /stopped that/);
  await tap(c, 'menu:register'); await text(c, 'need plumber in padi'); assert.equal((await reqs(c)).length, 1);
});

test('found on the live site (no AI there): a closed job, a house to sell, "leave it", and questions the menu used to answer', async () => {
  const c = await person('Live One');
  await text(c, 'pipe leak need plumber in ambattur ot today');
  const w = (await alertsOf((await reqs(c)).at(-1).id))[0];
  await q("update alerts set response = 'declined' where response is null and id <> $1", [w.id]); // jobs left over from the tests above
  await text(w.phone, 'what is the work?');
  assert.match(await said(w.phone), /waiting for your answer: Plumber[^]*pipe leak/);
  await text(c, 'still waiting'); assert.match(await said(c), /still checking/i);
  await text(c, 'too slow'); assert.match(await said(c), /still checking/i, 'the second time too, never the list of choices');
  await text(c, 'cancel everything');
  await text(w.phone, 'yes available');
  assert.match(await said(w.phone), /closed now/);

  const h = await person('Live House');
  await text(h, 'house for rent in padi 2bhk under 15000');
  await text(h, 'okay i have own house in padi. i need to sell it, can list that here');
  assert.match(await said(h), /list a property/i);
  assert.deepEqual((await last(h)).buttons.map((b: any) => b.title), ['House owner', 'Property broker', 'Menu']);
  await text(h, 'i have own house, want to give it for rent, how');
  await tap(h, 'prop:join:owner');
  assert.match(await all(h, 2), /House owner/, 'joins as an owner at once');
  await text(h, 'stop');
  await text(h, 'no leave it'); assert.match(await said(h), /^Okay/);
  await text(h, '👍'); assert.match(await said(h), /^Okay/);
  await text(h, 'i want my money back'); assert.match(await said(h), /You never pay us/);
  await text(h, 'who can see my details'); assert.match(await said(h), /Only the person you are matched with/);
  await text(h, 'who is the owner of this'); assert.match(await said(h), /We are Household Agent/);
  await text(phones.get('Lakshmi')!, 'i want more customers'); assert.match(await said(phones.get('Lakshmi')!), /every request near you/);
});

test('"tap dripping" is a job, and "worker or item?" is never asked three times', async () => {
  const c = await person('Drip');
  await text(c, 'bathroom tap is dripping whole night'); await text(c, 'ambattur ot');
  assert.equal((await reqs(c)).at(-1)?.slug, 'plumber');
  const d = await person('Kind');
  await text(d, 'need a new tap');
  assert.match(await said(d), /work, or an item/);
  await text(d, 'ambattur ot');
  assert.doesNotMatch(await said(d), /work, or an item/);
});

test('test phones added at the same moment each get their own number', async () => {
  const p = await Promise.all(Array.from({ length: 6 }, (_, i) => person(`Same ${i}`, false)));
  assert.equal(new Set(p).size, 6);
});

test('after a demo time-skip the clock goes back to real time, and a chat goes on as usual', async () => {
  const c = await person('Clock Back');
  await text(c, 'electrician needed in ambattur ot, switch sparking');
  await post('/sim/api/clock/skip', { minutes: 1 });
  await post('/sim/api/clock/skip', { minutes: 60 * 50 });
  await text(c, 'plumber needed in ambattur ot, tap leaking');
  const r = await (await post('/sim/api/clock/real')).json();
  assert.equal(r.offsetMs, 0);
  assert.ok(Math.abs(new Date(r.now).getTime() - Date.now()) < 5000);
  const late = await q("select run_at from jobs where status = 'pending' and type = 'request.round_timeout' and run_at > now() + interval '1 hour'");
  assert.equal(late.length, 0, 'an open request does not wait two days for its next step');
  await free(c);
  await text(c, 'any update?');
  assert.match(await said(c), /free|Tap the one/i);
});

test('a job seeker who types the area after the job goes on; "ok thank you" to our team needs no answer', async () => {
  const c = await person('Seeker Goes On');
  await text(c, 'any driver job for me?'); await text(c, 'Test Seeker'); await text(c, '1995'); await text(c, 'driver');
  await text(c, 'ambattur ot');
  assert.doesNotMatch(await said(c), /Which jobs are you looking for/);
  assert.equal((await q("select location_name from members where phone = $1 and role = 'job_seeker'", [c]))[0].location_name, 'Ambattur OT');

  const s = await person('Team Thanks');
  await text(s, 'support'); await text(s, 'the app shows my old area');
  assert.equal((await post(`/admin/api/support/${s}/reply`, { text: 'It is changed now.' })).status, 200);
  await text(s, 'ok thank you');
  assert.match(await said(s), /You are welcome/);
});

test('joining: an area is not a name, the example fits the trade, and "more jobs" goes on with the same sign-up', async () => {
  const c = await person('Joins Painter');
  await text(c, 'i am a painter i want to join');
  await text(c, 'ambattur ot'); assert.match(await said(c), /your own full name/);
  await text(c, 'Test Kumar'); await text(c, '1990'); await text(c, 'ambattur ot'); await text(c, '5 years');
  assert.match(await said(c), /best at.*house painting/);
  await text(c, 'house painting, putty work');
  assert.match(await said(c), /reference/);
  await text(c, 'i will do later');
  await text(c, 'how do i get more jobs');
  assert.match(await all(c, 2), /reference/);
  assert.equal((await q("select count(*)::int as n from members where phone = $1", [c]))[0].n, 1, 'no second sign-up');
});
