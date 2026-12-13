// First contact: "hi" -> English / Tamil buttons -> a short notice in that language with the policy link for that
// language -> I agree / I don't agree. A first message that is a real question skips the language buttons (its
// language is read from the words), and the question is answered once they agree; never before, never on a decline.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on', RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '',
  AGENT_WHATSAPP_NUMBER: '', PUBLIC_SITE_URL: 'https://example.in', PRIVACY_POLICY_URL: '', PRIVACY_POLICY_URL_TA: '',
});

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { cancelJobs } = await import('../src/jobs/queue.js');
const { detectLang } = await import('../src/privacy/consent.js');
const { CONSENT_VERSION } = await import('../src/privacy/policy.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const say = (phone: string, body: unknown) => post(`/sim/api/phones/${phone}/inbound`, body);
const text = (phone: string, t: string) => say(phone, { kind: 'text', text: t });
const tap = (phone: string, id: string) => say(phone, { kind: 'choice', id, title: id });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const outs = async (phone: string) => (await q<any>("select body from messages where phone = $1 and direction = 'out' order by id", [phone])).map((r) => r.body);
const lastOut = async (phone: string) => (await outs(phone)).at(-1);
const state = async (phone: string) => (await q<any>('select flow, step, data from conversation_state where phone = $1', [phone]))[0];
const newPhone = async (name: string) => (await (await post('/sim/api/phones', { name })).json()).phone as string;
const ids = (m: any) => (m?.buttons ?? []).map((b: any) => b.id);

before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  await cancelJobs('privacy.retention'); await cancelJobs('reports.monthly'); await cancelJobs('billing.daily');
});
after(async () => { await app.stop(); });

test('language read from a first message: Tamil script, English, and Tanglish / no words (ask)', () => {
  assert.equal(detectLang('குழாய் கசிவு, பிளம்பர் வேண்டும்'), 'ta');
  assert.equal(detectLang('need a plumber in Ambattur'), 'en');
  assert.equal(detectLang('need plumber in Anna Nagar today'), 'en');
  assert.equal(detectLang('plumber venum Ambattur la'), undefined);
  assert.equal(detectLang('fan odala'), undefined);
  assert.equal(detectLang('👍 123'), undefined);
});

for (const greeting of ['hi', 'Hello!', 'vanakkam', 'வணக்கம்']) {
  test(`"${greeting}" first gets only the English / Tamil buttons, and nothing is kept to replay`, async () => {
    const p = await newPhone(`Greeter ${greeting}`);
    await text(p, greeting);
    const out = await outs(p);
    assert.equal(out.length, 1);
    assert.deepEqual(ids(out[0]), ['consent:lang:en', 'consent:lang:ta']);
    assert.deepEqual(out[0].buttons.map((b: any) => b.title), ['English', 'தமிழ்']);
    assert.equal((await q('select pending_inbound from contacts where phone = $1', [p]))[0].pending_inbound, null);
    assert.equal((await q('select consent_version from contacts where phone = $1', [p]))[0].consent_version, null);
  });
}

test('choosing Tamil: the short notice in Tamil with the Tamil policy link and Tamil buttons; agreeing records consent', async () => {
  const p = await newPhone('Tamil picker');
  await text(p, 'hi');
  await tap(p, 'consent:lang:ta');
  const n = await lastOut(p);
  assert.match(n.text, /தொடங்கும் முன்/);
  assert.match(n.text, /https:\/\/example\.in\/privacy\/ta/);
  assert.doesNotMatch(n.text, /https:\/\/example\.in\/privacy(?!\/ta)/); // not the English link
  assert.doesNotMatch(n.text, /before we start|Payments:|கட்டணம்:/); // one language; the full policy stays on the website
  assert.deepEqual(n.buttons.map((b: any) => [b.id, b.title]), [['consent:yes:ta', 'ஒப்புக்கொள்கிறேன்'], ['consent:no:ta', 'வேண்டாம்']]);
  assert.equal((await q('select lang from contacts where phone = $1', [p]))[0].lang, 'ta');
  await tap(p, 'consent:yes:ta');
  const c = (await q('select lang, consent_version, ref from contacts where phone = $1', [p]))[0];
  assert.equal(c.consent_version, CONSENT_VERSION);
  assert.equal(c.lang, 'ta');
  const log = await q<any>("select data from audit_log where action = 'consent.given' and subject_ref = $1", [c.ref]);
  assert.equal(log.length, 1);
  assert.equal(log[0].data.lang, 'ta');
  const menu = await lastOut(p);
  assert.ok(menu.sections, 'the menu follows');
  assert.match(menu.text, /வணக்கம்/);
  // Later messages stay in Tamil.
  await text(p, 'hi');
  assert.match((await lastOut(p)).text, /வணக்கம்/);
});

test('choosing English: the short notice in English with the English policy link', async () => {
  const p = await newPhone('English picker');
  await text(p, 'hello');
  await tap(p, 'consent:lang:en');
  const n = await lastOut(p);
  assert.match(n.text, /before we start/);
  assert.match(n.text, /Privacy policy and terms: https:\/\/example\.in\/privacy\n/);
  assert.doesNotMatch(n.text, /\/privacy\/ta|[஀-௿]/);
  assert.deepEqual(ids(n), ['consent:yes:en', 'consent:no:en']);
  await tap(p, 'consent:yes:en');
  assert.equal((await q('select lang from contacts where phone = $1', [p]))[0].lang, 'en');
  assert.ok((await lastOut(p)).sections, 'the menu follows');
});

test('a first question in English: no language buttons, English notice, and the question is answered after I agree', async () => {
  const p = await newPhone('English asker');
  await text(p, 'pipe leak in kitchen, need plumber today');
  const out = await outs(p);
  assert.equal(out.length, 1, 'only the notice');
  assert.match(out[0].text, /before we start/);
  assert.deepEqual(ids(out[0]), ['consent:yes:en', 'consent:no:en']);
  assert.equal(await state(p).then((s) => s?.flow), 'consent'); // nothing started before consent
  assert.equal((await q('select 1 from requests where seeker_phone = $1', [p])).length, 0);
  await tap(p, 'consent:yes:en');
  const s = await state(p);
  assert.equal(s.flow, 'service', `the stored question was not answered: ${JSON.stringify(await lastOut(p))}`);
  assert.equal((await q('select pending_inbound from contacts where phone = $1', [p]))[0].pending_inbound, null);
});

test('a first question in Tamil: Tamil notice with the Tamil link, and the question is answered (in Tamil) after agreeing', async () => {
  const p = await newPhone('Tamil asker');
  await text(p, 'சமையலறையில் குழாய் கசிவு, பிளம்பர் வேண்டும்');
  const out = await outs(p);
  assert.equal(out.length, 1, 'only the notice');
  assert.match(out[0].text, /தொடங்கும் முன்/);
  assert.match(out[0].text, /\/privacy\/ta/);
  assert.deepEqual(ids(out[0]), ['consent:yes:ta', 'consent:no:ta']);
  await tap(p, 'consent:yes:ta');
  assert.equal((await state(p)).flow, 'service');
  assert.match((await lastOut(p)).text, /[஀-௿]/);
});

test('a first question in Tanglish: asked to pick the language, the question is still kept and answered after agreeing', async () => {
  const p = await newPhone('Tanglish asker');
  await text(p, 'pipe leak, plumber venum today');
  assert.deepEqual(ids(await lastOut(p)), ['consent:lang:en', 'consent:lang:ta']);
  await tap(p, 'consent:lang:en');
  await text(p, 'hi'); // a greeting while the notice waits: the notice again in the picked language; the question is not replaced
  assert.deepEqual(ids(await lastOut(p)), ['consent:yes:en', 'consent:no:en']);
  await tap(p, 'consent:yes:en');
  assert.equal((await state(p)).flow, 'service');
});

test('typing a language name before consent picks it, like the buttons', async () => {
  const p = await newPhone('Types tamil');
  await text(p, 'hi');
  await text(p, 'tamil');
  assert.deepEqual(ids(await lastOut(p)), ['consent:yes:ta', 'consent:no:ta']);
});

test("I don't agree: the question is not answered, everything about them is deleted", async () => {
  const p = await newPhone('Decliner asker');
  await text(p, 'need an electrician, fan not working');
  const ref = (await q('select ref from contacts where phone = $1', [p]))[0].ref;
  await tap(p, 'consent:no:en');
  assert.equal((await q('select 1 from contacts where phone = $1', [p])).length, 0);
  assert.equal((await q('select 1 from messages where phone = $1', [p])).length, 0);
  assert.equal((await q('select 1 from conversation_state where phone = $1', [p])).length, 0);
  assert.equal((await q('select 1 from requests where seeker_phone = $1', [p])).length, 0);
  assert.deepEqual((await q('select action from audit_log where subject_ref = $1 order by id', [ref])).map((r) => r.action), ['consent.declined', 'data.deleted']);
  // Declining after picking Tamil deletes the same way.
  const t = await newPhone('Tamil decliner');
  await text(t, 'hi'); await tap(t, 'consent:lang:ta');
  await tap(t, 'consent:no:ta');
  assert.equal((await q('select 1 from contacts where phone = $1', [t])).length, 0);
  assert.equal((await q('select 1 from conversation_state where phone = $1', [t])).length, 0);
});

test('an old language button tapped after agreeing just switches the language', async () => {
  const p = await newPhone('Late tapper');
  await text(p, 'hi'); await tap(p, 'consent:lang:en'); await tap(p, 'consent:yes:en');
  await tap(p, 'consent:lang:ta');
  assert.equal((await q('select lang, consent_version from contacts where phone = $1', [p]))[0].lang, 'ta');
  assert.match((await lastOut(p)).text, /வணக்கம்/);
});
