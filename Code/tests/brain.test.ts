// The greeting by time of day, distances and what is nearby, what we remember of a person (what the AI is given, and
// what it is never given), and "Ask AI" on the dashboard. The AI is faked: no real calls, no cost.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: 'test-key-not-real', AI_READS_REPLIES: 'off', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', AGENT_WHATSAPP_NUMBER: '',
});
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const realFetch = globalThis.fetch;
const asked: any[] = [];
let decision: Record<string, unknown> | null = null; // what the fake AI decides next (null: the call fails)
let first: Record<string, unknown> | null = null; // the fake AI's reading of a new person's first words
let dash: Record<string, unknown> | null = null; // the fake AI's answer on the dashboard
let rolesPick: Record<string, unknown> | null = null; // the fake AI's reading of typed job words
globalThis.fetch = (async (url: any, init?: any) => {
  if (!String(url).startsWith('https://api.anthropic.com/')) return realFetch(url, init);
  const body = JSON.parse(init.body);
  const tool = body.tools?.[0]?.name;
  if (tool === 'answer' && dash) {
    asked.push(body);
    return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 'tu_4', name: 'answer', input: dash }], stop_reason: 'tool_use',
      usage: { input_tokens: 900, output_tokens: 60 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (tool === 'pick_roles' && rolesPick) {
    asked.push(body);
    return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 'tu_2', name: 'pick_roles', input: rolesPick }], stop_reason: 'tool_use',
      usage: { input_tokens: 700, output_tokens: 20 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (tool === 'first_reply' && first) {
    asked.push(body);
    return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 'tu_3', name: 'first_reply', input: first }], stop_reason: 'tool_use',
      usage: { input_tokens: 1400, output_tokens: 40 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (tool !== 'decide' || !decision) return new Response('{"error":{"message":"test: off"}}', { status: 503 });
  asked.push(body);
  return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 'tu_1', name: 'decide', input: decision }], stop_reason: 'tool_use',
    usage: { input_tokens: 1500, output_tokens: 60 } }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { cancelJobs } = await import('../src/jobs/queue.js');
let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  for (const k of ['privacy.retention', 'reports.monthly', 'billing.daily', 'members.weekly', 'ops.backup', 'ops.rate']) await cancelJobs(k);
});
after(async () => { await app.stop(); globalThis.fetch = realFetch; });

const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const tap = (phone: string, id: string) => post(`/sim/api/phones/${phone}/inbound`, { kind: 'choice', id, title: id });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const lastOut = async (phone: string) => (await q<any>("select body from messages where phone = $1 and direction = 'out' order by id desc limit 1", [phone]))[0].body;
const reqs = (phone: string) => q<any>('select * from requests where seeker_phone = $1 order by id', [phone]);
/** The person types t; the fake AI decides d. */
async function say(phone: string, t: string, d: Record<string, unknown> | null = null) {
  decision = d;
  await post(`/sim/api/phones/${phone}/inbound`, { kind: 'text', text: t });
  decision = null;
}
async function person(name: string) {
  const phone = (await (await post('/sim/api/phones', { name })).json()).phone as string;
  await say(phone, 'hi'); await tap(phone, 'consent:yes:en');
  return phone;
}
let n = 0;
async function worker(name: string, slug: string) {
  const phone = await person(name);
  await q(`insert into members (ref, phone, role, status, full_name, category_id, location, created_at, updated_at, verified_at)
           values ($1, $2, 'worker', 'verified', $3, (select id from categories where slug = $4), st_setsrid(st_makepoint(80.1548, 13.1143), 4326)::geography, now(), now(), now())`, [`m_b${++n}`, phone, name, slug]);
  return phone;
}
const { hello, writingStyle, whatWeKnow } = await import('../src/conversation/brain.js');
const { nearLine, nearbyOf, sideOf } = await import('../src/services/nearby.js');
const { noMadeUpDistance } = await import('../src/services/ai.js');
const ist = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 20, h, m) - 330 * 60_000);
const free = async (c: string) => { const r = (await reqs(c)).at(-1); for (const a of await q<any>('select a.id, m.phone from alerts a join members m on m.id = a.member_id where a.request_id = $1', [r.id])) await tap(a.phone, `job:avail:${a.id}`); return r; };

test('the greeting follows the clock in India, in both languages', () => {
  assert.deepEqual([4, 11, 12, 15, 16, 20, 21, 2].map((h) => hello('en', ist(h, 59 * Number(h % 2)))),
    ['Good morning', 'Good morning', 'Good afternoon', 'Good afternoon', 'Good evening', 'Good evening', 'Hello', 'Hello']);
  assert.equal(hello('ta', ist(8)), 'காலை வணக்கம்'); assert.equal(hello('ta', ist(18)), 'மாலை வணக்கம்');
});

test('how they write is read from their own messages, once there are a few', () => {
  assert.equal(writingStyle(['hi', 'ok']), '');
  assert.match(writingStyle(['tap leaking', 'plumber pls 🙏', 'today 👍']), /very short messages, simple English, uses emojis/);
  assert.match(writingStyle(['plumber venum bro', 'fan odala da', 'evlo aagum bro']), /Tamil in English letters.*casual/);
  assert.match(writingStyle(['குழாய் கசிகிறது', 'இன்று வர முடியுமா', 'சரி நன்றி']), /Tamil script/);
});

test('a distance nobody gave is taken out of an AI answer; one that was given stays', () => {
  assert.equal(noMadeUpDistance('Suresh is about 2 km away. The metro is 7 km from there.', 'Suresh, 2.0 km away'), 'Suresh is about 2 km away.');
  assert.equal(noMadeUpDistance('He is 10 minutes away. We will tell you here.', ''), 'We will tell you here.');
  assert.equal(noMadeUpDistance('Everyone we ask is within 5 km of you.', ''), 'Everyone we ask is within 5 km of you.');
});

test('nearby places come nearest first and never from far away', () => {
  const list = nearbyOf(13.1143, 80.1548);
  assert.ok(list.length >= 2); assert.ok(list.every((x) => x.m <= 4000));
  assert.match(nearLine(list, 'en'), /station \((under 1|about [\d.]+) km\)/);
  assert.equal(nearbyOf(12.5, 79.5).length, 0, 'outside our area: nothing claimed');
  assert.ok(sideOf(13.1143, 80.1548, 'en')?.mark);
});

test('"how far is he?" and "any landmark?" are answered from the records, with the area only', async () => {
  await worker('Suresh Babu', 'plumber');
  const c = await person('Divya Raman');
  await say(c, 'need plumber today in Padi, tap leaking');
  await free(c);
  assert.match(JSON.stringify(await lastOut(c)), /km away, from the .* side \(landmark: /);
  await say(c, 'how far is he?');
  assert.match((await lastOut(c)).text, /Suresh Babu[\s\S]*km/);
  await say(c, 'any landmark near him?');
  assert.match((await lastOut(c)).text, /landmark/i);
  assert.doesNotMatch(JSON.stringify(await lastOut(c)), /13\.1|80\.1/, 'no exact place');
});

test('the AI gets what we remember and the distances, never a name, number or exact place', async () => {
  const c = (await q<any>("select phone from contacts where display_name = 'Divya Raman'"))[0].phone;
  const pick = (await q<any>("select body from messages where phone = $1 and direction = 'out' and body->>'text' like '%landmark: %' order by id limit 1", [c]))[0].body;
  await tap(c, pick.buttons[0].id); // choose Suresh
  assert.equal((await reqs(c)).at(-1).status, 'assigned');
  await q("update requests set outcome = 'completed' where seeker_phone = $1", [c]);
  await say(c, 'need electrician today in Padi, fan not working');
  await say(c, 'my number is 9876543210, will they come soon', { kind: 'reply', reply: 'They are being asked now.' });
  asked.length = 0;
  await say(c, 'my mother is worried about it', { kind: 'reply', reply: 'We understand. We are on it.' });
  assert.equal((await lastOut(c)).kind, 'text', `just the answer, no list under it: ${JSON.stringify((await q('select direction, body from messages where phone = $1 order by id desc limit 7', [c])).map((m: any) => [m.direction, m.body.text, m.body.buttons?.map((b: any) => b.id)]))}`);
  const sent = JSON.stringify(asked.at(-1).messages);
  assert.match(sent, /What we remember: [^"]*Usually needs help in Padi/);
  assert.match(sent, /Happy with: Plumber/);
  assert.match(sent, /How they write: /);
  for (const bad of [c, c.slice(-10), '9876543210', 'Divya', 'Raman', 'Suresh', '13.1143', '80.1548']) assert.ok(!sent.includes(bad), `not sent: ${bad}`);
  assert.ok((await whatWeKnow(c)).length <= 7);
});

test('"hi" later: greeted by name with what we did last; after DELETE MY DATA nothing is remembered', async () => {
  const c = (await q<any>("select phone from contacts where display_name = 'Divya Raman'"))[0].phone;
  await q("update messages set created_at = created_at - interval '1 day' where phone = $1", [c]);
  await q("update requests set status = 'cancelled' where seeker_phone = $1 and outcome is null", [c]);
  await q("update requests set created_at = created_at - interval '2 days' where seeker_phone = $1 and outcome is null", [c]);
  await q("delete from requests where seeker_phone = $1 and outcome is null", [c]);
  await say(c, 'hi');
  const m = await lastOut(c);
  assert.match(m.text, /, Divya! Good to see you again\. We hope the plumber work is holding up well\./);
  assert.equal(m.buttons.length, 3);
  await q('delete from requests where seeker_phone = $1', [c]); await q('delete from messages where phone = $1', [c]);
  assert.deepEqual(await whatWeKnow(c), []);
});

test('typed answers do the work of the lists: a house in one line, "2", "any", "same place"', async () => {
  const c = await person('House Hunter');
  await tap(c, 'prop:go:rent');
  assert.match((await lastOut(c)).text, /What are you looking for\?/); assert.equal((await lastOut(c)).kind, 'text');
  await say(c, 'flat');
  assert.match((await lastOut(c)).text, /How many bedrooms/);
  await say(c, '2'); await say(c, 'any');
  assert.match((await lastOut(c)).text, /^Got it: 2 BHK Flat to rent/);
  await say(c, 'Padi');
  const d = await person('Same Place');
  await say(d, 'need plumber today in Korattur, tap leaking');
  await q("update requests set status = 'unanswered' where seeker_phone = $1", [d]);
  await say(d, 'need electrician today, fan not working');
  assert.match((await lastOut(d)).text, /Is it Korattur again, like last time\?/);
  await say(d, 'same place');
  assert.equal((await reqs(d)).at(-1).location_name, 'Korattur');
});

test('Ask AI: signed-in team only; facts without names or numbers; its answer and pages come back', async () => {
  assert.equal((await realFetch(`${base}/admin/api/assistant`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie: '' }, body: '{"question":"hi"}' })).status, 401);
  const o = await person('Open Request');
  await say(o, 'need plumber today in Padi, sink blocked');
  dash = { answer: 'One request is **open**.', pages: ['requests', 'nowhere'] };
  asked.length = 0;
  const r = await (await post('/admin/api/assistant', { question: 'what needs me now? call 9876543210', before: [{ q: 'hi', a: 'Hello' }] })).json();
  assert.deepEqual(r, { by: 'ai', text: 'One request is open.', pages: ['requests'] });
  const sent = JSON.stringify(asked[0]);
  assert.match(sent, /Workers and shops by kind: Plumber 1/); assert.match(sent, /Open: request \d+, /);
  const names = await q<any>('select phone, display_name from contacts');
  for (const x of names) { assert.ok(!sent.includes(x.phone)); assert.ok(!sent.includes(x.display_name), x.display_name); }
  assert.ok(!sent.includes('9876543210'));
  assert.equal((await q("select 1 from ai_calls where purpose = 'assistant' and status = 'ok'")).length, 1);
  assert.equal((await post('/admin/api/assistant', { question: '' })).status, 400);
  assert.equal((await post('/admin/api/assistant', { question: 'x'.repeat(401) })).status, 400);
});

test('Ask AI with the AI off: the answer comes from the records', async () => {
  dash = null;
  const ask = async (question: string) => (await post('/admin/api/assistant', { question })).json() as Promise<any>;
  const open = await (await fetch(`${base}/admin/api/assistant`)).json() as any; // what the pop-up opens with
  assert.ok(open.todo.some((x: any) => x.page === 'requests' && /open now/.test(x.text)));
  const now = await ask('what needs me now?');
  assert.equal(now.by, 'records'); assert.match(now.text, /This needs you now:\n• \d+ requests? open now/); assert.ok(now.pages.includes('requests'));
  assert.match((await ask('how many plumbers do we have')).text, /Plumber 1/);
  assert.match((await ask('what did the ai cost')).text, /AI cost: \$/);
  assert.match((await ask('who should we recruit')).text, /not served|could be served/);
});

test('the chat page shows what we know, and opening it is logged', async () => {
  const d = (await q<any>("select phone, ref from contacts where display_name = 'Same Place'"))[0];
  const r = await (await fetch(`${base}/admin/api/contacts/${d.phone}`)).json() as any;
  assert.ok(r.known.includes('Usually needs help in Korattur'), JSON.stringify(r.known));
  assert.ok((await q("select 1 from audit_log where action = 'admin.viewed_contact' and subject_ref = $1", [d.ref])).length);
});
