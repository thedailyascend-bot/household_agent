// AI guide, usage tracker and limits. The Anthropic API is faked here: no real calls, no cost.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: 'test-key-not-real', AI_READS_REPLIES: 'off', AI_MODEL: 'claude-sonnet-5-5', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', AGENT_WHATSAPP_NUMBER: '',
});

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

// Fake Anthropic: records each request body and answers like the Messages API would.
const realFetch = globalThis.fetch;
const sent: any[] = [];
let guideKind: 'question' | 'not_question' = 'question';
let readerOut: Record<string, unknown> = { kind: 'none', urgency: 'unsaid', description: 'x' };
globalThis.fetch = (async (url: any, init?: any) => {
  if (!String(url).startsWith('https://api.anthropic.com/')) return realFetch(url, init);
  const body = JSON.parse(init.body);
  // the free-message decision is tested in ai-decide.test.ts; here it fails, so the word rules (the backup) run
  if (body.tools?.[0]?.name === 'decide') return new Response('{"error":{"message":"test: decision off"}}', { status: 503 });
  sent.push(body);
  const tool = body.tools?.[0]?.name;
  const input = tool === 'guide_reply' ? { kind: guideKind, reply: 'Joining is free. Now send your full name to carry on.' }
    : tool === 'read_request' ? readerOut : null;
  const content = input ? [{ type: 'tool_use', id: 'tu_1', name: tool, input }] : [{ type: 'text', text: 'Send MENU to see the options.' }];
  return new Response(JSON.stringify({ content, stop_reason: input ? 'tool_use' : 'end_turn', usage: { input_tokens: 900, output_tokens: 40 } }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { cancelJobs } = await import('../src/jobs/queue.js');
const { looksLikeQuestion } = await import('../src/services/ai.js');
const { aiModel, costOf, DEFAULT_LIMITS, periodStarts } = await import('../src/services/aiUsage.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  await cancelJobs('privacy.retention'); await cancelJobs('reports.monthly'); await cancelJobs('billing.daily');
});
after(async () => { await app.stop(); globalThis.fetch = realFetch; });

const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const get = async (p: string) => (await fetch(base + p)).json() as Promise<any>;
const text = (phone: string, t: string) => post(`/sim/api/phones/${phone}/inbound`, { kind: 'text', text: t });
const tap = (phone: string, id: string) => post(`/sim/api/phones/${phone}/inbound`, { kind: 'choice', id, title: id });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const lastOut = async (phone: string) => (await q<any>("select body from messages where phone = $1 and direction = 'out' order by id desc limit 1", [phone]))[0];
const state = async (phone: string) => (await q<any>('select flow, step from conversation_state where phone = $1', [phone]))[0];
const setLimits = (l: Partial<typeof DEFAULT_LIMITS>) => post('/admin/api/ai/limits', { limits: { ...DEFAULT_LIMITS, ...l } });

async function customer(name: string) {
  const phone = (await (await post('/sim/api/phones', { name })).json()).phone;
  await text(phone, 'hi');
  await tap(phone, 'consent:yes:en');
  return phone;
}

test('question check: questions in English, Tanglish and Tamil; not names or requests', () => {
  for (const t of ['is it free?', 'epdi join panradhu', 'how long does it take', 'evlo charge', 'எப்படி சேர்வது', 'what about my ID'])
    assert.equal(looksLikeQuestion(t), true, t);
  for (const t of ['Ravi Kumar', 'pipe leak need plumber', 'Isaac', 'எனக்கு பிளம்பர் வேண்டும்', 'ok', '600053'])
    assert.equal(looksLikeQuestion(t), false, t);
});

test('only Haiku: a non-Haiku AI_MODEL is ignored', () => {
  assert.equal(aiModel(), 'claude-haiku-5-5');
});

test('a question in the middle of a step is answered, the step stays, and the call is recorded', async () => {
  const phone = await customer('Guide test');
  await tap(phone, 'menu:register');
  const before = await state(phone);
  assert.equal(before.flow, 'register');
  const n = sent.length;
  await text(phone, 'is it free?');
  assert.equal(sent.length, n + 1);
  const body = sent.at(-1);
  assert.equal(body.model, 'claude-haiku-5-5');
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.deepEqual(body.system[0].cache_control, { type: 'ephemeral' }, 'fixed instructions are cached');
  assert.ok(body.max_tokens <= 220 && body.max_tokens >= 80, `max_tokens ${body.max_tokens}`);
  assert.ok(!JSON.stringify(body).includes(phone), 'the phone number is never sent');
  assert.match(JSON.stringify(body.messages), /joining as a member/);
  assert.equal((await lastOut(phone)).body.text, 'Joining is free. Now send your full name to carry on.');
  assert.deepEqual(await state(phone), before, 'still on the same step');
  const row = (await q<any>('select * from ai_calls order by id desc limit 1'))[0];
  assert.equal(row.purpose, 'guide'); assert.equal(row.status, 'ok');
  assert.equal(row.input_tokens, 900); assert.equal(row.output_tokens, 40);
  assert.equal(Number(row.cost_usd), (900 * 0.10 + 40 * 0.50) / 1e6);
  assert.match(row.contact_ref, /^c_/);
});

test('not a question: the step handles the message as before', async () => {
  const phone = await customer('Not a question');
  await tap(phone, 'menu:register');
  const before = await state(phone);
  guideKind = 'not_question';
  await text(phone, 'can I give my shop name?');
  guideKind = 'question';
  assert.notEqual((await lastOut(phone)).body.text, 'Joining is free. Now send your full name to carry on.');
  assert.equal((await state(phone)).flow, before.flow);
});

test('limits: per person, cost per call, daily; a skipped call costs nothing and the chat goes on', async () => {
  assert.equal((await setLimits({ perPersonDaily: 1 })).status, 200);
  const phone = await customer('Limit test');
  await tap(phone, 'menu:register');
  let n = sent.length;
  await text(phone, 'do members pay anything?'); // new wording: a real call (a repeat would be a free saved answer)
  assert.equal(sent.length, n + 1);
  n = sent.length;
  await text(phone, 'how long does it take?');
  assert.equal(sent.length, n, 'second call skipped');
  let row = (await q<any>('select * from ai_calls order by id desc limit 1'))[0];
  assert.equal(row.status, 'blocked'); assert.match(row.note, /1 AI calls today/); assert.equal(Number(row.cost_usd), 0);

  await setLimits({ perCallUsd: 0.00001 });
  const p2 = await customer('Cap test');
  await tap(p2, 'menu:register');
  n = sent.length;
  await text(p2, 'do I need an ID card?');
  assert.equal(sent.length, n);
  row = (await q<any>('select * from ai_calls order by id desc limit 1'))[0];
  assert.match(row.note, /Cost per call limit/);

  await setLimits({ dailyUsd: 0 });
  await text(p2, 'will you share my number?');
  assert.equal(sent.length, n);
  row = (await q<any>('select * from ai_calls order by id desc limit 1'))[0];
  assert.match(row.note, /Daily limit/);

  await setLimits({});
});

test('no off switch: an "off" sent or saved earlier does nothing, and 25 messages from one person are all read', async () => {
  assert.equal((await setLimits({ enabled: false } as any)).status, 200);
  assert.equal('enabled' in (await get('/admin/api/ai/usage')).limits, false);
  // as saved by the old page: switched off, 20 calls a person, their own money limits
  await q("update settings set value = $1 where key = 'ai_limits'", [JSON.stringify({ enabled: false, perCallUsd: 0.0005, dailyUsd: 0.4, monthlyUsd: 4, perPersonDaily: 20 })]);
  assert.deepEqual((await get('/admin/api/ai/usage')).limits, { perCallUsd: 0.0005, dailyUsd: 0.4, monthlyUsd: 4, perPersonDaily: 200 });
  const { planCall } = await import('../src/services/aiUsage.js');
  await q(`insert into ai_calls (at, purpose, model, contact_ref, cost_usd, status) select now(), 'decide', 'claude-haiku-5-5', 'c_talks_a_lot', 0, 'ok' from generate_series(1, 25)`);
  for (const what of ['read', 'decide']) assert.equal((await planCall('c_talks_a_lot', 2000, 100, 50, what)).ok, true, what);
  assert.equal((await setLimits({ perPersonDaily: 0 })).status, 400, '0 would switch it off');
  await setLimits({});
});

test('limits are checked and every change is logged', async () => {
  assert.equal((await setLimits({ dailyUsd: 10, monthlyUsd: 5 })).status, 400);
  assert.equal((await setLimits({ perCallUsd: 0 })).status, 400);
  assert.equal((await setLimits({ perPersonDaily: 2.5 })).status, 400);
  assert.equal((await setLimits({ dailyUsd: 1 })).status, 200);
  const a = (await q<any>("select data from audit_log where action = 'admin.ai_limits_changed' order by id desc limit 1"))[0];
  assert.equal(a.data.after.dailyUsd, 1);
  await setLimits({});
});

test('usage report: today, month, by use, recent calls; the try box makes a recorded test call', async () => {
  const r = await post('/admin/api/ai/try', { text: 'is it free?' });
  const t = await r.json();
  assert.equal(t.reply, 'Joining is free. Now send your full name to carry on.');
  assert.equal(t.call.status, 'ok');
  const u = await get('/admin/api/ai/usage');
  assert.equal(u.model, 'claude-haiku-5-5');
  assert.ok(u.today.calls >= 3);
  assert.ok(u.today.cost > 0);
  assert.ok(u.byPurpose.some((x: any) => x.purpose === 'test'));
  assert.equal(u.recent[0].purpose, 'test');
  assert.ok(u.byDay.length >= 1);
});

test('India-time day and month boundaries', () => {
  const { day, month } = periodStarts(new Date('2026-12-10T20:00:00Z')); // 11 Dec 01:30 in India
  assert.equal(day.toISOString(), '2026-12-10T18:30:00.000Z');
  assert.equal(month.toISOString(), '2026-11-30T18:30:00.000Z');
});

test('cost: cached instructions at 0.1x, cache writes at 1.25x', () => {
  const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-12, `${a} vs ${b}`);
  close(costOf('claude-haiku-5-5', 100, 40), (100 * 0.10 + 40 * 0.50) / 1e6);
  close(costOf('claude-haiku-5-5', 100, 40, 1400, 0), (100 * 0.10 + 40 * 0.50 + 1400 * 0.01) / 1e6);
  close(costOf('claude-haiku-5-5', 100, 40, 0, 1400), (100 * 0.10 + 40 * 0.50 + 1400 * 0.125) / 1e6);
});

const aiCalls = async () => (await q<any>("select count(*)::int as n from ai_calls where status = 'ok'"))[0].n;
const outs = async (phone: string) => q<any>("select kind, body from messages where phone = $1 and direction = 'out' order by id", [phone]);

test('a typed property request asks only what it did not say (bedrooms, budget), then the area; no AI call', async () => {
  const phone = await customer('Rent seeker');
  const calls = await aiCalls(); const n = sent.length;
  await text(phone, 'i need to house for rent');
  assert.match((await lastOut(phone)).body.text, /How many bedrooms would be comfortable/);
  await tap(phone, 'prop:b:any');
  assert.match((await lastOut(phone)).body.text, /the most you can pay in a month\?/);
  await text(phone, 'any');
  const ask = await lastOut(phone);
  assert.equal(ask.body.kind, 'location_request');
  assert.match(ask.body.text, /^Got it: House to rent\.\nWhich area\?/);
  assert.deepEqual(await state(phone), { flow: 'property', step: 's_where' });
  await text(phone, 'Padi');
  assert.match(JSON.stringify((await lastOut(phone)).body), /Padi/, 'searched in Padi');
  assert.equal(sent.length, n, 'no AI call'); assert.equal(await aiCalls(), calls);

  // everything in one line: results at once
  const p2 = await customer('Flat seeker');
  await text(p2, '2bhk flat vaadagaiku Padi la 15k');
  const all = JSON.stringify(await outs(p2));
  assert.ok(!all.includes('Which area?'), 'area given: no question');
  assert.match(all, /Padi/);
  assert.equal(sent.length, n);
  // the same in Tamil
  const p3 = await customer('Tamil seeker');
  await text(p3, 'வாடகைக்கு வீடு வேண்டும்');
  assert.deepEqual((await lastOut(p3)).body.buttons.map((b: any) => b.id), ['prop:b:1', 'prop:b:2', 'prop:b:3']); // bedrooms first
  await tap(p3, 'prop:b:2'); await text(p3, '12000');
  assert.equal((await lastOut(p3)).body.kind, 'location_request');
  assert.equal(sent.length, n);
});

test('clear worker requests start without the AI reader; unclear ones still use it', async () => {
  const phone = await customer('Leak');
  const n = sent.length;
  await text(phone, 'pipe leak in kitchen, need plumber now');
  assert.equal((await lastOut(phone)).body.kind, 'location_request');
  assert.equal(sent.length, n, 'no AI call for a clear request');
  // a question about cost still goes to the guide, not into a request
  const p2 = await customer('Asker');
  await text(p2, 'how much does a plumber cost?');
  assert.equal(sent.length, n + 1);
  assert.equal(sent.at(-1).tools[0].name, 'guide_reply');
});

test('the AI reader also recognises property when the words alone do not', async () => {
  const phone = await customer('Vague');
  readerOut = { kind: 'property', property_want: 'rent', urgency: 'unsaid', description: 'a place to stay' };
  const n = sent.length;
  await text(phone, 'looking for a place to stay with my family, monthly payment');
  readerOut = { kind: 'none', urgency: 'unsaid', description: 'x' };
  assert.equal(sent.length, n + 1, 'one reader call, no second answer call');
  await tap(phone, 'prop:t:any'); await tap(phone, 'prop:b:any'); await text(phone, '-');
  const ask = await lastOut(phone);
  assert.equal(ask.body.kind, 'location_request');
  assert.match(ask.body.text, /a place to rent/);
});

test('the same question again gets the saved answer: no AI call, cost 0, recorded as reused', async () => {
  const a = await customer('First asker');
  const n = sent.length;
  await text(a, 'Is this app safe to use?');
  assert.equal(sent.length, n + 1);
  const first = (await lastOut(a)).body;
  assert.equal(first.kind, 'text', 'just the answer, like a person: no menu under it');
  assert.equal(first.text, 'Joining is free. Now send your full name to carry on.');
  assert.ok(!JSON.stringify(first).includes('Hello! I am'), 'no repeated greeting');
  const b = await customer('Second asker');
  await text(b, 'is this app safe to use');
  assert.equal(sent.length, n + 1, 'no new AI call');
  assert.equal((await lastOut(b)).body.text, first.text);
  const row = (await q<any>('select * from ai_calls order by id desc limit 1'))[0];
  assert.equal(row.status, 'reused'); assert.equal(Number(row.cost_usd), 0);
  assert.equal((await get('/admin/api/ai/usage')).today.reused >= 1, true);
  const saved = await q<any>('select * from ai_answers');
  assert.ok(saved.length >= 1);
  assert.ok(!JSON.stringify(saved).includes('safe to use'), 'the question itself is not stored');
  // in Tamil it is a different answer
  const c = await customer('Third asker');
  await text(c, 'தமிழ்');
  await text(c, 'Is this app safe to use?');
  assert.equal(sent.length, n + 2);
});

const req = async (phone: string) => (await q<any>('select module, urgency, location_name, status from requests where seeker_phone = $1 order by id desc limit 1', [phone]))[0];

test('typed worker and item requests ask only the area: no "when?" step, no AI call', async () => {
  const n = sent.length;
  const w = await customer('Fan');
  await text(w, 'fan not working');
  const ask = await lastOut(w);
  assert.equal(ask.body.kind, 'location_request', 'straight to the area');
  assert.match(ask.body.text, /^Got it: Electrician · Today\.\nWhich area\?/);
  await text(w, 'Korattur');
  const r = await req(w);
  assert.deepEqual([r.module, r.urgency, r.location_name], ['service', 'today', 'Korattur']);

  const i = await customer('Pipe');
  await text(i, 'need 2 metre PVC pipe');
  assert.match((await lastOut(i)).body.text, /^Got it: Hardware shop: need 2 metre PVC pipe\./);
  await text(i, 'Padi');
  assert.equal((await req(i)).module, 'shop');

  // said "now": kept
  const u = await customer('Urgent');
  await text(u, 'need electrician urgently in Mogappair');
  assert.equal((await req(u)).urgency, 'now');
  assert.equal(sent.length, n, 'no AI call for any of these');
});

test('the area of the last request is offered as one tap, for workers, items and property', async () => {
  const p = await customer('Returning');
  await text(p, 'tap leaking in bathroom');
  await text(p, 'Avadi');
  await text(p, 'cancel');
  await text(p, 'need carpenter for cupboard');
  const ask = await lastOut(p);
  assert.equal(ask.body.kind, 'buttons');
  assert.match(ask.body.text, /Carpenter · Today[\s\S]*Is it Avadi again, like last time\?/);
  assert.deepEqual(ask.body.buttons.map((b: any) => [b.id, b.title]), [['svc:where:last', 'Yes, Avadi'], ['svc:where:other', 'Another area']]);
  await tap(p, 'svc:where:last');
  assert.equal((await req(p)).location_name, 'Avadi');
  // typing another area still works
  await text(p, 'cancel');
  await text(p, 'need painter');
  await text(p, 'Padi');
  assert.equal((await req(p)).location_name, 'Padi');
  // property uses it too
  await text(p, 'cancel');
  await text(p, 'flat for rent');
  await tap(p, 'prop:b:any'); await text(p, '-');
  assert.deepEqual((await lastOut(p)).body.buttons.map((b: any) => b.title), ['Yes, Padi', 'Another area']);
  await tap(p, 'prop:where:last');
  assert.match(JSON.stringify((await lastOut(p)).body), /Padi/);
});

test('a service we do not offer gets a plain answer, no AI', async () => {
  const p = await customer('Washer');
  const n = sent.length;
  await text(p, 'washing machine repair');
  assert.match((await lastOut(p)).body.text, /We do not have washing machine repair yet/);
  await text(p, 'pest control venum');
  assert.match((await lastOut(p)).body.text, /pest control/);
  assert.equal(sent.length, n);
});

test('worker-or-item: after the tap, the typed words are kept and only the area is asked', async () => {
  const p = await customer('Tap');
  const n = sent.length;
  await text(p, 'need a new tap');
  assert.deepEqual((await lastOut(p)).body.buttons.map((b: any) => b.id), ['svc:kind:service', 'svc:kind:shop']);
  await tap(p, 'svc:kind:shop');
  assert.match((await lastOut(p)).body.text, /Hardware shop: need a new tap/);
  assert.equal(sent.length, n);
});

test('thanks, ok, bye get a warm reply by plain rules: no AI call, never "did not understand"', async () => {
  const { smallTalkOf } = await import('../src/conversation/smallTalk.js');
  for (const t of ['okay thank you', 'Thanks!', 'thank u so much sir', 'ok thanks', 'nandri', 'நன்றி', 'tq bro']) assert.equal(smallTalkOf(t), 'thanks', t);
  for (const t of ['bye', 'ok bye', 'good night', 'take care']) assert.equal(smallTalkOf(t), 'bye', t);
  for (const t of ['ok', 'Okay.', 'super', 'sari', 'got it']) assert.equal(smallTalkOf(t), 'ok', t);
  for (const t of ['ok send a plumber', 'thanks but nobody came', 'pipe leak', 'good plumber needed']) assert.equal(smallTalkOf(t), null, t);
  const phone = await customer('Thankful Tara');
  const n = sent.length;
  await text(phone, 'okay thank you');
  const out = (await lastOut(phone)).body.text as string;
  assert.match(out, /welcome/);
  assert.doesNotMatch(out, /did not understand/);
  assert.equal(sent.length, n, 'no AI call');
});

test('free chat the rules cannot read always gets the AI reply, with their situation; never "did not understand"', async () => {
  const phone = await customer('Chatty Chitra');
  guideKind = 'not_question'; // even when the AI calls it "not a question"
  await text(phone, 'my mobile was broken that day, sorry about it');
  guideKind = 'question';
  const body = sent.at(-1);
  assert.equal(body.tools[0].name, 'guide_reply');
  assert.match(body.messages[0].content, /Their situation:\n.*customer/s);
  assert.match(body.messages[0].content, /They: my mobile was broken/);
  const out = (await lastOut(phone)).body.text as string;
  assert.match(out, /Joining is free/); // the fake AI's reply
  assert.doesNotMatch(out, /did not understand/);
});
