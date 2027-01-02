// First contact: "hi" -> English / Tamil buttons -> "What do you need?" -> once they said it, a short notice in that language with the policy link for that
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
  assert.match((await lastOut(p)).text, /சொல்லுங்கள், இன்று/); // the menu: what do you need?
  await tap(p, 'sup:start');
  const s0 = await lastOut(p);
  assert.match(s0.text, /^தொடங்கும் முன்/);
  assert.match(s0.text, /\n\nதனியுரிமைக் கொள்கை: https:\/\/example\.in\/privacy\/ta$/);
  assert.ok([...s0.text.split('\n\nதனியுரிமைக்')[0]].length < 260, 'two short lines, then the link');
  assert.deepEqual(s0.buttons.map((b: any) => [b.id, b.title]), [['consent:yes:ta', 'ஒப்புக்கொள்கிறேன்'], ['consent:no:ta', 'வேண்டாம்'], ['consent:more:ta', 'மேலும் படிக்க']]);
  await tap(p, 'consent:more:ta'); // the full notice, in Tamil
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
  assert.deepEqual(ids(await lastOut(p)), ['sup:end'], 'what they chose goes on');
  await tap(p, 'sup:end');
  // Later messages stay in Tamil.
  await text(p, 'hi');
  assert.match((await lastOut(p)).text, /வணக்கம்!/);
});

test('choosing English: the short notice in English with the English policy link', async () => {
  const p = await newPhone('English picker');
  await text(p, 'hello');
  await tap(p, 'consent:lang:en');
  assert.match((await lastOut(p)).text, /what do you need today\?|everything we can do/);
  await text(p, 'need a plumber');
  const n = await lastOut(p);
  assert.match(n.text, /^Before we start: [^\n]+We never sell your data\.\n\nIf you are 18 or older[^\n]+tap I agree\.\n\nPrivacy policy: https:\/\/example\.in\/privacy$/);
  assert.ok(n.text.split('\n\nPrivacy policy')[0].length < 260, 'two short lines, then the link');
  await text(p, 'read more'); // typed or tapped: the full notice, and the need still waits
  const full = await lastOut(p);
  assert.deepEqual(full.buttons.map((b: any) => b.id).join(), 'consent:yes:en,consent:no:en');
  assert.match(full.text, /year of birth, ID photo and selfie[\s\S]*DELETE MY DATA[\s\S]*GRIEVANCE[\s\S]*Data Protection Board of India/);
  assert.match(full.text, /Privacy policy and terms: https:\/\/example\.in\/privacy\n/);
  assert.doesNotMatch(n.text, /\/privacy\/ta|[஀-௿]/);
  assert.deepEqual(ids(n), ['consent:yes:en', 'consent:no:en', 'consent:more:en']);
  await tap(p, 'consent:yes:en');
  assert.equal((await q('select lang from contacts where phone = $1', [p]))[0].lang, 'en');
  assert.equal((await state(p)).flow, 'service', 'their need goes on');
});

test('hi, English, Find a worker, Plumber: the notice comes only then, and the plumber question follows I agree', async () => {
  const p = await newPhone('Step by step');
  const asked = async () => ids(await lastOut(p)).includes('consent:yes:en');
  await text(p, 'hi'); assert.equal(await asked(), false);
  await tap(p, 'consent:lang:en'); assert.equal(await asked(), false);
  await text(p, 'ok'); assert.equal(await asked(), false, 'no need in it');
  await tap(p, 'menu:service'); assert.equal(await asked(), false);
  assert.match((await lastOut(p)).text, /What needs to be done at home\?/, 'asked in words, no list');
  const plumber = { id: `svc:cat:${(await q<any>("select id from categories where slug = 'plumber'"))[0].id}` };
  await tap(p, plumber.id); assert.equal(await asked(), true);
  assert.equal((await q('select consent_version from contacts where phone = $1', [p]))[0].consent_version, null);
  await tap(p, 'consent:yes:en');
  assert.match((await lastOut(p)).text, /Plumber, sure\. What is the problem/);
});

test('an item typed at "What item do you need?" is taken as that item after I agree; job, house and joining choices the same', async () => {
  const p = await newPhone('Item step');
  await text(p, 'hi'); await tap(p, 'consent:lang:en'); await tap(p, 'menu:shop');
  assert.match((await lastOut(p)).text, /What do you need\? The size or number/);
  await text(p, 'steel hooks');
  assert.deepEqual(ids(await lastOut(p)), ['consent:yes:en', 'consent:no:en', 'consent:more:en']);
  await tap(p, 'consent:yes:en');
  const s = await state(p);
  assert.equal(s.flow, 'service'); assert.equal(s.data.module, 'shop'); assert.match(JSON.stringify(s.data), /steel hooks/);

  for (const [menu, choice, then] of [['menu:register', 'reg:role:worker', /full name/], ['menu:property', 'prop:go:rent', /./], ['menu:jobs', 'jobs:join:job_seeker', /./]] as [string, string, RegExp][]) {
    const x = await newPhone(`Step ${menu}`);
    await text(x, 'hi'); await tap(x, 'consent:lang:en'); await tap(x, menu);
    assert.ok(!ids(await lastOut(x)).includes('consent:yes:en'), menu);
    assert.ok(JSON.stringify(await lastOut(x)).includes(choice), `${menu}: ${JSON.stringify(await lastOut(x))}`);
    await tap(x, choice);
    if (choice === 'prop:go:rent') { // only opens the question: the notice comes after their answer
      assert.match((await lastOut(x)).text, /What are you looking for/); await text(x, '2 bhk flat');
    }
    assert.deepEqual(ids(await lastOut(x)), ['consent:yes:en', 'consent:no:en', 'consent:more:en'], choice);
    assert.equal((await q('select 1 from members where phone = $1', [x])).length, 0, 'nothing saved before I agree');
    await tap(x, 'consent:yes:en');
    assert.match((await lastOut(x)).text, then);
    assert.ok(!(await lastOut(x)).text.includes('what do you need today?'), `${choice} goes on`);
  }
});

test('something we do not have: said at once, with the menu, and no notice', async () => {
  const p = await newPhone('Not offered');
  await text(p, 'need a plumber in Coimbatore');
  assert.deepEqual(ids(await lastOut(p)), ['nav:menu']);
  await tap(p, 'nav:menu');
  assert.match((await lastOut(p)).text, /what do you need today\?|everything we can do/);
});

test('a first question in English: no language buttons, English notice, and the question is answered after I agree', async () => {
  const p = await newPhone('English asker');
  await text(p, 'pipe leak in kitchen, need plumber today');
  const out = await outs(p);
  assert.equal(out.length, 1, 'only the notice');
  assert.match(out[0].text, /^Before we start/);
  assert.deepEqual(ids(out[0]), ['consent:yes:en', 'consent:no:en', 'consent:more:en']);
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
  assert.deepEqual(ids(out[0]), ['consent:yes:ta', 'consent:no:ta', 'consent:more:ta']);
  await tap(p, 'consent:yes:ta');
  assert.equal((await state(p)).flow, 'service');
  assert.match((await lastOut(p)).text, /[஀-௿]/);
});

test('a first question in Tanglish: straight to the notice, Tamil one tap away; the question is still kept and answered after agreeing', async () => {
  const p = await newPhone('Tanglish asker');
  await text(p, 'pipe leak, plumber venum today');
  assert.deepEqual(ids(await lastOut(p)), ['consent:yes:en', 'consent:no:en', 'consent:lang:ta']);
  assert.match((await lastOut(p)).text, /\n\nPrivacy policy: https:\/\/example\.in\/privacy$/, 'no room for a fourth button: a link');
  await text(p, 'hi'); // a greeting while the notice waits: one short line with the buttons; the question is not replaced
  assert.deepEqual(ids(await lastOut(p)), ['consent:yes:en', 'consent:no:en', 'consent:more:en']);
  await tap(p, 'consent:yes:en');
  assert.equal((await state(p)).flow, 'service');
});

test('typing a language name before consent picks it, like the buttons', async () => {
  const p = await newPhone('Types tamil');
  await text(p, 'hi');
  await text(p, 'tamil');
  assert.match((await lastOut(p)).text, /சொல்லுங்கள், இன்று/);
  await text(p, 'பிளம்பர் வேண்டும்');
  assert.deepEqual(ids(await lastOut(p)), ['consent:yes:ta', 'consent:no:ta', 'consent:more:ta']);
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
  assert.match((await lastOut(p)).text, /சொல்லுங்கள், இன்று/);
});

// ---- everything said in the first message: the result at once, the real search after I agree ----
const addMember = async (name: string, slug: string, role = 'worker', status = 'verified') => {
  const phone = await newPhone(name);
  await q(`insert into members (ref, phone, role, status, full_name, category_id, location, created_at, updated_at, verified_at)
    values ($1, $2, $3, $4, $5, (select id from categories where slug = $6), st_setsrid(st_makepoint(80.1548, 13.1143), 4326)::geography, now(), now(), now())`,
    [`m_first_${phone}`, phone, role, status, name, slug]);
  return phone;
};

test('a complete first message, misspelt: the number of verified plumbers comes before the notice; nobody is asked until I agree', async () => {
  const w = await addMember('First Plumber', 'plumber');
  await addMember('Second Plumber', 'plumber');
  await addMember('Unverified Plumber', 'plumber', 'worker', 'suspended');
  const p = await newPhone('Complete asker');
  const before = (await outs(w)).length;
  await text(p, 'i want the pulumber in the ambatuur');
  const out = await outs(p);
  assert.equal(out.length, 2);
  assert.match(out[0].text, /2 ID-verified people near Ambattur for: Plumber/);
  assert.doesNotMatch(out[0].text, /First Plumber|Second Plumber|\d{6,}/, 'a count only, no names or numbers');
  assert.deepEqual(ids(out[1]), ['consent:yes:en', 'consent:no:en', 'consent:more:en']);
  assert.equal((await q('select 1 from requests where seeker_phone = $1', [p])).length, 0);
  assert.equal((await outs(w)).length, before, 'nobody is asked before I agree');
  await tap(p, 'consent:yes:en');
  const r = (await q('select status, location_name, description from requests where seeker_phone = $1', [p]))[0];
  assert.deepEqual([r.status, r.location_name, r.description], ['searching', 'Ambattur', 'i want the pulumber in the ambatuur']);
  assert.match((await lastOut(p)).text, /checking with 2 verified people near you for: Plumber/);
  assert.equal((await outs(w)).length, before + 1);
});

test('the same in Tamil, with a Tamil place ending', async () => {
  const p = await newPhone('Complete Tamil');
  await text(p, 'அம்பத்தூரில் பிளம்பர் வேண்டும்');
  const out = await outs(p);
  assert.equal(out.length, 2);
  assert.match(out[0].text, /Ambattur அருகில்[\s\S]*2 பேர்/);
  await tap(p, 'consent:yes:ta');
  assert.equal((await q('select location_name from requests where seeker_phone = $1', [p]))[0].location_name, 'Ambattur');
});

test('Tanglish: the result comes at once, and again in Tamil if they pick it', async () => {
  const p = await newPhone('Complete Tanglish');
  await text(p, 'plumber venum Ambattur la');
  const out = await outs(p);
  assert.match(out[0].text, /2 ID-verified people near Ambattur/);
  assert.deepEqual(ids(out[1]), ['consent:yes:en', 'consent:no:en', 'consent:lang:ta']);
  await tap(p, 'consent:lang:ta');
  assert.deepEqual(ids(await lastOut(p)), ['consent:yes:ta', 'consent:no:ta', 'consent:more:ta']);
});

test('none nearby, a shop item, and a house: each says what there is', async () => {
  const none = await newPhone('No carpenter');
  await text(none, 'need a carpenter in Ambattur');
  assert.match((await outs(none))[0].text, /do not have a verified person near Ambattur right now for: Carpenter/);
  await addMember('First Hardware', 'hardware', 'shop');
  const item = await newPhone('Item asker');
  await text(item, 'need 3 meter PVC pipe in Ambattur');
  assert.match((await outs(item))[0].text, /1 verified shop near Ambattur/);
  const house = await newPhone('House asker');
  await text(house, '2 bhk house for rent in Ambattur under 15000');
  assert.match((await outs(house))[0].text, /Nothing near Ambattur matches/);
  const owner = await addMember('First Owner', 'plumber', 'owner');
  await q(`insert into listings (ref, property_id, member_id, purpose, ptype, bhk, price, location, area, status, published_at, expires_at, created_at, updated_at)
    values ('l_first1', 'FIRST1', (select id from members where phone = $1), 'rent', 'house', 2, 12000, st_setsrid(st_makepoint(80.1548, 13.1143), 4326)::geography, 'Ambattur', 'active', now(), now() + interval '30 days', now(), now())`, [owner]);
  const house2 = await newPhone('House asker two');
  await text(house2, '2 bhk house for rent in Ambattur under 15000');
  assert.match((await outs(house2))[0].text, /1 place that matches near Ambattur, at ₹12,000/);
  await tap(house2, 'consent:yes:en');
  assert.match((await lastOut(house2)).text, /1 verified option near Ambattur[\s\S]*\/h\//, 'the result itself, no more questions');
});

test('no result line when it would mislead: someone who IS a plumber, or no area given', async () => {
  for (const words of ['I am a plumber in Ambattur, I want to join', 'plumber job in Ambattur', 'need a plumber today']) {
    const p = await newPhone(words.slice(0, 20));
    await text(p, words);
    assert.equal((await outs(p)).length, 1, words);
  }
});

test('trade names with a slip are read; real words close to them are not', async () => {
  const { keywordUnderstander: k } = await import('../src/services/understand.js');
  const slug = async (w: string) => ((await k.understand(w)) as any)?.categorySlug;
  assert.equal(await slug('need a pulumber'), 'plumber');
  assert.equal(await slug('electrision needed'), 'electrician');
  assert.equal(await slug('carpentar venum'), 'carpenter');
  assert.equal(await slug('printer ink'), undefined);
  assert.equal(await slug('my number is wrong'), undefined);
  assert.equal(await slug('carpet cleaning'), undefined);
});

test('a worker who agreed to the longer notice before is not asked again at a job alert; one from before that is', async () => {
  for (const [v, asked] of [['2026-12-v4', false], ['2026-11-v3', true], [null, true]] as const) {
    const w = await addMember(`Old worker ${v}`, 'painter');
    await q('update contacts set consent_version = $2, consented_at = now() where phone = $1', [w, v]);
    // a notice left on their screen from before must not hold them either
    if (!asked) await q("insert into conversation_state (phone, flow, step, data, updated_at) values ($1, 'consent', 'notice', '{\"lang\":\"en\",\"at\":0}', now())", [w]);
    const c = await newPhone(`Needs painter ${v}`);
    await text(c, 'hi'); await tap(c, 'consent:lang:en'); await tap(c, 'consent:yes:en');
    await text(c, 'need a painter in Ambattur today');
    const alert = (await outs(w)).findLast((m) => ids(m).some((i: string) => i.startsWith('job:')));
    assert.ok(alert, `${v}: got the job alert`);
    await tap(w, ids(alert)[0]);
    const said = JSON.stringify((await outs(w)).slice(-2));
    assert.equal(/consent:/.test(said), asked, `${v}: ${said}`);
    if (!asked) {
      assert.match(said, /The customer is choosing/);
      assert.equal((await q('select consent_version v from contacts where phone = $1', [w]))[0].v, v, 'what they agreed to stays on record');
      await text(w, 'hi');
      assert.doesNotMatch(JSON.stringify(await lastOut(w)), /consent:/);
    }
    await q("update members set status = 'suspended' where phone = $1", [w]); // out of the way of the next round
  }
});
