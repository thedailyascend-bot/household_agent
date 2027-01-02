// What customers read about a worker, MY PROFILE, and SUPPORT with its own window on the dashboard. AI off.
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
  await member('Ravi Kumar', 'plumber'); await member('Lakshmi', 'hardware', 'Sri Balaji Hardware');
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

const row = async (phone: string) => (await q<any>('select * from members where phone = $1', [phone]))[0];
const get = async (p: string) => (await fetch(base + p)).json() as Promise<any>;
const chatOf = async (phone: string) => (await get(`/admin/api/support/${phone}`)).messages.map((m: any) => `${m.sender}: ${m.body}`);

test('years and "good at" are read from ordinary words; numbers, links and claims are not shown', async () => {
  const { readYears, cleanSkills } = await import('../src/members/card.js');
  for (const [w, n] of [['8', 8], ['8 years', 8], ['around 12 yrs', 12], ['since 2016', new Date().getFullYear() - 2016], ['fresher', 0], ['many', undefined], ['99', undefined]] as const) assert.equal(readYears(w), n, w);
  assert.equal(cleanSkills('pipe leaks, motor repair. call 98765 43210'), 'pipe leaks, motor repair. call');
  assert.equal(cleanSkills('see www.me.in'), 'see');
  for (const w of ['police verified plumber', 'guaranteed work', '98765 43210']) assert.equal(cleanSkills(w), null, w);
});

test('a worker adds experience and skills in chat; the customer reads them, before and after choosing', async () => {
  const w = phones.get('Ravi Kumar')!, id = (await row(w)).id;
  await text(w, 'my profile');
  assert.match(await said(w), /Ravi Kumar · Plumber[\s\S]*Experience: not added yet[\s\S]*Photo: not added yet/);
  await tap(w, `prof:exp:${id}`); await text(w, 'lots'); assert.match(await said(w), /number of years/);
  await text(w, '8 years'); assert.match(await said(w), /^Saved/);
  await tap(w, `prof:about:${id}`); await text(w, 'certified best'); assert.match(await said(w), /only the work you do/);
  await text(w, 'pipe leaks, bathroom fittings');
  await tap(w, `prof:area:${id}`); await text(w, 'velachery'); assert.match(await said(w), /not in Velachery/);
  await text(w, 'ambattur ot'); assert.match(await said(w), /jobs near Ambattur OT/);
  const c = await person('Reads Card');
  await text(c, 'pipe leak need plumber today in ambattur ot'); await free(c);
  const offer = (await outs(c, 3)).find((m) => m.buttons?.[0]?.id.startsWith('job:pick'));
  assert.match(offer.text, /We have a reply for you\. Ravi Kumar, your plumber, is free[\s\S]*ID Verified[\s\S]*8 years of experience\nGood at: pipe leaks, bathroom fittings\n.*away/);
  await tap(c, offer.buttons[0].id);
  assert.match((await outs(c, 5)).map((m) => m.text ?? '').join('\n'), /We have arranged your plumber, Ravi Kumar\.[\s\S]*8 years of experience[\s\S]*price is agreed directly with Ravi Kumar/);
});

test('someone else cannot change this profile, and a customer has none', async () => {
  const id = (await row(phones.get('Ravi Kumar')!)).id, c = await person('Not A Member');
  await tap(c, `prof:exp:${id}`); assert.match(await said(c), /for members/);
  assert.equal((await row(phones.get('Ravi Kumar')!)).experience_years, 8);
});

test('customer support: a customer writes, it is in its own window, the answer comes back, and done means the chat as usual', async () => {
  const c = await person('Asks Support'), w = phones.get('Ravi Kumar')!;
  await text(c, 'pipe leak need plumber today in ambattur ot');
  await tap(c, 'sup:start'); assert.match(await said(c), /write to a person in our team here[\s\S]*That is all/);
  await text(c, 'i was charged twice, please call me'); assert.match(await said(c), /our team has your message/);
  const customers = await get('/admin/api/support?who=customers'), members = await get('/admin/api/support');
  assert.equal(customers[0].phone, c); assert.equal(customers[0].waiting, true); assert.equal(customers[0].name, 'Asks Support'); assert.equal(customers[0].category, 'Plumber');
  assert.ok(!members.some((x: any) => x.phone === c), 'not among the workers'); assert.ok(!customers.some((x: any) => x.phone === w), 'no worker among the customers');
  const o = await get('/admin/api/overview'); assert.deepEqual([o.customerSupport, o.support], [1, 0]);
  const n = await get('/admin/api/notifications'); assert.equal(n.customers[0].phone, c); assert.equal(n.support.length, 0); assert.equal(n.waiting.customers, 1);
  const d = await get(`/admin/api/support/${c}`); assert.deepEqual(d.members, []); assert.equal(d.requests[0].category, 'Plumber');
  assert.equal((await post(`/admin/api/support/${c}/reply`, { text: 'Sorry, we are checking it.' })).status, 200);
  assert.match(await said(c), /Message from our team: Sorry, we are checking it\./);
  assert.equal((await get('/admin/api/overview')).customerSupport, 0);
  await text(c, 'ok thanks');
  assert.deepEqual(await chatOf(c), ['member: i was charged twice, please call me', 'team: Sorry, we are checking it.', 'member: ok thanks']);
  assert.equal((await post(`/admin/api/support/${c}/close`)).status, 200);
  await text(c, 'menu'); assert.equal((await last(c)).kind, 'list');
  assert.ok((await last(c)).sections[0].rows.some((r: any) => r.id === 'sup:start'), 'Support is in the menu');
});

test('customer support in words, and nobody who did not agree to the privacy notice is written to', async () => {
  for (const words of ['support', 'customer care', 'i want to talk to customer support', 'can i speak to a human']) {
    const c = await person(`Words ${words}`.slice(0, 30));
    await text(c, words); assert.match(await said(c), /write to a person in our team here/, words);
  }
  const t = await person('Tamil Asks'); await text(t, 'TAMIL'); await text(t, 'support'); assert.match(await said(t), /எங்கள் குழுவில் ஒருவரிடம்/);
  const never = (await (await post('/sim/api/phones', { name: 'Never Agreed' })).json()).phone;
  assert.equal((await post(`/admin/api/support/${never}/reply`, { text: 'hello' })).status, 409);
  assert.ok(!(await get('/admin/api/support?who=customers')).some((x: any) => x.phone === never));
});

test('support: their words go to the team, the answer comes back here, and "ok" or "hi" is just talk', async () => {
  const w = phones.get('Lakshmi')!;
  await text(w, 'i want to talk to your team'); assert.match(await said(w), /write to our team here/);
  await text(w, 'please change my shop name to Balaji Pipes'); assert.match(await said(w), /our team has your message/);
  const before = (await outs(w, 50)).length;
  await text(w, 'ok'); await text(w, 'hi');
  assert.equal((await outs(w, 50)).length, before, 'told once, then quiet');
  let list = await get('/admin/api/support');
  assert.equal(list[0].phone, w); assert.equal(list[0].waiting, true);
  assert.equal((await get('/admin/api/overview')).support, 1);
  assert.equal((await get('/admin/api/notifications')).support[0].phone, w);
  assert.equal((await post(`/admin/api/support/${w}/reply`, { text: '  ' })).status, 400);
  assert.equal((await post(`/admin/api/support/${w}/reply`, { text: 'Sure, doing it now.' })).status, 200);
  assert.match(await said(w), /Message from our team: Sure, doing it now\./);
  await text(w, 'thank you');
  assert.deepEqual(await chatOf(w), ['member: please change my shop name to Balaji Pipes', 'member: ok', 'member: hi', 'team: Sure, doing it now.', 'member: thank you']);
  const m = await row(w), hw = (await q<any>("select id from categories where slug = 'plumber'"))[0].id;
  assert.equal((await post(`/admin/api/support/${w}/profile`, { memberId: m.id, category_id: hw })).status, 400, 'a shop is not a plumber');
  assert.equal((await post(`/admin/api/support/${w}/profile`, { memberId: m.id, about: 'call 98765 43210' })).status, 200);
  assert.deepEqual((await (await post(`/admin/api/support/${w}/profile`, { memberId: m.id, business_name: 'Balaji Pipes', experience_years: '12' })).json()).changed.sort(), ['business_name', 'experience_years']);
  assert.equal((await row(w)).business_name, 'Balaji Pipes'); assert.match(await said(w), /updated your details/);
  assert.equal((await post(`/admin/api/support/${w}/close`)).status, 200); assert.equal((await post(`/admin/api/support/${w}/close`)).status, 409);
  await text(w, 'hi'); assert.deepEqual((await last(w)).buttons.map((b: any) => b.id), ['menu:profile', 'menu:service', 'menu:shop'], 'after it is done, "hi" is the greeting again, with their profile');
  list = await get('/admin/api/support'); assert.equal(list.find((x: any) => x.phone === w).status, 'closed');
});

test('writing to the team never hides a job: "I cannot come" still reaches the customer', async () => {
  const w = await member('Mani Vel', 'electrician'), c = await person('Waits At Home');
  await book(c, 'fan not working need electrician today in ambattur ot', 'Mani Vel');
  await text(w, 'support'); await text(w, 'i cannot come today');
  assert.match((await outs(c, 2)).map((m) => m.text).join('\n'), /Mani Vel cannot come/);
  assert.deepEqual(await chatOf(w), []);
});

test('six quiet hours later their words are an ordinary message again', async () => {
  const w = await member('Quiet Kumar', 'carpenter');
  await text(w, 'support');
  await q("update conversation_state set data = '{\"at\": 1}' where phone = $1", [w]);
  await text(w, 'need plumber in ambattur ot');
  assert.deepEqual(await chatOf(w), []); assert.equal((await reqs(w)).length, 1);
});

test('said in words: the one thing they name is asked for, or saved at once if the new value is there', async () => {
  const w = await member('Words Velu', 'painter');
  await text(w, 'i want to change my experience'); assert.match(await said(w), /How many years/);
  await text(w, '10'); assert.equal((await row(w)).experience_years, 10);
  await text(w, 'change my experience to 12 years'); assert.match(await said(w), /^Saved/); assert.equal((await row(w)).experience_years, 12);
  await text(w, 'update my skills'); assert.match(await said(w), /best at/);
  await text(w, 'damp walls'); assert.equal((await row(w)).about, 'damp walls');
  await text(w, 'change my working area to korattur'); assert.match(await said(w), /area to Korattur\?/); await text(w, 'yes'); assert.equal((await row(w)).location_name, 'Korattur');
  await text(w, 'ennoda area change pannanum, ippo padi la iruken'); assert.match(await said(w), /area to Padi\?/); await text(w, 'no');
  assert.equal((await row(w)).location_name, 'Korattur');
  await text(w, 'change my name to Velmurugan'); assert.match(await said(w), /Tell us what to change/);
  assert.deepEqual(await chatOf(w), ['member: change my name to Velmurugan'], 'their words are passed on, not asked again');
});

test('a job alert that comes while they write to the team can be answered in words', async () => {
  const w = await member('Alert Arun', 'ac'), c = await person('Hot Room');
  await text(w, 'support'); await text(w, 'when do i get my first job');
  await text(c, 'ac not cooling need ac mechanic today in ambattur ot');
  await text(w, 'available');
  const r = (await reqs(c)).at(-1);
  assert.equal((await q<any>('select response from alerts where request_id = $1', [r.id]))[0].response, 'available');
  assert.deepEqual(await chatOf(w), ['member: when do i get my first job']);
});

test('the support window is closed without a sign-in', async () => {
  const w = phones.get('Lakshmi')!;
  for (const [p, method] of [['', 'GET'], [`/${w}`, 'GET'], [`/${w}/reply`, 'POST'], [`/${w}/profile`, 'POST'], [`/${w}/trade`, 'POST']] as const)
    assert.equal((await fetch(`${base}/admin/api/support${p}`, { method, redirect: 'manual', headers: { cookie: 'none=1', 'Content-Type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) })).status, 401, p);
});

// ---------------------------------------------------------------- a second kind of work
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const pic = (phone: string) => post(`/sim/api/phones/${phone}/inbound`, { kind: 'image', dataUrl: PNG });
const decide = async (w: string, body: object) => post(`/admin/api/support/${w}/trade`, body);
const tradesIn = async (w: string) => (await get(`/admin/api/support/${w}`)).members[0].trades;

test('a second work: no ID again, details and a proof, the team approves, then those jobs come', async () => {
  const w = await member('Two Trades', 'painter'), files = async () => (await q<any>("select kind, delete_after from member_files where member_id = $1", [(await row(w)).id]));
  await q('update members set experience_years = 9, about = $2 where phone = $1', [w, 'damp walls']);
  await text(w, 'i also do carpenter work'); assert.match(await said(w), /^Carpenter: okay[\s\S]*How many years/);
  await text(w, 'long time'); assert.match(await said(w), /number of years/);
  await text(w, '4 years'); assert.match(await said(w), /What can you do as Carpenter/);
  await text(w, 'door repair, locks'); assert.match(await said(w), /send a proof/);
  await text(w, 'i dont have any'); assert.match(await said(w), /one photo or PDF as proof/);
  assert.equal((await q('select 1 from member_trades')).length, 0, 'nothing is asked of the team without a proof');
  await pic(w); assert.match(await said(w), /Our team will check your Carpenter details/);
  await pic(w); await pic(w); await pic(w); assert.match(await said(w), /enough photos/);
  assert.equal((await files()).length, 3, 'at most three'); assert.ok((await files()).every((f) => f.kind === 'trade_proof'), 'no ID photo is asked');
  await text(w, 'add work'); assert.match(await said(w), /still checking your Carpenter/);

  const inList = (await get('/admin/api/support')).find((x: any) => x.phone === w); assert.ok(inList.waiting && inList.new_work);
  assert.ok((await get('/admin/api/notifications')).support.some((x: any) => x.phone === w && x.new_work));
  const [x] = await tradesIn(w); assert.equal(x.files.length, 3); assert.equal(x.status, 'pending');
  const proof = await fetch(`${base}/admin/api/members/${(await row(w)).id}/files/${x.files[0].id}`); assert.equal(proof.status, 200);
  await proof.arrayBuffer();
  assert.equal((await post(`/admin/api/support/${w}/close`)).status, 409, 'it must be decided, not put away');
  const c = await person('Door Room');
  await text(c, 'need carpenter today in ambattur ot door lock broken');
  assert.ok(!(await alertsOf((await reqs(c)).at(-1).id)).some((a) => a.phone === w), 'no jobs before approval');
  await text(c, 'cancel'); await text(c, 'yes');

  assert.equal((await decide(w, { tradeId: x.id, decision: 'approve' })).status, 400, 'the proof must be looked at');
  assert.equal((await decide(phones.get('Lakshmi')!, { tradeId: x.id, decision: 'approve', checked: true })).status, 404);
  assert.equal((await decide(w, { tradeId: x.id, decision: 'approve', checked: true })).status, 200);
  assert.equal((await decide(w, { tradeId: x.id, decision: 'approve', checked: true })).status, 409, 'once');
  assert.match(await said(w), /Carpenter work is approved/);
  assert.ok((await files()).every((f) => f.delete_after), 'the proof is deleted later, like ID photos');
  assert.equal((await get('/admin/api/support')).find((r: any) => r.phone === w).waiting, false);

  const c2 = await person('Lock Room');
  await text(c2, 'need carpenter today in ambattur ot door lock broken'); await free(c2, 'Two Trades');
  const card = (await outs(c2, 3)).map((m) => m.text).join('\n');
  assert.match(card, /4 years of experience\nGood at: door repair, locks\nAlso does: Painter/); assert.doesNotMatch(card, /damp walls/);
  const c3 = await person('Wall Room');
  await text(c3, 'need painter today in ambattur ot wall paint'); await free(c3, 'Two Trades');
  assert.match((await outs(c3, 3)).map((m) => m.text).join('\n'), /9 years of experience\nGood at: damp walls\nAlso does: Carpenter/);

  await text(w, 'change my carpenter experience to 6 years'); assert.match(await said(w), /^Saved/);
  assert.equal((await tradesIn(w))[0].experience_years, 6); assert.equal((await row(w)).experience_years, 9);
  await text(w, 'i want to change my experience'); assert.match(await said(w), /For which work/);
  await tap(w, `prof:exp:${(await row(w)).id}:0`); await text(w, '10'); assert.equal((await row(w)).experience_years, 10);
  await text(w, 'my profile'); assert.match(await said(w), /Also: Carpenter \(6 years of experience, door repair, locks\)/);
  assert.equal((await decide(w, { tradeId: x.id, decision: 'remove' })).status, 200);
  assert.match(await said(w), /will not get Carpenter jobs/); assert.equal((await tradesIn(w)).length, 0);
});

test('a second work: only after the first is verified; rejected with a reason and asked again; customers are not mixed up', async () => {
  const w = await member('Second Try', 'electrician');
  await q("update members set status = 'pending_review' where phone = $1", [w]);
  await text(w, 'add work'); assert.match(await said(w), /still checking your ID/);
  await q("update members set status = 'verified' where phone = $1", [w]);
  const c = await person('No Member'); await text(c, 'add work'); assert.match(await said(c), /after you join as a worker/);
  await text(w, 'add work'); assert.deepEqual((await last(w)).sections[0].rows.length, 4, 'not their own work');
  await text(w, 'electrician'); assert.match(await said(w), /already get Electrician jobs/);
  await text(w, 'i am electrician and plumber both'); assert.match(await said(w), /^Plumber: okay/);
  await text(w, '2'); await text(w, 'taps'); await pic(w); await tap(w, 'trd:end'); assert.match(await said(w), /tell you here/);
  const [x] = await tradesIn(w);
  assert.equal((await decide(w, { tradeId: x.id, decision: 'reject' })).status, 400, 'a reason is needed');
  assert.equal((await decide(w, { tradeId: x.id, decision: 'reject', reason: 'unclear' })).status, 200); assert.match(await said(w), /proof was not clear/);
  await text(w, 'add work'); await tap(w, `trd:cat:${x.category_id}`); assert.match(await said(w), /^Plumber: okay/);
  await text(w, '2'); await text(w, 'taps'); await pic(w); assert.equal((await tradesIn(w)).length, 1);
  await tap(w, 'trd:end');
  await text(w, 'how to get more jobs'); assert.match(await said(w), /To get more jobs from us/);
  await text(w, 'can i get ac jobs too'); assert.match(await said(w), /still checking your Plumber/);
  for (const s of ['no electricity and i am at home', 'send plumber, i am waiting and no water', 'paint is peeling and i can send a photo'])
    { await text(w, s); assert.doesNotMatch(await said(w), /okay\.\n\nHow many years|still checking your/, s); await text(w, 'menu'); }
  await q("update requests set status = 'cancelled' where seeker_phone = $1", [w]);
  const ta = await member('Tamil Two', 'plumber'); await text(ta, 'எனக்கு பெயிண்டிங் வேலையும் தெரியும்'); assert.match(await said(ta), /Painter: okay|பெயிண்டர்: சரி/);
  // a worker is a customer too: this is a request, not a second work
  await text(w, 'i also need painter in ambattur ot today'); assert.equal((await reqs(w)).at(-1)?.slug, 'painter');
});
