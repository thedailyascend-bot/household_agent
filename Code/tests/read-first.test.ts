// The AI reads what a person wrote or tapped, and the fixed answer prepared for it, before the answer goes out,
// about two seconds later. Prices, links, safety, joining and a person's own half of the daily calls are left alone.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';

Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '', META_PHONE_NUMBER_ID: '', META_WABA_ID: '',
  META_ACCESS_TOKEN: '', META_APP_SECRET: 'x', META_VERIFY_TOKEN: 'x', RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', ANTHROPIC_API_KEY: 'test-key',
});
const realFetch = globalThis.fetch;
let answer: { send: string; text?: string } | null = null;
let slow = 0;
const read: string[] = [];
globalThis.fetch = (async (url: any, init?: any) => {
  if (!String(url).startsWith('https://api.anthropic.com/')) return realFetch(url, init);
  const body = JSON.parse(init.body);
  if (body.tools?.[0]?.name !== 'answer' || !answer) return new Response('{"error":{"message":"test: off"}}', { status: 503 });
  read.push(body.messages[0].content);
  if (slow) await new Promise((r) => setTimeout(r, slow));
  return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 't', name: 'answer', input: answer }], stop_reason: 'tool_use', usage: { input_tokens: 600, output_tokens: 40 } }),
    { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const config = (await import('../src/config.js')).config as { replyPauseMs: number };
const { saysTheSame } = await import('../src/conversation/readFirst.js');
let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
});
after(async () => { await app.stop(); globalThis.fetch = realFetch; });

const q = async <T = any>(sql: string, p: unknown[] = []) => (await (await getDb()).query<T>(sql, p)).rows;
async function post(path: string, body: object = {}): Promise<any> {
  const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw new Error(JSON.stringify(j));
  return j;
}
const inbound = (p: string, b: object) => post(`/sim/api/phones/${p}/inbound`, b);
const tap = (p: string, id: string, title: string) => inbound(p, { kind: 'choice', id, title });
const last = async (p: string) => (await q<any>("select body from messages where phone = $1 and direction = 'out' order by id desc limit 1", [p]))[0].body;
async function person(name: string): Promise<string> {
  await q('delete from ai_answers'); // saved answers would be used again
  const { phone } = await post('/sim/api/phones', { name });
  await inbound(phone, { kind: 'text', text: 'hi' });
  await tap(phone, 'consent:lang:en', 'English');
  await tap(phone, 'consent:yes:en', 'I agree');
  return phone;
}
const plumber = async () => (await q<any>("select id from categories where slug = 'plumber'"))[0].id;
const SAME = 'Plumber, sure. What is the problem? For example: tap leaking, sink blocked, motor not working.';

test('a tapped button is read too: better words go out, the buttons stay', async () => {
  answer = null;
  const p = await person('Tapper');
  answer = { send: 'new', text: SAME };
  read.length = 0;
  await tap(p, `svc:cat:${await plumber()}`, 'Plumber');
  assert.equal(read.length, 1);
  assert.match(read[0], /They now said or tapped: """Plumber"""/);
  assert.match(read[0], /Prepared answer: """Plumber, okay\. What is the problem\?/);
  const m = await last(p);
  assert.equal(m.text, SAME);
  assert.deepEqual(m.buttons, [{ id: 'skip:', title: 'Skip' }]);
  // Skip goes on to the next question, and the old button later does no harm
  answer = { send: 'same' };
  await tap(p, 'skip:', 'Skip');
  assert.match((await last(p)).text, /When/i);
  await tap(p, 'skip:', 'Skip');
  assert.match((await last(p)).text, /When/i);
  assert.equal((await q<any>('select step from conversation_state where phone = $1', [p]))[0].step, 'when', 'tapped twice: nothing is lost');
  assert.equal((await q("select 1 from requests where seeker_phone = $1", [p])).length, 0);
});

test('nothing goes out changed when the AI is off, says "same", or changes the meaning', async () => {
  const ours = 'Plumber, okay. What is the problem? One line is enough, for example: tap leaking, sink blocked, motor not working.';
  for (const [i, a] of [null, { send: 'same' }, { send: 'new', text: 'Plumber will come in 10 minutes. What is the problem?' }, { send: 'new', text: 'We have booked it for ₹200. What is the problem?' }].entries()) {
    answer = null;
    const p = await person(`Same ${i}`);
    answer = a;
    await tap(p, `svc:cat:${await plumber()}`, 'Plumber');
    assert.equal((await last(p)).text, ours);
  }
});

test('the check on the words', () => {
  const ours = 'Which area are you in? Type it (like Ambattur or Padi) or share your location.';
  assert.equal(saysTheSame('Okay, and which area? You can type it, like Ambattur or Padi, or share your location.', ours, ''), true);
  assert.equal(saysTheSame('Which area are you in, Korattur?', ours, ''), false, 'other places');
  assert.equal(saysTheSame('Tell us your area, like Ambattur or Padi.', ours, ''), false, 'the question is gone');
  assert.equal(saysTheSame('எந்தப் பகுதி? Ambattur or Padi', ours, ''), false, 'other language');
  assert.equal(saysTheSame('Okay. We stopped the messages.', 'Send START to get messages again.', ''), false, 'the word to send is gone');
  assert.equal(saysTheSame('Shall we look for an electrician?', 'Shall we look?', ''), false, 'a kind of work nobody named');
});

test('another worker tapped on the older list: the request changes to that one', async () => {
  answer = null;
  const p = await person('Changer');
  const el = (await q<any>("select id from categories where slug = 'electrician'"))[0].id;
  await tap(p, `svc:cat:${await plumber()}`, 'Plumber');
  await tap(p, `svc:cat:${el}`, 'Electrician');
  assert.match((await last(p)).text, /^Electrician, okay\. What is the problem\?/);
  await inbound(p, { kind: 'text', text: '-' });
  await tap(p, 'svc:when:now', 'Right now');
  assert.match((await last(p)).text, /Electrician/);
  await tap(p, 'svc:when:today', 'Today');
  const s = (await q<any>('select data, step from conversation_state where phone = $1', [p]))[0];
  assert.deepEqual([s.step, Number(s.data.categoryId), s.data.urgency], ['where', Number(el), 'today']);
});

test('a kind of job typed under the Jobs question is a job, not a home service', async () => {
  answer = null;
  const p = await person('Jobs');
  await tap(p, 'menu:jobs', 'Jobs');
  await inbound(p, { kind: 'text', text: 'driver' });
  const m = await last(p);
  assert.match(m.text, /noted\. Are you looking for this job yourself, or hiring/);
  assert.deepEqual(m.buttons.map((b: any) => b.id), ['jobs:join:job_seeker', 'jobs:join:employer']);
});

test('joining, prices and danger are never sent to it', async () => {
  answer = null;
  const p = await person('Joiner');
  answer = { send: 'new', text: 'Something else entirely?' };
  read.length = 0;
  await tap(p, 'menu:register', 'Join as a member');
  await tap(p, 'reg:role:worker', 'Worker');
  await inbound(p, { kind: 'text', text: 'Kumar Selvam' });
  assert.equal(read.length, 0);
  const g = await person('Danger');
  read.length = 0;
  config.replyPauseMs = 5000;
  const t0 = Date.now();
  await inbound(g, { kind: 'text', text: 'gas leak in my kitchen' });
  config.replyPauseMs = 0;
  assert.equal(read.length, 0);
  assert.ok(Date.now() - t0 < 4000, 'danger does not wait');
});

test('leaving a private part: the last message and what was said there stay away from the AI', async () => {
  answer = null;
  const p = await person('Leaver');
  answer = { send: 'same' };
  read.length = 0;
  await tap(p, 'menu:register', 'Join as a member');
  await tap(p, 'reg:role:worker', 'Worker');
  await inbound(p, { kind: 'text', text: 'Kumar Selvam' });
  await inbound(p, { kind: 'text', text: '1987' });
  await inbound(p, { kind: 'text', text: 'MENU' });
  assert.equal(read.length, 0);
  await tap(p, 'menu:service', 'Find a worker');
  assert.equal(read.length, 1);
  assert.doesNotMatch(read[0], /Kumar|Selvam|1987/);
  // the note of an appeal and the last words to the team end those parts too
  await q("insert into conversation_state (phone, flow, step, data, updated_at) values ($1, 'appeal', 'note', '{}', now()) on conflict (phone) do update set flow = 'appeal', step = 'note', data = '{}'", [p]);
  read.length = 0;
  await inbound(p, { kind: 'text', text: 'my neighbour Mani lied about me' });
  assert.equal(read.length, 0);
  await q('delete from ai_answers'); // with that part hidden the chat looks the same as before: the saved answer would be used
  await tap(p, 'menu:service', 'Find a worker');
  assert.equal(read.length, 1);
  assert.doesNotMatch(read[0], /neighbour|Mani/);
});

test('listing a place: Skip leaves the size and the line out; on a listing already up nothing is wiped', async () => {
  answer = null;
  const { phone: o } = await post('/sim/api/phones', { name: 'Gopal', as: 'owner', place: 'Ambattur OT' });
  await tap(o, 'prop:go:list', 'List my property');
  await tap(o, 'prop:lp:rent', 'For rent');
  await tap(o, 'prop:t:house', 'House');
  await tap(o, 'prop:b:2', '2 BHK');
  await inbound(o, { kind: 'text', text: '14000' });
  assert.deepEqual((await last(o)).buttons.map((b: any) => b.id), ['skip:']);
  await tap(o, 'skip:', 'Skip');
  assert.equal((await last(o)).kind, 'location_request');
  await inbound(o, { kind: 'text', text: 'Padi' });
  await tap(o, 'prop:ph:skip', 'Skip');
  await tap(o, 'skip:', 'Skip');
  await tap(o, 'prop:publish', 'Publish');
  const l = async () => (await q<any>('select id, property_id, size_sqft, description from listings order by id desc limit 1'))[0];
  const { id, property_id } = await l();
  assert.ok(property_id);
  await q("update listings set size_sqft = 900, description = 'near the bus stand' where id = $1", [id]);
  for (const f of ['size', 'desc']) {
    await q("insert into conversation_state (phone, flow, step, data, updated_at) values ($1, 'property', $2, $3, now()) on conflict (phone) do update set flow = 'property', step = excluded.step, data = excluded.data", [o, `e_${f}`, JSON.stringify({ editPid: property_id, photos: [] })]);
    await tap(o, 'skip:', 'Skip'); // an old Skip here only asks again
    assert.deepEqual((await last(o)).buttons.map((b: any) => b.id), ['prop:same']);
    await tap(o, 'prop:same', 'Keep as it is');
    const now = await l();
    assert.deepEqual([now.size_sqft, now.description], [900, 'near the bus stand']);
  }
});

test('the answer comes after the pause, and the time the AI takes counts inside it', async () => {
  answer = null;
  const p = await person('Waiter');
  config.replyPauseMs = 900; slow = 500; answer = { send: 'same' };
  try {
    const t0 = Date.now();
    await inbound(p, { kind: 'text', text: 'menu' });
    const ms = Date.now() - t0;
    assert.ok(ms >= 890 && ms < 1390 + 1000, `${ms}ms`);
  } finally { config.replyPauseMs = 0; slow = 0; }
});

test('half of a person\'s daily calls are kept for understanding what they write', async () => {
  answer = null;
  const p = await person('Busy');
  const ref = (await q<any>('select ref from contacts where phone = $1', [p]))[0].ref;
  await q("insert into ai_calls (at, purpose, model, contact_ref, cost_usd, status) select (select max(at) from ai_calls), 'read', 'claude-haiku-5-5', $1, 0, 'ok' from generate_series(1, 10)", [ref]);
  answer = { send: 'new', text: SAME };
  read.length = 0;
  await tap(p, `svc:cat:${await plumber()}`, 'Plumber');
  assert.equal(read.length, 0);
  assert.match((await last(p)).text, /^Plumber, okay/);
  const { planCall } = await import('../src/services/aiUsage.js');
  assert.equal((await planCall(ref, 3000, 100, 50, 'decide')).ok, true);
});

test('"whenever free" is about time, not about the price', async () => {
  const { smallFaq } = { smallFaq: (await import('node:fs')).readFileSync('src/conversation/clarify.ts', 'utf8').match(/\['faq_cost', (\/.*\/i)\]/)![1]! };
  const re = new RegExp(smallFaq.slice(1, -2), 'i');
  for (const x of ['whenever free', 'when he is ok, whenever free', 'are you free', 'come when free']) assert.equal(re.test(x), false, x);
  for (const x of ['is it free', 'free service?', 'how much']) assert.equal(re.test(x), true, x);
});
