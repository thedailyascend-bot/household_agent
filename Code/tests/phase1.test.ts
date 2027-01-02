// Phase 1 tests. In-memory database and a fake WhatsApp sender: never touches .env keys, real phones or data/.
// Env vars set here win over .env (dotenv does not override variables that already exist).
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on', AGENT_WHATSAPP_NUMBER: '', RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '',
});

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const { startServer } = await import('../src/server.js');
const { setWhatsAppSender, send } = await import('../src/messaging/outbox.js');
const { enqueue, cancelJobs, registerJobHandler, runDueJobs } = await import('../src/jobs/queue.js');
const { getDb } = await import('../src/db/index.js');
const { audit } = await import('../src/audit.js');
const { getContact } = await import('../src/messaging/contacts.js');
const { toGraphPayload } = await import('../src/channels/whatsapp/client.js');

let app: Awaited<ReturnType<typeof startServer>>;
let local = '';
let hook = '';
const waSent: Array<{ phone: string; msg: any }> = [];

before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  await (await import('../src/jobs/queue.js')).cancelJobs('privacy.retention'); await (await import('../src/jobs/queue.js')).cancelJobs('reports.monthly'); await (await import('../src/jobs/queue.js')).cancelJobs('billing.daily'); // tested in phase2.test.ts
  local = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(local);
  hook = `http://localhost:${(app.webhook.address() as AddressInfo).port}`;
  setWhatsAppSender(async (phone, msg) => { waSent.push({ phone, msg }); return `wamid.fake${waSent.length}`; });
});
after(async () => { await app.stop(); });

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
const messages = async (phone: string) => (await (await fetch(`${local}/sim/api/phones/${phone}/messages`)).json()) as any[];
const lastOut = async (phone: string) => (await messages(phone)).filter((m) => m.direction === 'out').at(-1);
const say = (phone: string, body: unknown) => post(`${local}/sim/api/phones/${phone}/inbound`, body);
async function until(check: () => Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail('condition not met in time');
}

let sim = '';

test('simulator: "hi" gets the language buttons, then the main menu; the privacy notice follows once they said what they need', async () => {
  const c = await (await post(`${local}/sim/api/phones`, { name: 'Test customer' })).json();
  sim = c.phone;
  assert.match(sim, /^9190000\d{5}$/);
  await say(sim, { kind: 'text', text: 'hi' });
  assert.deepEqual((await lastOut(sim)).body.buttons.map((b: any) => b.id), ['consent:lang:en', 'consent:lang:ta']);
  await say(sim, { kind: 'choice', id: 'consent:lang:en', title: 'English' });
  const m = await lastOut(sim);
  assert.equal(m.kind, 'buttons', 'an open question, not a list');
  assert.deepEqual(m.body.buttons.map((b: any) => b.id), ['menu:service', 'menu:shop', 'menu:property']);
  await say(sim, { kind: 'text', text: 'menu' }); // asked for: everything
  assert.deepEqual((await lastOut(sim)).body.sections[0].rows.map((r: any) => r.id), ['menu:service', 'menu:shop', 'menu:property', 'menu:jobs', 'menu:register', 'sup:start', 'lang:ta']);
  assert.equal(m.status, 'sent');
  await say(sim, { kind: 'choice', id: 'menu:service', title: 'Find a worker' });
  assert.match((await lastOut(sim)).body.text, /What needs to be done at home/);
  await say(sim, { kind: 'text', text: 'plumber' });
  assert.deepEqual((await lastOut(sim)).body.buttons.map((b: any) => b.id), ['consent:yes:en', 'consent:no:en', 'consent:more:en']);
  await say(sim, { kind: 'choice', id: 'consent:yes:en', title: 'I agree' });
  assert.match((await lastOut(sim)).body.text, /^Got it: Plumber/, 'what they typed goes on');
  await say(sim, { kind: 'choice', id: 'nav:menu', title: 'Menu' });
});

test('menu choice for a flow not built yet says so', async () => {
  await say(sim, { kind: 'choice', id: 'menu:not-built-yet', title: 'Future' }); // a flow nobody registered
  assert.match((await lastOut(sim)).body.text, /being built/);
});

test('TAMIL switches language; unknown text gets a question that helps, never "did not understand"', async () => {
  await say(sim, { kind: 'text', text: 'TAMIL' });
  assert.match((await lastOut(sim)).body.text, /சொல்லுங்கள், இன்று/);
  assert.equal((await getContact(sim))?.lang, 'ta');
  await say(sim, { kind: 'text', text: 'ENGLISH' });
  await say(sim, { kind: 'text', text: 'asdfgh' });
  const m = (await lastOut(sim)).body;
  assert.match(m.text, /What do you need help with/);
  assert.doesNotMatch(m.text, /did not understand|Sorry/);
  assert.deepEqual(m.buttons.map((b: any) => b.id), ['clr:service', 'clr:shop', 'menu:property']);
});

test('WhatsApp limits are enforced for every channel', async () => {
  const b = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `b${i}`, title: `Option ${i}` }));
  await assert.rejects(send(sim, { kind: 'buttons', text: 'x', buttons: b(4) }), /buttons: 4/);
  await assert.rejects(send(sim, { kind: 'buttons', text: 'x', buttons: [{ id: 'a', title: 'This title is far too long' }] }), /max 20/);
  await assert.rejects(send(sim, { kind: 'list', text: 'x', buttonLabel: 'Go', sections: [{ rows: b(11).map((r) => ({ ...r })) }] }), /list rows: 11/);
});

test('job queue: fires on time-skip, in order, and can be cancelled', async () => {
  const ran: string[] = [];
  registerJobHandler('test.ping', async (p) => { ran.push(p.name); });
  await enqueue({ type: 'test.ping', delayMs: 2 * 60_000, payload: { name: 'second' } });
  await enqueue({ type: 'test.ping', delayMs: 1 * 60_000, payload: { name: 'first' } });
  await enqueue({ type: 'test.ping', delayMs: 60_000, key: 'round:1', payload: { name: 'cancelled' } });
  assert.equal(await cancelJobs('round:1'), 1);
  assert.equal(await runDueJobs(), 0);
  const r = await (await post(`${local}/sim/api/clock/skip`, { minutes: 3 })).json();
  assert.equal(r.jobsRun, 2);
  assert.deepEqual(ran, ['first', 'second']);
});

test('time-skip steps through self-rescheduling jobs at their own times', async () => {
  const { clock } = await import('../src/clock.js');
  const seen: number[] = [];
  registerJobHandler('test.tick', async (p, job) => {
    // Runs AT its own time (within real-time drift), not at the skip target.
    assert.ok(Math.abs(clock.now().getTime() - new Date(job.run_at).getTime()) < 1000);
    seen.push(p.n);
    if (p.n < 5) await enqueue({ type: 'test.tick', delayMs: 60_000, payload: { n: p.n + 1 } });
  });
  await enqueue({ type: 'test.tick', delayMs: 60_000, payload: { n: 1 } });
  const r = await (await post(`${local}/sim/api/clock/skip`, { minutes: 3 })).json();
  assert.deepEqual(seen, [1, 2, 3]); // +1, +2, +3 min; the 4th is due at +4
  assert.equal(r.jobsRun, 3);
  await post(`${local}/sim/api/clock/skip`, { minutes: 10 });
  assert.deepEqual(seen, [1, 2, 3, 4, 5]);
});

test('failing job retries, then is marked failed', async () => {
  let calls = 0;
  registerJobHandler('test.fail', async () => { calls++; throw new Error('boom'); });
  const id = await enqueue({ type: 'test.fail' });
  for (let i = 0; i < 3; i++) { await runDueJobs(); await post(`${local}/sim/api/clock/skip`, { minutes: 5 }); }
  const db = await getDb();
  const row = (await db.query<any>('select status, attempts from jobs where id = $1', [id])).rows[0];
  assert.equal(calls, 3);
  assert.equal(row.status, 'failed');
});

test('24-hour rule on a simulated phone follows the app clock', async () => {
  await post(`${local}/sim/api/clock/skip`, { minutes: 25 * 60 });
  assert.equal(await send(sim, { kind: 'text', text: 'free text after 25 h' }), 'blocked_window');
  assert.equal(await send(sim, { kind: 'template', name: 'job_alert', lang: 'en', params: ['Plumber'], fallbackText: 'New job: Plumber', buttons: [{ id: 'avail:1', title: 'Available' }] }), 'sent');
  const m = await lastOut(sim);
  assert.equal(m.kind, 'buttons'); // simulator shows the template as its fallback with buttons
});

function signedHook(body: unknown, secret = 'test-app-secret') {
  const raw = JSON.stringify(body);
  const sig = 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
  return post(`${hook}/webhook`, raw, { 'X-Hub-Signature-256': sig });
}
const waText = (from: string, id: string, text: string) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '15550000000', phone_number_id: 'PNID' },
    contacts: [{ wa_id: from, profile: { name: 'Real Tester' } }],
    messages: [{ from, id, timestamp: '1764800000', type: 'text', text: { body: text } }],
  } }] }],
});

test('webhook: subscription check', async () => {
  assert.equal(await (await fetch(`${hook}/webhook?hub.mode=subscribe&hub.verify_token=test-verify&hub.challenge=42`)).text(), '42');
  assert.equal((await fetch(`${hook}/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=42`)).status, 403);
});

test('webhook: rejects unsigned or wrongly signed posts', async () => {
  assert.equal((await post(`${hook}/webhook`, waText('919876543210', 'wamid.x', 'hi'))).status, 401);
  assert.equal((await signedHook(waText('919876543210', 'wamid.x', 'hi'), 'other-secret')).status, 401);
});

test('webhook: real phone "hi" -> language buttons via WhatsApp sender; retries are deduped', async () => {
  const real = '919876543210';
  const payload = waText(real, 'wamid.IN1', 'hi');
  assert.equal((await signedHook(payload)).status, 200);
  await until(async () => waSent.length >= 1);
  assert.equal(waSent[0].phone, real);
  assert.equal(waSent[0].msg.kind, 'buttons'); // English / தமிழ்
  assert.deepEqual(waSent[0].msg.buttons.map((b: any) => b.id), ['consent:lang:en', 'consent:lang:ta']);
  assert.equal((await getContact(real))?.channel, 'whatsapp');
  assert.equal((await getContact(real))?.display_name, 'Real Tester');

  assert.equal((await signedHook(payload)).status, 200); // Meta retry of the same message
  await new Promise((r) => setTimeout(r, 300));
  const db = await getDb();
  assert.equal((await db.query("select 1 from messages where phone = $1 and direction = 'in'", [real])).rows.length, 1);
  assert.equal((await fetch(`${local}/sim/api/phones/${real}/messages`)).status, 404); // real chats: dashboard only
  assert.equal(waSent.length, 1); // the retry sent nothing new
});

test('real phone 24-hour window uses the REAL clock, not the skipped app clock', async () => {
  // The app clock is now 25+ hours ahead, but the real phone wrote seconds ago in real time.
  assert.equal(await send('919876543210', { kind: 'text', text: 'still inside the window' }), 'sent');
});

test('Graph payloads match Meta shapes', () => {
  const p: any = toGraphPayload('919876543210', { kind: 'buttons', text: 'Pick', buttons: [{ id: 'a', title: 'A' }] });
  assert.equal(p.interactive.type, 'button');
  assert.deepEqual(p.interactive.action.buttons[0], { type: 'reply', reply: { id: 'a', title: 'A' } });
  const t: any = toGraphPayload('919876543210', { kind: 'template', name: 'job_alert', lang: 'en', params: ['x'], fallbackText: 'x', buttons: [{ id: 'avail:9', title: 'Available' }] });
  assert.equal(t.template.components[1].parameters[0].payload, 'avail:9');
});

test('simulator and clock refuse tunnelled or foreign-host requests', async () => {
  assert.equal((await fetch(`${local}/sim/api/phones`, { headers: { 'cf-connecting-ip': '1.2.3.4' } })).status, 403);
  assert.equal((await fetch(`${local}/sim/api/phones`, { headers: { 'x-forwarded-for': '1.2.3.4' } })).status, 403);
  assert.equal((await fetch(`${hook}/sim/api/phones`)).status, 404); // webhook port serves only /webhook
});

test('deleting a contact erases messages but keeps the audit log', async () => {
  const c = await getContact(sim);
  await audit({ actor: 'system', action: 'test.event', subjectRef: c!.ref, reason: 'test' });
  const db = await getDb();
  await db.query('delete from contacts where phone = $1', [sim]);
  assert.equal((await db.query('select 1 from messages where phone = $1', [sim])).rows.length, 0);
  assert.equal((await db.query("select 1 from audit_log where subject_ref = $1 and action = 'test.event'", [c!.ref])).rows.length, 1);
});
