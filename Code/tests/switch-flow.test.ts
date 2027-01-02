// A clear new request typed in the middle of another flow starts the right flow, unless the step is
// waiting for typed words (a price, an area, a description), where the words are that step's answer.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on', RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', AGENT_WHATSAPP_NUMBER: '', PUBLIC_SITE_URL: '',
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
const say = (phone: string, body: unknown) => post(`/sim/api/phones/${phone}/inbound`, body);
const text = (phone: string, t: string) => say(phone, { kind: 'text', text: t });
const tap = (phone: string, id: string) => say(phone, { kind: 'choice', id, title: id });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const state = async (phone: string) => (await q<any>('select flow, step, data from conversation_state where phone = $1', [phone]))[0];
const lastText = async (phone: string) => (await q<any>("select body from messages where phone = $1 and direction = 'out' order by id desc limit 1", [phone]))[0].body.text as string;
async function customer(name: string) {
  const phone = (await (await post('/sim/api/phones', { name })).json()).phone as string;
  await text(phone, 'hi'); await tap(phone, 'consent:yes:en');
  return phone;
}

before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  await cancelJobs('privacy.retention'); await cancelJobs('reports.monthly'); await cancelJobs('billing.daily');
});
after(async () => { await app.stop(); });

test('looking at property results and typing "i need 3 meter pipe pvc for the house work" starts a shop request', async () => {
  const s = await customer('Kavya');
  await text(s, 'need 2bhk flat for rent');
  await text(s, '-');
  await text(s, 'Ambattur OT');
  assert.equal((await state(s)).flow, 'property');
  await text(s, 'i need 3 meter pipe pvc for the house work');
  const st = await state(s);
  assert.equal(st.flow, 'service', `still in ${st.flow}/${st.step}: ${await lastText(s)}`);
  assert.equal(st.data.module, 'shop');
  assert.doesNotMatch(await lastText(s), /Property: what would you like to do\?/);
});

test('at the property menu or a button step, a typed worker request starts it too', async () => {
  const s = await customer('Arun');
  await tap(s, 'menu:property');
  await text(s, 'pipe leak, need plumber today');
  assert.equal((await state(s)).flow, 'service');
  const t = await customer('Divya');
  await tap(t, 'menu:property'); await tap(t, 'prop:go:rent');
  await text(t, 'fan not working, need electrician');
  assert.equal((await state(t)).flow, 'service');
});

test('at a step waiting for typed words, the words stay that step\'s answer', async () => {
  const s = await customer('Meena');
  await tap(s, 'menu:property'); await tap(s, 'prop:go:list').catch(() => {});
  await tap(s, 'prop:go:rent'); await tap(s, 'prop:t:flat'); await tap(s, 'prop:b:2');
  assert.equal((await state(s)).step, 's_budget');
  await text(s, 'near the plumber shop'); // not a budget: asked again, still in property
  assert.equal((await state(s)).flow, 'property');
  assert.equal((await state(s)).step, 's_budget');
});

test('in a service request at a button step, a typed house search leaves for property', async () => {
  const s = await customer('Ravi');
  await text(s, 'pipe leak, need plumber');
  const st = await state(s);
  assert.equal(st.flow, 'service');
  if (!['what', 'item', 'describe', 'where'].includes(st.step)) {
    await text(s, 'need 2bhk flat for rent');
    assert.equal((await state(s)).flow, 'property');
  }
  // the property menu typed request works too
  const t = await customer('Sita');
  await tap(t, 'menu:property');
  await text(t, '2bhk flat for rent');
  assert.match(await lastText(t), /the most you can pay in a month\?/);
  await text(t, 'Padi'); // an area instead of a budget: any budget, in Padi
  assert.match(await lastText(t), /Padi/);
  assert.equal((await state(t)).step, 'results');
});
