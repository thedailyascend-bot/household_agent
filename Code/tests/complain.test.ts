// A complaint in the customer's own words is handled in the chat: no "which request?" list, no reasons list.
// Sorry, asked first with the person's name, recorded on yes, then "Shall we find another carpenter?" answered with a typed yes.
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
const { reasonFrom } = await import('../src/safety/complain.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const text = (phone: string, t: string) => post(`/sim/api/phones/${phone}/inbound`, { kind: 'text', text: t });
const tap = (phone: string, id: string) => post(`/sim/api/phones/${phone}/inbound`, { kind: 'choice', id, title: id });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const lastOut = async (phone: string) => (await q<any>("select body from messages where phone = $1 and direction = 'out' order by id desc limit 1", [phone]))[0].body;
const reqs = (phone: string) => q<any>('select * from requests where seeker_phone = $1 order by id', [phone]);

before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  for (const k of ['privacy.retention', 'reports.monthly', 'billing.daily', 'members.weekly', 'ops.backup', 'ops.rate']) await cancelJobs(k);
});
after(async () => { await app.stop(); });

async function person(name: string) {
  const phone = (await (await post('/sim/api/phones', { name })).json()).phone as string;
  await text(phone, 'hi'); await tap(phone, 'consent:yes:en');
  return phone;
}
let n = 0;
async function carpenter(name: string) {
  const phone = await person(name);
  await q(`insert into members (ref, phone, role, status, full_name, category_id, location, created_at, updated_at, verified_at)
           values ($1, $2, 'worker', 'verified', $3, (select id from categories where slug = 'carpenter'), st_setsrid(st_makepoint(80.184, 13.1086), 4326)::geography, now(), now(), now())`,
    [`m_c${++n}`, phone, name]);
  return phone;
}
/** The customer is matched with Joseph. */
async function matched(c: string, joseph: string) {
  await text(c, 'door hinge broken, need carpenter'); await text(c, 'Korattur');
  const r = (await reqs(c)).at(-1);
  const a = (await q<any>('select a.id from alerts a join members m on m.id = a.member_id where a.request_id = $1 and m.phone = $2', [r.id, joseph]))[0];
  await tap(joseph, `job:avail:${a.id}`);
  await tap(c, `job:pick:${a.id}`);
  assert.equal((await reqs(c)).at(-1).status, 'assigned');
  return r;
}

test('reasons from plain words; a new need is not a complaint', () => {
  assert.equal(reasonFrom('he was not contacted us , and not atting the phone'), 'no_show');
  assert.equal(reasonFrom('nobody came till now'), 'no_show');
  assert.equal(reasonFrom('he charged me double'), 'overcharged');
  assert.equal(reasonFrom('avaru varala'), 'no_show');
  assert.equal(reasonFrom('he was very rude'), 'rude');
  for (const good of ['he was not rude at all', 'came on time, never late', 'did not ask extra money', 'he didn\'t charge double', 'no complaints about him', 'he did not come late'])
    assert.equal(reasonFrom(good), undefined, good);
});

test('"he did not come, not picking the phone": sorry, recorded, then a typed yes finds another carpenter', async () => {
  const joseph = await carpenter('Joseph');
  const c = await person('Complaining Customer');
  const r = await matched(c, joseph);
  await carpenter('Arun'); // someone else nearby

  await text(c, 'he was not contacted us , and not atting the phone');
  const asked1 = await lastOut(c);
  assert.match(asked1.text, /Shall we record that Joseph \(Carpenter\) did not come or answer\?/);
  assert.equal((await q('select 1 from reports where request_id = $1', [r.id])).length, 0, 'nothing on record before the yes');
  await text(c, 'yes');
  const reply = await lastOut(c);
  assert.equal(reply.kind, 'text', 'no lists, no buttons');
  assert.match(reply.text, /Thank you for telling us\. We have noted that Joseph did not come or answer/);
  assert.match(reply.text, /Shall we find another Carpenter near Korattur for you\? Just reply yes or no\./);
  const [rep] = await q<any>('select reason, status from reports where request_id = $1', [r.id]);
  assert.equal(rep.reason, 'no_show');
  assert.equal((await reqs(c)).at(-1).outcome, 'no_show');

  await text(c, 'yes');
  const all = await reqs(c);
  assert.equal(all.length, 2, 'asked again');
  const asked = await q<any>('select m.full_name from alerts a join members m on m.id = a.member_id where a.request_id = $1', [all[1].id]);
  assert.ok(asked.length >= 1);
  assert.ok(!asked.some((x) => x.full_name === 'Joseph'), 'never the person reported');
});

test('"no response", however it is typed, is read as not answering; other sentences with those words are not', () => {
  for (const bad of ['no resonpone', 'they not revice the calls and rosponce from them', 'no response', 'not responding', 'he is not recieving my call', 'no reply from him',
    'not replaying to my msg', 'phone not reachable', 'call not connecting to him', 'i cannot reach him', 'they did not anser', 'not pic the call', 'no responce till now',
    'avar phone edukka matengiraru', 'response illa', 'அவர் பதில் இல்லை', 'i did not receive any call from him'])
    assert.equal(reasonFrom(bad), 'no_show', bad);
  for (const fine of ['he is responsible', 'not a bad response, good work', 'i could not attend his call', 'i did not receive his call', 'no problem, he responded fast', 'did not receive the bill', 'please review my request', 'fan not working'])
    assert.equal(reasonFrom(fine), undefined, fine);
  assert.equal(reasonFrom('he took advance and no response'), 'advance_payment');
});

test('the real chat: "no resonpone", Find someone else, then "they not revice the calls": always about that person', async () => {
  const joseph = (await q<any>("select phone from members where full_name = 'Joseph'"))[0].phone;
  const c = await person('No Response Customer');
  const r = await matched(c, joseph);
  await text(c, 'no resonpone');
  assert.match((await lastOut(c)).text, /Shall we record that Joseph \(Carpenter\) did not come or answer\?/);
  await tap(c, `act:yes:change_person:${r.id}`);
  assert.match((await lastOut(c)).text, /Shall we arrange someone else/);
  await text(c, 'they not revice the calls and rosponce from them');
  assert.match((await lastOut(c)).text, /Shall we record that Joseph \(Carpenter\) did not come or answer\?/);
  assert.equal((await q('select 1 from reports where request_id = $1', [r.id])).length, 0, 'nothing on record before the yes');
  await text(c, 'yes');
  assert.match((await lastOut(c)).text, /Shall we find another Carpenter near Korattur/);
  await text(c, 'yes');
  assert.equal((await reqs(c)).length, 2, 'others are asked');
  // now others are being asked: "no response" is about this search, not a complaint about anyone
  await text(c, 'no response');
  assert.doesNotMatch(JSON.stringify(await lastOut(c)), /Shall we record|What do you need help with/);
});

test('words nobody can read, twice, about the person: asked about them, never "what do you need help with?"', async () => {
  const joseph = (await q<any>("select phone from members where full_name = 'Joseph'"))[0].phone;
  const c = await person('Unclear Customer');
  await matched(c, joseph);
  await text(c, 'zzqq hmm');
  assert.match((await lastOut(c)).text, /Is this about Joseph/);
  await text(c, 'they zzqq the bbrr');
  assert.match((await lastOut(c)).text, /Do you want us to record a complaint about Joseph\?/);
  await tap(c, 'act:no');
  await text(c, 'ac remote not responding');
  assert.doesNotMatch(JSON.stringify(await lastOut(c)), /Shall we record/);
});

test('"no" drops the offer; anything else is handled as usual', async () => {
  const joseph = (await q<any>("select phone from members where full_name = 'Joseph'"))[0].phone;
  const c = await person('Second Customer');
  await matched(c, joseph);
  await text(c, 'he charged me double the price');
  assert.match((await lastOut(c)).text, /Shall we record a complaint about Joseph \(Carpenter\): overcharged\?/);
  await text(c, 'yes');
  const reply = await lastOut(c);
  assert.match(reply.text, /noted it against Joseph \(overcharged\)/);
  await text(c, 'no');
  assert.match((await lastOut(c)).text, /Okay, nothing was done/);
  assert.equal((await reqs(c)).length, 1);
});

test('"water not coming" with a match open is a new need, not a complaint', async () => {
  const joseph = (await q<any>("select phone from members where full_name = 'Joseph'"))[0].phone;
  const c = await person('Third Customer');
  await matched(c, joseph);
  await text(c, 'water not coming in kitchen tap, need plumber');
  assert.equal((await q('select 1 from reports where reporter_phone = $1', [c])).length, 0);
});

test('"yeah i got the items" / "work is done": recorded as went well, then the stars', async () => {
  const joseph = (await q<any>("select phone from members where full_name = 'Joseph'"))[0].phone;
  const c = await person('Happy Customer');
  const r = await matched(c, joseph);
  await text(c, 'yeah he came and the work is done');
  const m = await lastOut(c);
  assert.equal(m.kind, 'list');
  assert.match(m.text, /Glad it went well\. How many stars for Joseph\?/);
  assert.equal((await reqs(c)).at(-1).outcome, 'completed');
  await tap(c, `fu:rate:${r.id}:5`);
  assert.equal((await reqs(c)).at(-1).rating, 5);
  // "not done" is not good news
  const c2 = await person('Unhappy Customer');
  await matched(c2, joseph);
  await text(c2, 'work is not done yet');
  assert.equal((await reqs(c2)).at(-1).outcome, null);
});

test('shop: "yeah i got the items" records that the shop had it, then the stars', async () => {
  const joseph = (await q<any>("select phone from members where full_name = 'Joseph'"))[0].phone;
  const c = await person('Shop Customer');
  const r = await matched(c, joseph);
  await q("update requests set module = 'shop' where id = $1", [r.id]); // the same answer path as a shop match
  await text(c, 'yeah i got the items');
  const m = await lastOut(c);
  assert.match(m.text, /Glad they had it\. How many stars for the shop\?/);
  const after = (await reqs(c)).at(-1);
  assert.equal(after.stock_feedback, 'had_it');
  assert.equal(after.outcome, 'completed');
});

test('members who do well hear it: confirmed job and 4-5 stars get a positive note; low stars send nothing', async () => {
  const joseph = (await q<any>("select phone from members where full_name = 'Joseph'"))[0].phone;
  const c = await person('Praising Customer');
  const r = await matched(c, joseph);
  await text(c, 'yeah he came and the work is done');
  assert.match((await lastOut(joseph)).text, /Good news: a customer said your Carpenter job went well\. Well done, this raises your score\./);
  await tap(c, `fu:rate:${r.id}:5`);
  assert.match((await lastOut(joseph)).text, /Good news: a customer gave you 5 stars for "door hinge broken, need carpenter"\. Thank you, keep it up!/);
  const notes = await q<any>('select note from contact_memory where phone = $1 order by id', [joseph]);
  assert.ok(notes.some((x) => /confirmed their job went well/.test(x.note)) && notes.some((x) => /gave them 5 stars/.test(x.note)));

  const c2 = await person('Grumpy Customer');
  const r2 = await matched(c2, joseph);
  await text(c2, 'yeah he came and the work is done');
  const before = (await q<any>("select count(*)::int as n from messages where phone = $1 and direction = 'out'", [joseph]))[0].n;
  await tap(c2, `fu:rate:${r2.id}:2`);
  const after = (await q<any>("select count(*)::int as n from messages where phone = $1 and direction = 'out'", [joseph]))[0].n;
  assert.equal(after, before, 'no message for a low rating');
});

test('a shop the customer says had the items is praised', async () => {
  const joseph = (await q<any>("select phone from members where full_name = 'Joseph'"))[0].phone;
  const c = await person('Shop Praiser');
  const r = await matched(c, joseph);
  await q("update requests set module = 'shop' where id = $1", [r.id]);
  await tap(c, `fb:stock:yes:${r.id}`);
  assert.match((await lastOut(joseph)).text, /Good news: a customer confirmed you had "door hinge broken, need carpenter"\. Well done/);
});
