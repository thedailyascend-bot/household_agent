// The agent does things when asked in words ("can you request again"), after a Yes. Plain words need no AI;
// other wordings use the one guide call, which may name an action. The Anthropic API is faked: no cost.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: 'test-key-not-real', AI_READS_REPLIES: 'off', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', AGENT_WHATSAPP_NUMBER: '', PUBLIC_SITE_URL: '',
});

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const realFetch = globalThis.fetch;
const sent: any[] = [];
let pick: { kind: string; action?: string; reply?: string } = { kind: 'not_question' };
globalThis.fetch = (async (url: any, init?: any) => {
  if (!String(url).startsWith('https://api.anthropic.com/')) return realFetch(url, init);
  const body = JSON.parse(init.body);
  // the free-message decision is tested in ai-decide.test.ts; here it fails, so the backup (rules, then guide) runs
  if (body.tools?.[0]?.name === 'decide') return new Response('{"error":{"message":"test: decision off"}}', { status: 503 });
  sent.push(body);
  const tool = body.tools?.[0]?.name;
  const input = tool === 'guide_reply' ? pick : { kind: 'none', urgency: 'unsaid', description: 'x' };
  return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 'tu_1', name: tool, input }], stop_reason: 'tool_use', usage: { input_tokens: 900, output_tokens: 40 } }),
    { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { cancelJobs } = await import('../src/jobs/queue.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const text = (phone: string, t: string) => post(`/sim/api/phones/${phone}/inbound`, { kind: 'text', text: t });
const tap = (phone: string, id: string) => post(`/sim/api/phones/${phone}/inbound`, { kind: 'choice', id, title: id });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const lastOut = async (phone: string) => (await q<any>("select body from messages where phone = $1 and direction = 'out' order by id desc limit 1", [phone]))[0].body;
const requests = (phone: string) => q<any>('select id, category_id, description, location_name, status from requests where seeker_phone = $1 order by id', [phone]);
const buttonIds = (b: any) => (b.buttons ?? []).map((x: any) => x.id) as string[];

before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  await cancelJobs('privacy.retention'); await cancelJobs('reports.monthly'); await cancelJobs('billing.daily');
});
after(async () => { await app.stop(); globalThis.fetch = realFetch; });

async function customer(name: string) {
  const phone = (await (await post('/sim/api/phones', { name })).json()).phone as string;
  await text(phone, 'hi'); await tap(phone, 'consent:yes:en');
  return phone;
}
/** A request nobody can answer (no carpenters here): it ends "unanswered" at once. */
async function unansweredRequest(name: string) {
  const p = await customer(name);
  await text(p, 'door hinge broken, need carpenter');
  await text(p, 'Korattur');
  const [r] = await requests(p);
  assert.equal(r.status, 'unanswered');
  return { p, r };
}

test('nobody was free: the message has an "Ask again" button that asks again for the same need and place', async () => {
  const { p, r } = await unansweredRequest('Button');
  const msg = await lastOut(p);
  assert.deepEqual(buttonIds(msg), [`act:yes:repeat_request:${r.id}`, `act:yes:notify_me:${r.id}`]);
  await tap(p, `act:yes:repeat_request:${r.id}`);
  const all = await requests(p);
  assert.equal(all.length, 2);
  assert.equal(all[1].category_id, r.category_id);
  assert.equal(all[1].description, r.description);
  assert.equal(all[1].location_name, 'Korattur');
  // the old button no longer applies: nothing is sent twice
  await tap(p, `act:yes:repeat_request:${r.id}`);
  assert.equal((await requests(p)).length, 2);
  assert.match((await lastOut(p)).text, /can no longer be done/);
});

test('"can you request again" is asked as Yes / No, with no AI call, and Yes asks again', async () => {
  const { p, r } = await unansweredRequest('Words');
  const n = sent.length;
  await text(p, 'can you request again');
  assert.equal(sent.length, n, 'no AI call');
  const msg = await lastOut(p);
  assert.match(msg.text, /Shall we ask again near Korattur for Carpenter: "door hinge broken, need carpenter"\?/);
  assert.deepEqual(buttonIds(msg), [`act:yes:repeat_request:${r.id}`, 'act:no']);
  await tap(p, 'act:no');
  assert.equal((await requests(p)).length, 1);
  assert.match((await lastOut(p)).text, /nothing was done/);
  await text(p, 'please search again');
  await tap(p, `act:yes:repeat_request:${r.id}`);
  assert.equal((await requests(p)).length, 2);
});

test('"any update?" tells the status; "tamil la pesu" switches language; no AI calls', async () => {
  const { p } = await unansweredRequest('Status');
  const n = sent.length;
  await text(p, 'any update?');
  assert.match((await lastOut(p)).text, /Nobody was free for your last request, Carpenter/);
  await text(p, 'tamil la pesu');
  assert.equal((await q<any>('select lang from contacts where phone = $1', [p]))[0].lang, 'ta');
  assert.equal(sent.length, n);
});

test('other wordings: the one guide call names an action from what can be done now, and it is asked first', async () => {
  const { p, r } = await unansweredRequest('AI words');
  pick = { kind: 'action', action: 'repeat_request' };
  const n = sent.length;
  await text(p, 'could you have another go at it?');
  assert.equal(sent.length, n + 1, 'exactly one AI call');
  const user = sent.at(-1).messages[0].content as string;
  assert.match(user, /Can do now:\n(- .*\n)*- repeat_request: Shall we ask again near Korattur/);
  assert.doesNotMatch(user, /cancel_request/, 'nothing open to cancel, so not offered');
  assert.deepEqual(buttonIds(await lastOut(p)), [`act:yes:repeat_request:${r.id}`, 'act:no']);
  assert.equal((await requests(p)).length, 1, 'nothing done before the Yes');
});

test('an action that does not apply now is never offered, even if the AI names it', async () => {
  const p = await customer('Nothing open');
  pick = { kind: 'action', action: 'cancel_request' };
  await text(p, 'could you drop my booking?');
  const msg = await lastOut(p);
  assert.ok(!buttonIds(msg).some((id) => id.startsWith('act:yes')), JSON.stringify(msg));
  pick = { kind: 'not_question' };
});
