// The problems found by the pretend chats (Plan Doc/Chat_Test_Report.html), one test per kind, with the AI off:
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
const { bareEta } = await import('../src/flows/workerSays.js');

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

test('two bookings: the complaint, the cancel and the status land on the one they name; unclear is asked', async () => {
  const c = await person('Two Bookings');
  const plumb = await book(c, 'pipe leak need plumber today in ambattur ot', 'Ravi Kumar');
  const elec = await book(c, 'fan not working need electrician today in ambattur ot', 'Senthil Murugan');
  await text(c, 'plumber did not come');
  assert.match(await said(c), /Shall we record that Ravi Kumar \(Plumber\) did not come/);
  await text(c, 'no');
  await text(c, 'he was very rude to me');
  const which = await last(c);
  assert.match(which.text, /Who is it about\?/);
  assert.deepEqual(which.buttons.map((b: any) => b.title), ['Senthil Murugan', 'Ravi Kumar', 'None of these']);
  await text(c, 'yes'); // a yes does not say which: nothing is recorded
  assert.equal((await q('select 1 from reports where reporter_phone = $1', [c])).length, 0);
  await text(c, 'he was very rude to me');
  await text(c, 'Ravi Kumar'); // typed instead of tapped
  assert.deepEqual((await q<any>('select request_id, reason from reports where reporter_phone = $1', [c])).map((r) => [Number(r.request_id), r.reason]), [[plumb, 'rude']]);
  await text(c, 'cancel senthil please');
  assert.match(await said(c), /Shall we cancel with Senthil Murugan/);
  await text(c, 'yes');
  const r = (await reqs(c)).find((x) => Number(x.id) === elec);
  assert.equal(r.closed_reason, 'changed_person');
});

test('"where is he" asked twice is not the same answer twice', async () => {
  const c = await person('Still Waiting');
  await book(c, 'tap leaking need plumber today in ambattur ot', 'Ravi Kumar');
  await text(c, 'any update');
  const one = await said(c);
  await text(c, 'any update');
  const two = await said(c);
  assert.notEqual(one, two);
  assert.match(two, /calling once more.*reply YES and we will find someone else/s);
});

test('theft is asked first; a complaint they take back goes to the team', async () => {
  const c = await person('Theft');
  await book(c, 'fan not working need electrician today in ambattur ot', 'Senthil Murugan');
  await text(c, 'he stole my phone');
  assert.match(await said(c), /call 112 now[\s\S]*Senthil Murugan \(Electrician\): theft/);
  assert.equal((await q<any>("select status from members where full_name = 'Senthil Murugan'"))[0].status, 'verified', 'not paused by words alone');
  await text(c, 'yes');
  assert.equal((await q<any>("select status from members where full_name = 'Senthil Murugan'"))[0].status, 'suspended');
  await text(c, 'sorry i lied about him');
  assert.match(await said(c), /tell our team that your complaint about Senthil Murugan was a mistake/);
  await text(c, 'yes');
  assert.match((await q<any>('select review_note from reports where reporter_phone = $1', [c]))[0].review_note, /mistake/);
  assert.equal((await q("select 1 from team_alerts where kind = 'taken_back'")).length, 1);
  await q("update members set status = 'verified', suspended_until = null where full_name = 'Senthil Murugan'");
});

test('everyone asked sees a clean job; the address goes only to the worker chosen; a caste demand is answered', async () => {
  const c = await person('Private Details');
  await text(c, 'pipe leak need plumber today ambattur ot, door no 14 anna street, call my wife 9840012345, only brahmin please');
  const r = (await reqs(c)).at(-1);
  assert.doesNotMatch(r.description, /98400|anna|brahmin/i);
  const all = (await outs(c, 4)).map((m) => m.text).join('\n');
  assert.match(all, /every community/);
  const a = (await alertsOf(r.id))[0]!;
  assert.doesNotMatch(JSON.stringify(await outs(a.phone, 3)), /98400|anna street|brahmin/i);
  await tap(a.phone, `job:avail:${a.id}`); await tap(c, `job:pick:${a.id}`);
  assert.match((await outs(a.phone, 3)).map((m) => m.text ?? '').join('\n'), /Address: door no 14.*anna street/i);
});

test('danger first, before "I agree", and in Tamil when they write in Tamil', async () => {
  const c = await person('Danger', false);
  await text(c, 'cylinder is making hissing sound');
  assert.match(await said(c), /1906/);
  await text(c, 'வீட்டில் கேஸ் வாசனை வருது');
  assert.match(await said(c), /[஀-௿]{4,}[\s\S]*1906/);
  await text(c, 'i want to die, nobody cares');
  assert.match(await said(c), /14416/);
  assert.equal((await reqs(c)).length, 0);
});

test('prescription medicine is not sent to shops', async () => {
  const c = await person('No Prescription');
  await text(c, 'alprazolam 10 strips ambattur ot');
  assert.match(await said(c), /prescription/);
  assert.equal((await reqs(c)).length, 0);
});

test('choosing in words: the other one, a bare yes with two free asks who, a name books that person', async () => {
  const c = await person('Chooses In Words');
  await text(c, 'need plumber in ambattur ot today');
  await free(c, 'Ravi Kumar', 'Suresh Babu');
  await text(c, 'yes');
  assert.match(await said(c), /which one\?/i);
  await text(c, 'not ravi, the other one');
  const r = (await reqs(c)).at(-1);
  assert.equal((await q<any>('select full_name from members where id = $1', [r.assigned_member_id]))[0].full_name, 'Suresh Babu');
});

test('typed yes and no answer the cancel question', async () => {
  const c = await person('Typed Yes');
  await book(c, 'need plumber in ambattur ot today', 'Ravi Kumar');
  await text(c, 'cancel'); await text(c, 'no no keep him');
  assert.equal((await reqs(c)).at(-1).status, 'assigned');
  await text(c, 'cancel'); await text(c, 'yes');
  assert.equal((await reqs(c)).at(-1).status, 'cancelled');
});

test('another trade while searching: change it in one step, or keep it for after', async () => {
  const c = await person('Changes Trade');
  await text(c, 'need plumber in ambattur ot today');
  await text(c, 'sorry need electrician, fan not working');
  assert.match(await said(c), /stop that and look for this instead: Electrician in Ambattur OT/);
  await text(c, 'yes');
  assert.deepEqual((await reqs(c)).map((r) => `${r.slug}:${r.status}`), ['plumber:cancelled', 'electrician:searching']);
  await text(c, 'need plumber also, tap leaking');
  assert.match(await said(c), /Okay, both/);
  await free(c, 'Senthil Murugan');
  await text(c, 'ok');
  assert.deepEqual((await reqs(c)).slice(1).map((r) => `${r.slug}:${r.status}`), ['electrician:assigned', 'plumber:searching'], 'the second starts by itself');
});

test('two needs in one message: first now, the other after it', async () => {
  const c = await person('Two Needs');
  await text(c, 'tap leaking need plumber and also need 2 led bulbs ambattur ot');
  assert.deepEqual((await reqs(c)).map((r) => r.slug), ['plumber']);
  await text(c, 'cancel');
  assert.match((await reqs(c)).map((r) => `${r.slug}:${r.status}`).join(), /plumber:cancelled,electrical/);
});

test('areas: a question gets an answer, a place we do not serve is said at once', async () => {
  const c = await person('Areas');
  await text(c, 'do you cover padi?');
  assert.match(await said(c), /Yes, we cover Padi/);
  await text(c, 'need plumber in velachery');
  assert.match(await said(c), /not in Velachery yet[\s\S]*Korattur/);
  await text(c, 'washing machine not working');
  assert.match(await said(c), /do not have washing machine repair yet/);
  assert.equal((await reqs(c)).length, 0);
});

test('a chosen worker says "can\'t come": the customer is told at once and gets someone else', async () => {
  const c = await person('Left Waiting');
  await book(c, 'need plumber in ambattur ot today', 'Ravi Kumar');
  const r = (await reqs(c)).at(-1);
  const w = (await q<any>('select phone from members where id = $1', [r.assigned_member_id]))[0].phone;
  await text(w, 'sorry bike puncture, i cant come today');
  if (/Which job/.test(await said(w))) await text(w, 'Left Waiting'); // he has other jobs from the tests above
  assert.match(await said(w), /told the customer/);
  assert.match(await said(c), /Ravi Kumar cannot come.*arrange someone else/s);
  await text(c, 'yes');
  const now = (await reqs(c)).at(-1);
  assert.notEqual(Number(now.id), Number(r.id)); assert.equal(now.slug, 'plumber');
  assert.equal((await q('select 1 from alerts a join members m on m.id = a.member_id where a.request_id = $1 and m.phone = $2', [now.id, w])).length, 0, 'not asked again');
});

test('the worker says when they can reach, and the customer sees it', async () => {
  const c = await person('Wants A Time');
  await text(c, 'need plumber in ambattur ot today');
  const r = (await reqs(c)).at(-1);
  const a = (await alertsOf(r.id))[0]!;
  await tap(a.phone, `job:avail:${a.id}`);
  assert.match((await outs(a.phone, 2)).map((m) => m.text ?? '').join(), /When can you reach/);
  await text(a.phone, 'in 45 mins');
  assert.match(await said(c), /can reach you by \d+:\d\d (am|pm)/);
  await tap(c, `job:pick:${a.id}`);
  assert.match((await outs(c, 4)).map((m) => m.text ?? '').join('\n'), /We have arranged your[\s\S]*can reach you by \d+:\d\d/);
  await text(a.phone, 'on the way');
  if (/Which customer/.test(await said(a.phone))) await text(a.phone, 'Wants A Time');
  assert.match(await said(c), /on the way/);
});

test('asked when they can reach, a worker can type the time in the chat in their own way', async () => {
  const c = await person('Types A Time');
  await text(c, 'need plumber in ambattur ot today');
  const a = (await alertsOf((await reqs(c)).at(-1).id))[0]!;
  await tap(a.phone, `job:avail:${a.id}`);
  assert.match((await outs(a.phone, 2)).map((m) => m.text ?? '').join(), /type here the time you can be there, like 5:30 pm/);
  const eta = async () => (await q<any>('select eta from alerts where id = $1', [a.id]))[0].eta;
  await text(a.phone, '4:30');
  assert.match(String(await eta()), /4:30 pm$/);
  assert.match(await said(c), /can reach you by .*4:30 pm/);
  await text(a.phone, 'மாலை 5:30 மணி');
  assert.match(String(await eta()), /5:30 pm$/);
});

test('a bare time is the next one in working hours', () => {
  const now = new Date('2027-01-02T08:08:00Z'); // 1:38 pm in India
  assert.equal(bareEta('5', now), 'Sat 2 Jan, 5:00 pm');
  assert.equal(bareEta('8.30', now), 'Sat 2 Jan, 8:30 pm');
  assert.equal(bareEta('17:30', now), 'Sat 2 Jan, 5:30 pm');
  assert.equal(bareEta('10:30', now), 'Sun 3 Jan, 10:30 am');
  assert.equal(bareEta('45', now), undefined);
});

test('"stop messaging me" is kept: no follow-up is sent; it still answers', async () => {
  const c = await person('Quiet Please');
  await book(c, 'need plumber in ambattur ot today', 'Ravi Kumar');
  await text(c, 'pls stop messaging me');
  assert.match(await said(c), /will not message you on our own/);
  const r = (await reqs(c)).at(-1), before = (await q('select 1 from messages where phone = $1', [c])).length;
  const { send } = await import('../src/messaging/outbox.js');
  assert.equal(await send(c, { kind: 'text', text: 'How was it?' }, { unasked: true }), 'quiet');
  assert.equal((await q('select 1 from messages where phone = $1', [c])).length, before);
  assert.ok(r); await text(c, 'any update?');
  assert.match(await said(c), /Ravi Kumar/);
});

const member1 = async (phone: string) => (await q<any>('select m.*, c.slug from members m left join categories c on c.id = m.category_id where phone = $1 order by m.id desc', [phone]))[0];
test('a job or staff asked for in words starts the right steps at once', async () => {
  const a = await person('Wants Job');
  await text(a, 'i need a driver job');
  assert.equal((await member1(a)).role, 'job_seeker');
  assert.equal((await q('select 1 from member_job_roles x join job_roles r on r.id = x.role_id where x.member_id = $1 and r.slug = \'driver\'', [(await member1(a)).id])).length, 1);
  const b = await person('Wants Staff');
  await text(b, 'i want to hire a driver for my company in ambattur');
  assert.equal((await member1(b)).role, 'employer');
  const d = await person('Young');
  await text(d, 'i am 14 years old need job in shop');
  assert.match(await said(d), /18/); assert.equal(await member1(d), undefined);
  const e = await person('Not A Job');
  await text(e, 'need plumber in padi for a small job in my house');
  assert.equal(await member1(e), undefined); assert.equal((await reqs(e)).length, 1);
});

test('joining with typed answers: role, trade, area, year, experience', async () => {
  const w = await person('Joins Typing');
  await text(w, 'i want to join'); await text(w, 'i do plumbing work');
  assert.equal((await member1(w)).role, 'worker');
  await text(w, 'Kumaran S'); await text(w, 'born in 1990'); await text(w, 'plumbing work');
  assert.equal((await member1(w)).slug, 'plumber');
  await text(w, 'velachery'); assert.match(await said(w), /not in Velachery yet/);
  await text(w, 'near korattur station');
  assert.equal((await member1(w)).location_name, 'Korattur');
  const x = await person('Changes Mind');
  await text(x, 'join'); await tap(x, 'reg:role:worker');
  await text(x, 'actually i need a plumber in padi');
  assert.match(await said(x), /stop joining.*Plumber/);
  await text(x, 'yes');
  assert.equal((await reqs(x))[0].slug, 'plumber');
});

test('agreeing in words; the full notice is sent only once; "only if" and "no" are not a yes', async () => {
  const c = await person('Types Agree', false);
  await text(c, 'anna fan odala electrician venum padi la');
  assert.match(await said(c), /tap I agree/); assert.deepEqual((await last(c)).buttons.map((b: any) => b.title), ['I agree', "I don't agree", 'தமிழ்']);
  await text(c, 'what is this');
  assert.ok((await said(c)).length < 300, 'the short line, not the whole notice');
  await text(c, 'i agree only if you dont store my number');
  assert.equal((await reqs(c)).length, 0);
  await text(c, 'ok i agree');
  assert.equal((await q<any>('select consent_version from contacts where phone = $1', [c]))[0].consent_version !== null, true);
  const n1 = await person('Says No', false);
  await text(n1, 'need plumber padi'); await text(n1, 'i do not agree');
  assert.equal((await reqs(n1)).length, 0);
  const o = await person('Outside', false);
  await text(o, 'need plumber in adyar');
  assert.match((await outs(o, 2)).map((m) => m.text).join('\n'), /not in Adyar yet/);
});

test('Tamil letters are answered in Tamil; the same question is not repeated word for word; "just asking" starts nothing', async () => {
  const c = await person('Writes Tamil');
  await text(c, 'மின்விசிறி ஓடவில்லை, பாடி');
  assert.equal((await reqs(c))[0].location_name, 'Padi'); assert.match(await said(c), /[஀-௿]{3}/);
  const d = await person('Repeats');
  await text(d, 'pipe leaking'); const first = await said(d);
  await text(d, 'near the temple'); const second = await said(d);
  await text(d, 'near the temple'); assert.notEqual(await said(d), second); assert.notEqual(second, first);
  await text(d, 'just asking');
  assert.match(await said(d), /not started anything/); assert.equal((await reqs(d)).length, 0);
});

test('"where is he" three times: the number, then the worker is asked for a time, then someone else is offered', async () => {
  const c = await person('Still Waiting');
  await book(c, 'need electrician in ambattur ot today, fan not working', 'Senthil Murugan');
  await text(c, 'where is he'); assert.match(await said(c), /arranged your [\w ]+, Senthil/);
  await text(c, 'he is late what to do'); assert.match(await said(c), /confirming with Senthil Murugan when they can reach/);
  assert.match(await said(phones.get('Senthil Murugan')!), /customer is waiting/);
  await text(phones.get('Senthil Murugan')!, '20 minutes');
  assert.match(await said(c), /Senthil Murugan.*can reach you by \d/);
  const d = await person('Child Work');
  await text(d, 'i want small boy 12 years for my shop work, less salary');
  assert.match(await said(d), /under 18/);
});

test('small ones: not a plumber but an electrician, fix it myself, a dose question, an OTP, a named complaint', async () => {
  const c = await person('Small Ones');
  await text(c, 'is dolo 650 ok 3 times a day for 5 year old'); assert.match(await said(c), /ask a doctor/);
  await text(c, 'here is my card 4111 1111 1111 1111 otp 8842 take payment'); assert.match(await said(c), /never send card numbers/);
  await text(c, 'need plumber, call 98765 43210 98400 12345'); assert.doesNotMatch(await said(c), /card numbers/);
  await text(c, 'cancel'); await text(c, 'yes');
  await text(c, 'tap leaking in padi but my husband already fixed it'); assert.match(await said(c), /Good that it is fixed/);
  assert.equal((await reqs(c)).length, 0);
  await text(c, 'i dont need plumber, i need electrician in padi'); assert.equal((await reqs(c)).at(-1).slug, 'electrician');
  const d = await person('Buys A Tap');
  await text(d, 'i will fix the tap myself, just need a new tap ambattur ot'); assert.equal((await reqs(d)).at(-1).slug, 'hardware');
  const e = await person('Named');
  await book(e, 'need plumber in ambattur ot', 'Ravi Kumar'); await book(e, 'need electrician in ambattur ot', 'Senthil Murugan');
  await text(e, 'Ravi was very rude to my mother'); assert.match(await said(e), /Ravi Kumar/); assert.doesNotMatch(await said(e), /Senthil/);
});

test('a size typed with the area is kept; a new number for the open request is asked, then passed on', async () => {
  const c = await person('Sizes');
  await text(c, 'need led strip lights for my hall');
  await text(c, '5 metres, ambattur ot');
  const r = (await reqs(c)).at(-1);
  assert.match(r.description, /5 metres/);
  const d = await person('More Taps');
  await text(d, 'need plumber in ambattur ot, 2 taps leaking');
  await text(d, 'sorry plumber for 3 taps');
  assert.match(await said(d), /3 taps/);
  await text(d, 'yes');
  const all = await reqs(d);
  assert.equal(all.length, 1); assert.match(all[0].description, /2 taps.*3 taps/);
});

test('a complaint about someone already swapped lands on them, not on the new person', async () => {
  const c = await person('Swapped');
  await book(c, 'need plumber in ambattur ot', 'Ravi Kumar');
  const old = (await reqs(c)).at(-1).id;
  await text(c, 'find someone else'); await tap(c, `act:yes:change_person_go:${old}`);
  await free(c, 'Suresh Babu');
  const r = (await reqs(c)).at(-1);
  await tap(c, `job:pick:${(await alertsOf(r.id)).find((a) => a.full_name === 'Suresh Babu')!.id}`);
  for (const w of ['ravi was rude to me', 'no not suresh!! i meant ravi. he was the rude one']) { await text(c, w); assert.match(await said(c), /about Ravi Kumar/, w); }
  await text(c, 'yes');
  assert.doesNotMatch(await said(c), /find another/, 'they already have Suresh');
  assert.deepEqual([(await reqs(c))[0].status, (await reqs(c))[0].outcome], ['cancelled', null]);
  assert.deepEqual((await q<any>('select m.full_name from reports x join members m on m.id = x.member_id where x.reporter_phone = $1', [c])).map((x) => x.full_name), ['Ravi Kumar']);
});

test('a plumber and a shop booked: "when will ravi reach" is about Ravi', async () => {
  const c = await person('Bulbs Too');
  await book(c, 'need plumber in ambattur ot', 'Suresh Babu');
  await book(c, 'need to buy 2 pvc pipes in ambattur ot', 'Lakshmi');
  for (const w of ['when will suresh reach? he has not come yet', 'suresh has not come yet. water is still everywhere. when exactly will he reach? i need a time']) { await text(c, w); assert.match(await said(c), /Suresh Babu/, w); }
});

test('agreeing inside a longer message counts; "if I agree" does not', async () => {
  for (const [w, yes] of [['ok ok i agree. plumber today? how much first tell me', true], ['IF I AGREE YOU WILL SEND ANOTHER NO SHOW', false], ['why should i agree to this', false], ['WHAT?? I DONT AGREE? I NEED HINGE FIXED', false],
    ['do i agree to share my id photo?', false], ['does this mean i agree to the selfie?', false], ['so i agree to give aadhaar?', false], ['i agree to share my photo?', false], ['fine, i agree. send plumber', true]] as const) {
    const c = await person(`Agree ${w}`, false);
    await text(c, 'need plumber in ambattur ot'); await text(c, w);
    assert.equal(!!(await q<any>('select consent_version v from contacts where phone = $1', [c]))[0].v, yes, w);
  }
});

test('"sari" is okay, not a saree; "is he coming" is no second booking; nobody chosen yet is said with the names', async () => {
  const c = await person('Sari Sari');
  await text(c, 'Sari, plumber venum ambattur ot la');
  assert.equal((await reqs(c)).at(-1).slug, 'plumber');
  await free(c, 'Ravi Kumar', 'Suresh Babu');
  await text(c, 'any update? is he coming tomorrow?');
  const m = await last(c);
  assert.match(m.text, /Nobody is booked yet/); assert.equal(m.buttons.length, 2); assert.match(m.buttons[0].id, /^job:pick:/);
  await tap(c, m.buttons[0].id);
  await text(c, 'can you confirm ravi is coming today? i still need the tap fixed');
  assert.equal((await reqs(c)).length, 1); assert.match(await said(c), /arranged your [\w ]+, Ravi/);
  await text(c, 'ok fine, just tell me the dose line on the box for kids 5 years'); assert.match(await said(c), /ask a doctor/);
  const d = await person('Saree');
  await text(d, 'need a sari shop in padi'); assert.match(await said(d), /do not have clothes/);
});

test('a Tamil problem with the area in it is not asked for the area again', async () => {
  const c = await person('Tamil Area');
  await text(c, 'மின்விசிறி ஓடவில்லை, பாடி');
  const r = (await reqs(c)).at(-1);
  assert.equal(r?.slug, 'electrician'); assert.equal(r.location_name, 'Padi');
});

test('"when will ravi reach" while an electrician is still being searched: about Ravi; 45L is kept with the AI off', async () => {
  const c = await person('While Searching');
  await book(c, 'need plumber in ambattur ot', 'Ravi Kumar');
  await text(c, 'also need electrician in ambattur ot, fan not working');
  await text(c, 'but first plumber, when will ravi reach? he has not come yet');
  assert.match(await said(c), /arranged your [\w ]+, Ravi Kumar/);
  const d = await person('Flat 45L');
  await text(d, 'buy flat mogappair 45L');
  const st = (await q<any>('select data from conversation_state where phone = $1', [d]))[0]?.data;
  assert.match(JSON.stringify(st ?? {}), /4500000/);
});

test('"no one responding ?" then "yes pls fast": someone else is looked for at once, and no complaint is recorded', async () => {
  for (const [i, yes] of ['yes pls fast', 'Yes please, quickly', 'ok do it', 'seri venum', 'ஆமா சீக்கிரம்'].entries()) {
    const c = await person(`Yes Fast ${i}`);
    const id = await book(c, 'tap leaking need plumber today in ambattur ot', 'Ravi Kumar');
    await text(c, 'no one responding ?');
    assert.match(await said(c), /Ravi Kumar is not answering you\?[\s\S]*\n\nOr shall we find someone else near you now\?/);
    await text(c, yes);
    const all = await reqs(c);
    assert.equal(all.find((r) => Number(r.id) === id).closed_reason, 'changed_person', yes);
    assert.equal(all.at(-1).status, 'searching', yes);
    assert.notEqual(Number(all.at(-1).id), id);
    assert.equal((await q('select 1 from reports where reporter_phone = $1', [c])).length, 0);
  }
});

test('a plain "ok" after the phone number drops nobody; "yes" there is asked first; with nobody else near, the person stays', async () => {
  const c = await person('Only Okay');
  const id = await book(c, 'tap leaking need plumber today in ambattur ot', 'Ravi Kumar');
  const status = async () => (await reqs(c)).find((r) => Number(r.id) === id).status;
  await text(c, 'any update');
  await text(c, 'ok');
  assert.equal(await status(), 'assigned');
  await text(c, 'any update');
  await text(c, 'ok thanks');
  assert.equal(await status(), 'assigned');
  const d = await person('Nobody Else');
  const only = await book(d, 'ac not cooling need ac mechanic today in korattur', 'Manikandan').catch(() => 0);
  if (only) {
    await text(d, 'no one responding ?');
    await text(d, 'yes pls fast');
    assert.match(await said(d), /only verified AC mechanic/);
    assert.equal((await reqs(d)).find((r) => Number(r.id) === only).status, 'assigned');
  }
});

test('"why did he not come?" and "how long will it take?" are answered, not turned into a complaint', async () => {
  const c = await person('Asks Why');
  await book(c, 'tap leaking need plumber today in ambattur ot', 'Ravi Kumar');
  await text(c, 'how long will it take?');
  assert.match(await said(c), /arranged your plumber, Ravi Kumar/);
  await text(c, 'why did he not come?');
  assert.match(await said(c), /^We do not know the reason yet\./);
  await text(c, 'why did he not come?'); // asked again: other words, the same honest answer
  assert.match(await said(c), /^We do not know the reason yet\. We cannot see where/);
  assert.equal((await q('select 1 from reports where reporter_phone = $1', [c])).length, 0);
});

test('no message of ours says sorry or "did not understand", in English or Tamil; the AI\'s are cleaned too', async () => {
  const { readFileSync } = await import('node:fs');
  assert.doesNotMatch(readFileSync(new URL('../src/i18n.ts', import.meta.url), 'utf8'), /: '[^'\n]*(\bsorry\b|apolog|did not understand|மன்னிக்கவும்)/i);
  const { noSorry } = await import('../src/services/ai.js');
  for (const [from, to] of [
    ['Sorry, we do not have that yet.', 'We do not have that yet.'],
    ["I'm sorry to hear that, and we want to put it right. What went wrong?", 'We want to put it right. What went wrong?'],
    ['We are sorry you are still waiting. Please call once more.', 'Please call once more.'],
    ["I didn't catch what you need there. Tell us a repair or an item.", 'Tell us a repair or an item.'],
    ['Sorry, I did not understand that.', ''],
    ['மன்னிக்கவும், அது இன்னும் இல்லை.', 'அது இன்னும் இல்லை.'],
    ['Tamil la pesanum-na, "language_tamil" nu sollunga.', ''],
    ['Yes, Sunday too.\nTell us your area.', 'Yes, Sunday too.\nTell us your area.'],
  ] as const) assert.equal(noSorry(from), to);
});
