// Found by the live chat check of 2 Jan 2027, with the AI off: a need typed before "I agree" was forgotten when
// anything else was typed after it, and five smaller ones.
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

const kept = async (p: string) => (await q<any>('select pending_inbound as x from contacts where phone = $1', [p]))[0].x?.inbound?.text;
const draft = async (p: string) => (await q<any>('select flow, step, data from conversation_state where phone = $1', [p]))[0];

test('a question, a remark or a voice note under the notice does not replace the need', async () => {
  const c = await person('Uma', false);
  await text(c, 'fan not working in Ambattur, need electrician');
  await text(c, 'is it free?');
  await text(c, 'how much does a plumber cost?');
  await text(c, 'ok when will he come');
  await post(`/sim/api/phones/${c}/inbound`, { kind: 'voice' });
  await tap(c, 'menu:service');
  assert.equal(await kept(c), 'fan not working in Ambattur, need electrician');
  await tap(c, 'consent:yes:en');
  assert.equal((await reqs(c)).at(-1)?.slug, 'electrician');
});

test('an area typed after the need is added to it, and the result is shown; another area corrects it', async () => {
  const c = await person('Deva', false);
  await text(c, 'need 3 metre pvc pipe half inch');
  await text(c, 'Padi');
  assert.equal(await kept(c), 'need 3 metre pvc pipe half inch, Padi');
  await text(c, 'Ambattur');
  assert.match((await outs(c, 2)).map((m) => m.text).join('\n'), /1 verified shop near Ambattur/);
  assert.equal(await kept(c), 'need 3 metre pvc pipe half inch, Ambattur');
  await tap(c, 'consent:yes:en');
  const r = (await reqs(c)).at(-1);
  assert.deepEqual([r?.slug, r?.location_name], ['hardware', 'Ambattur']);
  assert.match(r.description, /3 metre pvc pipe half inch/);
});

test('a new need under the notice still takes the place of the first', async () => {
  const c = await person('Mind Changed', false);
  await text(c, 'need a plumber in Ambattur');
  await text(c, 'fan not working, need electrician in Ambattur');
  await tap(c, 'consent:yes:en');
  assert.deepEqual((await reqs(c)).map((r) => r.slug), ['electrician']);
  const d = await person('Other Option', false);
  await text(d, 'need a plumber in Ambattur');
  await tap(d, 'menu:shop'); // another kind of help, chosen on purpose
  await tap(d, 'consent:yes:en');
  assert.equal((await reqs(d)).length, 0);
  assert.equal((await draft(d)).data.module, 'shop');
});

test('a price said with the listing is not asked again; a size, a deposit or an unlikely number is not the price', async () => {
  const { readPropertyText } = await import('../src/property/readText.js');
  const price = (x: string) => readPropertyText(x)?.budget;
  assert.equal(price('rent out my house 1000 sqft in Padi'), undefined);
  assert.equal(price('rent out my 2bhk flat, rent 12000 advance 50000'), 12000);
  assert.equal(price('rent out my 2bhk flat, 50000 advance, rent 12000'), 12000);
  assert.equal(price('sell my plot 2400 sq ft for 45 lakh'), 4_500_000);
  assert.equal(price('2bhk flat for rent in Padi under 15k'), 15000);
  const o = (await (await post('/sim/api/phones', { name: 'Omar', as: 'owner', place: 'Padi' })).json()).phone as string;
  await text(o, 'I want to rent out my 2bhk house in Padi for 12000');
  let s = await draft(o);
  assert.deepEqual([s.flow, s.step, s.data.price], ['property', 'l_size', 12000]);
  await text(o, 'I want to rent out my house for 12000');
  s = await draft(o);
  if (s.step === 'l_bhk') { await tap(o, 'prop:b:2'); s = await draft(o); }
  assert.equal(s.step, 'l_size');
  await text(o, 'menu');
  await text(o, 'I want to rent out my 2bhk house in Padi, 1000 sqft');
  assert.equal((await draft(o)).step, 'l_price');
});

test('"Choose" tapped after someone was booked by itself is answered; on someone else\'s request it is not', async () => {
  const c = await person('Selvi');
  await text(c, 'fan not working need electrician today in ambattur ot');
  await free(c);
  const r = (await reqs(c)).at(-1), a = (await alertsOf(r.id))[0];
  const { assign } = await import('../src/services/engine.js');
  await assign(Number(r.id));
  const before = (await q('select 1 from messages where phone = $1 and direction = \'out\'', [c])).length;
  await tap(c, `job:pick:${a.id}`);
  assert.equal((await q('select 1 from messages where phone = $1 and direction = \'out\'', [c])).length, before + 1);
  assert.match(await said(c), /Senthil Murugan is already arranged/);
  const other = await person('Stranger'), was = await said(other);
  await tap(other, `job:pick:${a.id}`);
  assert.equal(await said(other), was);
});

test('"join as painter" goes on as a painter; a job is not a name', async () => {
  const c = await person('Gopi');
  await text(c, 'join as painter');
  const m = (await q<any>('select m.id, m.role, c.slug from members m left join categories c on c.id = m.category_id where m.phone = $1', [c]))[0];
  assert.deepEqual([m?.role, m?.slug], ['worker', 'painter']);
  for (const x of ['accountant', 'painter']) { await text(c, x); assert.match(await said(c), /your own full name first/, x); }
  await text(c, 'A C Raman');
  assert.match(await said(c), /Which year were you born/);
});

test('a price question while we are looking says so; without a request it asks for the need', async () => {
  const c = await person('Kumar');
  await text(c, 'evlo aagum?');
  assert.match(await said(c), /Tell me what you need/);
  await text(c, 'pipe leak need plumber today in ambattur ot');
  await text(c, 'evlo aagum?');
  assert.match(await said(c), /free for customers[\s\S]*We are on your Plumber request now/);
  assert.doesNotMatch(await said(c), /Tell me what you need/);
});

test('wording: 1 finger, and an area only once', async () => {
  const { t } = await import('../src/i18n.js');
  assert.match(t('en', 'ask_selfie', { n: 1 }), /holding up 1 finger\./);
  assert.match(t('en', 'ask_selfie', { n: 3 }), /holding up 3 fingers\./);
  const c = await person('Babu');
  await text(c, 'need electrician and also 2 led bulbs 9 watt in korattur');
  const all = (await outs(c, 3)).map((m) => m.text).join('\n');
  assert.match(all, /led bulbs/); assert.doesNotMatch(all, /in korattur in Korattur/i);
});

// ---- second round, 2 Jan 2027
test('"Delete now?" answered in words: yes deletes, ok is asked again, no keeps; also before "I agree"', async () => {
  const gone = async (p: string) => (await q('select 1 from contacts where phone = $1', [p])).length === 0;
  const a = await person('Del Yes'), b = await person('Del Ok'), c = await person('Del No'), d = await person('Del Early', false);
  await text(a, 'delete my data'); await text(a, 'yes'); assert.equal(await gone(a), true);
  await text(b, 'delete my data'); await text(b, 'ok'); assert.equal(await gone(b), false);
  assert.deepEqual((await last(b)).buttons.map((x: any) => x.id), ['delete:yes', 'delete:no']);
  await text(b, 'yes delete it'); assert.equal(await gone(b), true);
  await text(c, 'delete my data'); await text(c, 'no'); await text(c, 'yes'); assert.equal(await gone(c), false, 'a later yes is not about deleting');
  await text(d, 'need a plumber'); await text(d, 'delete my data'); await text(d, 'yes'); assert.equal(await gone(d), true);
});

test('"i fixed it myself no need" asks to cancel, and yes cancels; "not fixed yet" does not', async () => {
  const c = await person('Self Fixer');
  await text(c, 'pipe leak need plumber today in ambattur ot');
  await text(c, 'it is not fixed yet');
  assert.doesNotMatch(await said(c), /cancel your/i);
  await text(c, 'i fixed it myself no need');
  assert.match(await said(c), /Shall we cancel your Plumber request/);
  await text(c, 'yes');
  assert.equal((await reqs(c)).at(-1).status, 'cancelled');
});

test('after house results: another area, and "still available?" are answered', async () => {
  const c = await person('Seeker');
  const o = (await (await post('/sim/api/phones', { name: 'Lister', as: 'owner', place: 'Korattur' })).json()).phone as string;
  await text(o, 'I want to rent out my 2bhk flat in Korattur for 14000');
  await text(o, '900');
  await post(`/sim/api/phones/${o}/inbound`, { kind: 'location', lat: 13.1086, lng: 80.184, name: 'Korattur' });
  await tap(o, 'prop:ph:skip'); await text(o, '-'); await tap(o, 'prop:publish');
  await text(c, '2bhk flat for rent in korattur under 15000');
  await text(c, 'is the first one still available?');
  assert.match(await said(c), /^Yes, it is still listed/);
  await text(c, 'what about padi');
  assert.match(await said(c), /near Padi/);
  await text(c, 'avadi');
  assert.match(await said(c), /near Avadi/);
});

test('job seeker: "i got a job" stops it, a job said first is not asked again; a company\'s "2 drivers" is a driver', async () => {
  const s = (await (await post('/sim/api/phones', { name: 'Jo', as: 'job_seeker', place: 'Ambattur', jobs: 'driver' })).json()).phone as string;
  await text(s, 'i have not got a job yet');
  const before = await said(s);
  await text(s, 'i got a job, stop sending');
  assert.notEqual(await said(s), before);
  assert.doesNotMatch(await said(s), /What do you need help with/);
  const { readRoles } = await import('../src/employment/roles.js');
  assert.deepEqual((await readRoles('need 2 drivers for my company')).roles.map((r) => r.name_en), ['Driver']);
  const n = await person('Mani');
  await text(n, 'any security job near ambattur'); await text(n, 'Mani'); await text(n, '12/05/1992');
  assert.match(await said(n), /Your jobs: Security guard/);
  assert.ok((await last(n)).buttons.some((b: any) => b.id === 'reg:jr:done'));
});

test('"are you a robot" gets an honest answer; a greeting is not part of the job', async () => {
  const c = await person('Polite');
  await text(c, 'Hi, good morning sir, my kitchen tap is leaking, need plumber in ambattur ot');
  assert.match((await reqs(c)).at(-1).description, /^my kitchen tap/i);
  await text(c, 'are you a robot');
  assert.match(await said(c), /automated helper of Household Agent, not a person/);
});

test('no area is assumed: the greetings name none, and an earlier area counts only after a yes', async () => {
  const c = await person('New Here', false);
  for (const x of ['hi', '👍', 'who are you']) { await text(c, x); assert.doesNotMatch(await said(c), /Ambattur|அம்பத்தூர்/, x); }
  const { t } = await import('../src/i18n.js');
  for (const l of ['en', 'ta'] as const) assert.doesNotMatch(t(l, 'welcome') + t(l, 'cl_who'), /Ambattur|அம்பத்தூர்/);
  const p = await person('Back Again');
  await text(p, 'tap leaking need plumber today');
  assert.doesNotMatch(await said(p), /again, like last time/, 'nothing earlier to ask about');
  await text(p, 'Ambattur'); await text(p, 'cancel');
  await text(p, 'need electrician today, fan not working');
  assert.match(await said(p), /^Got it: Electrician · Today\.\nIs it Ambattur again, like last time\?$/);
  assert.deepEqual((await last(p)).buttons.map((b: any) => b.title), ['Yes, Ambattur', 'Another area']);
  assert.equal((await reqs(p)).length, 1, 'nobody is asked before they answer');
  await text(p, 'no');
  assert.match(await said(p), /^Which area are you in\?/);
  await text(p, 'Padi');
  assert.equal((await reqs(p)).at(-1).location_name, 'Padi');
  await text(p, 'cancel');
  await text(p, 'need plumber today, tap leaking');
  assert.match(await said(p), /Is it Padi again/);
  await text(p, 'yes');
  assert.equal((await reqs(p)).at(-1).location_name, 'Padi');
});

test('the area of an earlier house search is asked about too', async () => {
  const c = await person('House Then Plumber');
  await text(c, '2bhk flat for rent in korattur under 15000');
  await text(c, 'need plumber today, tap leaking');
  assert.match(await said(c), /Is it Korattur again, like last time\?/);
  await tap(c, 'svc:where:other');
  assert.equal((await last(c)).kind, 'location_request');
});

test('"no i need some other person" after "Just cancel": the same kind of worker, or something else?', async () => {
  const go = async (name: string) => {
    const c = await person(name), id = await book(c, 'fan not working need electrician today in ambattur ot', 'Senthil Murugan');
    await tap(c, `act:yes:cancel_match:${id}`);
    await text(c, 'no i need some other person');
    assert.match(await said(c), /^Sure\. Do you still need the electrician near Ambattur OT, or is it for something else\?$/);
    assert.deepEqual((await last(c)).buttons.map((b: any) => b.title), ['Yes, Electrician', 'Something else']);
    assert.equal((await reqs(c)).length, 1, 'nobody is asked yet');
    return c;
  };
  const a = await go('Kiran');
  await text(a, 'yes');
  assert.deepEqual((await reqs(a)).map((r) => r.slug), ['electrician', 'electrician']);
  const b = await go('Kiran Two');
  await text(b, 'no');
  assert.match(await said(b), /What do you need help with\?/);
  await tap(b, 'clr:service');
  assert.match(await said(b), /What needs to be done at home/);
  const d = await go('Kiran Three');
  await text(d, 'need plumber, tap leaking');
  assert.match(await said(d), /Plumber/);
});

test('words that say nothing about the job are never passed on as the job', async () => {
  const c = await person('Vague');
  await text(c, 'i need some person');
  await tap(c, 'clr:service');
  assert.doesNotMatch(await said(c), /i need some person/);
  assert.match(await said(c), /What needs to be done at home/);
});
