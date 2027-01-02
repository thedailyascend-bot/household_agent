// Phase 2 tests: consent, DELETE MY DATA, registration, verification queue, retention.
// In-memory database; never touches .env keys, real phones or data/.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on', AGENT_WHATSAPP_NUMBER: '', RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', GRIEVANCE_OFFICER_NAME: '', GRIEVANCE_OFFICER_EMAIL: '',
});

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, test } from 'node:test';

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { privateDir, uploadsDir } = await import('../src/config.js');
const { nameMatch, referableSql, isReferable } = await import('../src/members/members.js');
const { BADGE } = await import('../src/privacy/policy.js');
const { allTexts } = await import('../src/i18n.js');
const { TEMPLATES } = await import('../src/messaging/templates.js');
const { ensureRetentionScheduled } = await import('../src/privacy/retention.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  await (await import('../src/jobs/queue.js')).cancelJobs('reports.monthly'); await (await import('../src/jobs/queue.js')).cancelJobs('billing.daily'); // tested in phase7
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
});
after(async () => { await app.stop(); });

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const post = (p: string, body: unknown = {}, headers: Record<string, string> = {}) =>
  fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
const get = async (p: string) => (await fetch(base + p)).json() as Promise<any>;
const say = (phone: string, body: unknown) => post(`/sim/api/phones/${phone}/inbound`, body);
const text = (phone: string, t: string) => say(phone, { kind: 'text', text: t });
const tap = (phone: string, id: string) => say(phone, { kind: 'choice', id, title: id });
const photo = (phone: string) => say(phone, { kind: 'image', dataUrl: PNG });
const outs = async (phone: string) => ((await get(`/sim/api/phones/${phone}/messages`)) as any[]).filter((m) => m.direction === 'out');
const lastOut = async (phone: string) => (await outs(phone)).at(-1);
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;

async function newPhone(name: string, consent = true): Promise<string> {
  const phone = (await (await post('/sim/api/phones', { name })).json()).phone;
  await text(phone, 'hi');
  if (consent) await tap(phone, 'consent:yes:en');
  return phone;
}

async function catId(slug: string) { return (await q<{ id: number }>('select id from categories where slug = $1', [slug]))[0].id; }

async function registerWorker(phone: string, name: string, idType = 'aadhaar_masked') {
  await tap(phone, 'menu:register');
  await tap(phone, 'reg:role:worker');
  await text(phone, name);
  await text(phone, '1990');
  await tap(phone, `reg:cat:${await catId('plumber')}`);
  await say(phone, { kind: 'location', lat: 13.1143, lng: 80.1548, name: 'Ambattur OT' });
  await text(phone, '8 years');
  await text(phone, 'pipe leaks, bathroom fittings');
  await text(phone, 'Suresh 98765 43210');
  await tap(phone, 'reg:id:photo');
  await tap(phone, `reg:idt:${idType}`);
  await photo(phone);
  assert.match((await lastOut(phone)).body.text, /holding up \d fingers?\b/);
  await photo(phone);
  assert.match((await lastOut(phone)).body.text, /Last step: send a clear photo of yourself/); // shown to customers
  await text(phone, 'later');
  assert.match((await lastOut(phone)).body.text, /no hurry[\s\S]*Send it here/); // it is needed, and nothing is lost
  await photo(phone);
  assert.match((await lastOut(phone)).body.text, /Photo for customers: received[\s\S]*Submit for checking/);
  await tap(phone, 'reg:submit');
  return (await q<any>("select * from members where phone = $1 and role = 'worker'", [phone]))[0];
}

let customer = '';
let worker = '';
let workerId = 0;

test('privacy notice comes once they chose what they need; nothing is done with it until consent', async () => {
  customer = (await (await post('/sim/api/phones', { name: 'Anitha' })).json()).phone;
  await text(customer, 'hi');
  await tap(customer, 'consent:lang:en');
  await tap(customer, 'menu:service');
  await text(customer, 'plumber');
  assert.match((await lastOut(customer)).body.text, /^Before we start/);
  await tap(customer, 'consent:more:en');
  const notice = (await lastOut(customer)).body.text;
  assert.match(notice, /never store your Aadhaar number/);
  assert.match(notice, /18 or older/);
  await tap(customer, 'consent:lang:ta');
  assert.match((await lastOut(customer)).body.text, /^தொடங்கும் முன்/);
  await tap(customer, 'consent:more:ta');
  assert.match((await lastOut(customer)).body.text, /ஆதார்/);
  await tap(customer, 'menu:service'); // the notice is on their screen now
  assert.equal((await lastOut(customer)).body.buttons[0].id, 'consent:yes:ta'); // notice again (in the picked language), not the service
  await tap(customer, 'consent:yes:ta');
  // The plumber they asked for is carried on after agreeing, in Tamil: "Find a worker" tapped again does not drop it.
  assert.match((await lastOut(customer)).body.text, /பிளம்பர்[\s\S]*எந்தப் பகுதியில்/);
  const c = (await q('select lang, consent_version, ref from contacts where phone = $1', [customer]))[0];
  assert.equal(c.lang, 'ta');
  assert.ok(c.consent_version);
  assert.equal((await q("select 1 from audit_log where action = 'consent.given' and subject_ref = $1", [c.ref])).length, 1);
});

test('declining consent deletes everything about the person', async () => {
  const p = await newPhone('Decliner', false);
  const ref = (await q('select ref from contacts where phone = $1', [p]))[0].ref;
  await tap(p, 'consent:no');
  assert.equal((await q('select 1 from contacts where phone = $1', [p])).length, 0);
  assert.equal((await q('select 1 from messages where phone = $1', [p])).length, 0);
  assert.deepEqual((await q('select action, reason from audit_log where subject_ref = $1 order by id', [ref])).map((r) => r.action), ['consent.declined', 'data.deleted']);
});

test('DELETE MY DATA works even before consent, after a confirmation', async () => {
  const p = await newPhone('Quick deleter', false);
  await text(p, 'DELETE MY DATA');
  assert.deepEqual((await lastOut(p)).body.buttons.map((b: any) => b.id), ['delete:yes', 'delete:no']);
  await tap(p, 'delete:no');
  assert.match((await lastOut(p)).body.text, /nothing was deleted/);
  await text(p, 'delete my data');
  await tap(p, 'delete:yes');
  assert.equal((await q('select 1 from contacts where phone = $1', [p])).length, 0);
});

test('worker registration: name, 18+, skill, location, reference, ID photo, selfie -> waiting for review', async () => {
  worker = await newPhone('Ravi');
  const m = await registerWorker(worker, 'Ravi Kumar');
  workerId = Number(m.id);
  assert.equal(m.status, 'pending_review');
  assert.equal(m.full_name, 'Ravi Kumar');
  assert.equal(m.birth_year, 1990);
  assert.equal(m.reference_phone, '919876543210');
  assert.equal(m.id_method, 'manual');
  assert.equal(m.id_doc_type, 'aadhaar_masked');
  assert.ok(m.liveness_code >= 1 && m.liveness_code <= 5);
  assert.equal((await q('select 1 from members where id = $1 and location is not null', [workerId])).length, 1);
  assert.match((await lastOut(worker)).body.text, /24 hours/);

  // Photos moved to the private folder; the chat no longer points at them.
  const files = await q<{ kind: string; file: string }>('select kind, file from member_files where member_id = $1 order by kind', [workerId]);
  assert.deepEqual(files.map((f) => f.kind), ['id_photo', 'selfie']);
  for (const f of files) {
    assert.ok(existsSync(path.join(privateDir(), f.file)));
    assert.ok(!existsSync(path.join(uploadsDir(), f.file)));
    assert.equal((await fetch(`${base}/sim/media/${f.file}`)).status, 404);
  }
  const imgs = await q("select body from messages where phone = $1 and kind = 'image'", [worker]);
  assert.ok(imgs.every((r: any) => r.body.private === true && !r.body.file));
});

test('a worker can share a contact card as the reference (typed still works)', async () => {
  const w = await newPhone('Contact ref');
  await tap(w, 'menu:register');
  await tap(w, 'reg:role:worker');
  await text(w, 'Mani Kumar');
  await text(w, '1991');
  await tap(w, `reg:cat:${await catId('plumber')}`);
  await say(w, { kind: 'location', lat: 13.1143, lng: 80.1548, name: 'Ambattur OT' });
  await text(w, '5'); await text(w, '-');
  assert.match((await lastOut(w)).body.text, /Share their contact/);
  // A card with a landline or no usable number is refused with a clear hint; the step stays open.
  await say(w, { kind: 'contact', name: 'Office', number: '044 2625 1111' });
  assert.match((await lastOut(w)).body.text, /share the contact of that person \(an Indian mobile number\)/i);
  await say(w, { kind: 'contact', name: 'Selvam (past customer)', number: '+91 90000 90011' });
  assert.equal((await lastOut(w)).body.kind, 'buttons'); // moved on to the ID check
  const m = (await q<any>("select reference_name, reference_phone from members where phone = $1 and role = 'worker'", [w]))[0];
  assert.equal(m.reference_name, 'Selvam (past customer)');
  assert.equal(m.reference_phone, '919000090011');
  // The simulator refuses a card without a number.
  assert.equal((await say(w, { kind: 'contact', name: 'X', number: '' })).status, 400);
});

test('a worker can change the reference or location from the summary', async () => {
  const w2 = await newPhone('Edit worker');
  await tap(w2, 'menu:register');
  await tap(w2, 'reg:role:worker');
  await text(w2, 'Ganesh Babu');
  await text(w2, '1990');
  await tap(w2, `reg:cat:${await catId('plumber')}`);
  await say(w2, { kind: 'location', lat: 13.1143, lng: 80.1548, name: 'Ambattur OT' });
  await text(w2, 'since 2015'); await text(w2, '-');
  await text(w2, 'Suresh 98765 43210');
  await tap(w2, 'reg:id:photo');
  await tap(w2, 'reg:idt:pan');
  await photo(w2);
  await photo(w2);
  await photo(w2); // photo for customers
  await tap(w2, 'reg:edit');
  const rows = (await lastOut(w2)).body.sections[0].rows.map((r: any) => r.id);
  assert.deepEqual(rows, ['reg:edit:name', 'reg:edit:birth_year', 'reg:edit:category', 'reg:edit:location', 'reg:edit:experience', 'reg:edit:reference', 'reg:edit:id', 'reg:edit:selfie', 'reg:edit:profile_photo', 'reg:edit:back']);
  await tap(w2, 'reg:edit:reference');
  await say(w2, { kind: 'contact', name: 'Selvam', number: '+91 90000 90011' });
  assert.match((await lastOut(w2)).body.text, /Reference: Selvam \(…0011\)[\s\S]*Submit for checking/);
  await tap(w2, 'reg:submit');
  assert.equal((await q<any>("select status from members where phone = $1 and role = 'worker'", [w2]))[0].status, 'pending_review');
});

test('WhatsApp contact cards are read as one contact (first card with a number)', async () => {
  const { parseWebhook } = await import('../src/channels/whatsapp/webhook.js');
  const msg = (m: any) => ({ entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: 'P' }, messages: [{ from: '919876500001', id: 'wamid.1', ...m }] } }] }] });
  const [a] = parseWebhook(msg({ type: 'contacts', contacts: [{ name: { formatted_name: 'Selvam K' }, phones: [{ phone: '+91 98765 43210', wa_id: '919876543210', type: 'CELL' }] }] }), 'P') as any[];
  assert.deepEqual({ kind: a.kind, name: a.name, number: a.number, from: a.phone }, { kind: 'contact', name: 'Selvam K', number: '919876543210', from: '919876500001' });
  const [b] = parseWebhook(msg({ type: 'contacts', contacts: [{ name: { formatted_name: 'No number' }, phones: [] }] }), 'P') as any[];
  assert.equal(b.kind, 'unsupported');
});

test('broker and owner registrations reach review', async () => {
  const b = await newPhone('Broker');
  await tap(b, 'menu:register');
  await tap(b, 'reg:role:broker');
  await text(b, 'Senthil Raj');
  await text(b, '1979');
  assert.deepEqual((await lastOut(b)).body.buttons.map((x: any) => x.id), ['reg:biz:own', 'reg:biz:agency']); // agency question has buttons
  await tap(b, 'reg:biz:own'); // works alone
  await say(b, { kind: 'location', lat: 13.11, lng: 80.15, name: 'Office' });
  await tap(b, 'reg:id:photo');
  await tap(b, 'reg:idt:pan');
  await photo(b);
  await photo(b);
  await tap(b, 'reg:submit');
  const bm = (await q<any>("select * from members where phone = $1 and role = 'broker'", [b]))[0];
  assert.equal(bm.status, 'pending_review');
  assert.equal(bm.business_name, null);

  // A broker with an agency: tap "I have an agency", then type the name.
  const b2 = await newPhone('Agency broker');
  await tap(b2, 'menu:register');
  await tap(b2, 'reg:role:broker');
  await text(b2, 'Joseph Raj');
  await text(b2, '1985');
  await tap(b2, 'reg:biz:agency');
  assert.match((await lastOut(b2)).body.text, /agency name/i);
  await text(b2, 'Raj Properties');
  assert.equal((await lastOut(b2)).body.kind, 'location_request');
  assert.equal((await q<any>("select business_name from members where phone = $1 and role = 'broker'", [b2]))[0].business_name, 'Raj Properties');
  // Typing "-" still means on their own (older habit).
  const b3 = await newPhone('Dash broker');
  await tap(b3, 'menu:register');
  await tap(b3, 'reg:role:broker');
  await text(b3, 'Kumar');
  await text(b3, '1990');
  await text(b3, '-');
  assert.equal((await lastOut(b3)).body.kind, 'location_request');

  const o = await newPhone('Owner');
  await tap(o, 'menu:register');
  await tap(o, 'reg:role:owner');
  await text(o, 'Meena Sundaram');
  await text(o, '1970');
  assert.deepEqual((await lastOut(o)).body.buttons.map((x: any) => x.id), ['reg:id:photo', 'reg:id:digilocker']); // owners go straight to the ID check
  await tap(o, 'reg:id:digilocker');
  await tap(o, 'reg:dl:allow');
  await photo(o);
  await tap(o, 'reg:submit');
  assert.equal((await q<any>("select status from members where phone = $1 and role = 'owner'", [o]))[0].status, 'pending_review');
});

test('ID photo step: buttons for photo tips, another ID, or DigiLocker', async () => {
  const p = await newPhone('ID buttons');
  await tap(p, 'menu:register');
  await tap(p, 'reg:role:owner');
  await text(p, 'Vasanthi R');
  await text(p, '1980');
  await tap(p, 'reg:id:photo');
  await tap(p, 'reg:idt:aadhaar_masked');
  const ask = (await lastOut(p)).body;
  assert.equal(ask.kind, 'buttons');
  assert.match(ask.text, /front of your Masked Aadhaar|masked Aadhaar/i);
  assert.deepEqual(ask.buttons.map((x: any) => x.id), ['reg:idp:tips', 'reg:idp:change', 'reg:idp:dl']);
  await tap(p, 'reg:idp:tips');
  assert.match((await lastOut(p)).body.text, /four corners/);
  await tap(p, 'reg:idp:change'); // back to "Which ID will you send?"
  assert.equal((await lastOut(p)).kind, 'list');
  await tap(p, 'reg:idt:voter_id');
  assert.match((await lastOut(p)).body.text, /Voter ID/i);
  await tap(p, 'reg:idp:dl'); // switch to DigiLocker from the photo step
  assert.deepEqual((await lastOut(p)).body.buttons.map((x: any) => x.id), ['reg:dl:allow', 'reg:dl:cancel']);
  await tap(p, 'reg:dl:cancel');
  await tap(p, 'reg:id:photo');
  await tap(p, 'reg:idt:pan');
  await photo(p); // the photo still moves on to the selfie
  assert.match((await lastOut(p)).body.text, /holding up (1 finger|[2-5] fingers)\./);
  // Selfie step: tips (with the same finger count) and why we ask; the selfie itself moves on.
  const sf = (await lastOut(p)).body;
  assert.deepEqual(sf.buttons.map((x: any) => x.id), ['reg:sf:tips', 'reg:sf:why']);
  const n = (await q<any>("select liveness_code from members where phone = $1 and role = 'owner'", [p]))[0].liveness_code;
  await tap(p, 'reg:sf:tips');
  assert.match((await lastOut(p)).body.text, new RegExp(`Hold up ${n} fingers?\\b`));
  await tap(p, 'reg:sf:why');
  assert.match((await lastOut(p)).body.text, /deleted 7 days after the decision/);
  await text(p, 'ok'); // not a photo: asked again, buttons still there
  assert.match((await lastOut(p)).body.text, /Please send a photo/);
  assert.equal((await lastOut(p)).body.kind, 'buttons');
  await photo(p);
  assert.match((await lastOut(p)).body.text, /Submit for checking/);
  // Summary: Submit, Change something, Start again. Changing one answer comes straight back here.
  assert.deepEqual((await lastOut(p)).body.buttons.map((x: any) => x.id), ['reg:submit', 'reg:edit', 'reg:restart']);
  await tap(p, 'reg:edit');
  const rows = (await lastOut(p)).body.sections[0].rows.map((r: any) => r.id);
  assert.deepEqual(rows, ['reg:edit:name', 'reg:edit:birth_year', 'reg:edit:id', 'reg:edit:selfie', 'reg:edit:back']); // an owner has no work or location steps
  await tap(p, 'reg:edit:category'); // not an owner's step: the list again
  assert.equal((await lastOut(p)).kind, 'list');
  await tap(p, 'reg:edit:name');
  await text(p, 'Vasanthi Raman');
  assert.match((await lastOut(p)).body.text, /Name: Vasanthi Raman[\s\S]*Submit for checking/);
  await tap(p, 'reg:edit');
  await tap(p, 'reg:edit:birth_year');
  await text(p, '19x0'); // a bad answer is asked again, still in "change" mode
  await text(p, '1981');
  assert.match((await lastOut(p)).body.text, /Born: 1981[\s\S]*Submit for checking/);
  await tap(p, 'reg:edit');
  await tap(p, 'reg:edit:back');
  assert.match((await lastOut(p)).body.text, /Submit for checking/);
  await tap(p, 'reg:edit');
  await tap(p, 'reg:edit:selfie'); // a new selfie, then the summary
  assert.match((await lastOut(p)).body.text, /holding up \d fingers?\b/);
  await photo(p);
  assert.match((await lastOut(p)).body.text, /Submit for checking/);
  assert.equal((await q<any>("select id_doc_type from members where phone = $1 and role = 'owner'", [p]))[0].id_doc_type, 'pan');
});

test('with DEMO_IDENTITY_CHECK off, the demo DigiLocker option is not offered', async () => {
  const { config } = await import('../src/config.js');
  (config as any).demoIdentityCheck = false;
  try {
    const p = await newPhone('No demo');
    await tap(p, 'menu:register');
    await tap(p, 'reg:role:owner');
    await text(p, 'Kala Devi');
    await text(p, '1975');
    assert.equal((await lastOut(p)).kind, 'list'); // straight to "Which ID will you send?"
    assert.match((await lastOut(p)).body.text, /Which ID/);
    await tap(p, 'reg:idt:pan');
    assert.deepEqual((await lastOut(p)).body.buttons.map((x: any) => x.id), ['reg:idp:tips', 'reg:idp:change']); // no DigiLocker button
    await tap(p, 'reg:idp:dl'); // a stale DigiLocker tap does nothing harmful: the photo is asked for again
    assert.match((await lastOut(p)).body.text, /Please send a photo/);
    await text(p, 'DELETE MY DATA');
    await tap(p, 'delete:yes');
  } finally {
    (config as any).demoIdentityCheck = true;
  }
});

test('under 18 is blocked and nothing is kept', async () => {
  const p = await newPhone('Young');
  await tap(p, 'menu:register');
  await tap(p, 'reg:role:shop');
  await text(p, 'Young Person');
  await text(p, String(new Date().getFullYear() - 15));
  assert.match((await lastOut(p)).body.text, /18 or older/);
  assert.equal((await q('select 1 from members where phone = $1', [p])).length, 0);
  assert.equal((await q("select 1 from audit_log where action = 'registration.under_18_blocked'")).length, 1);
});

test('shop registration with the DEMO DigiLocker step', async () => {
  const p = await newPhone('Shop owner');
  await tap(p, 'menu:register');
  await tap(p, 'reg:role:shop');
  await text(p, 'Lakshmi Narayanan');
  await text(p, '1982');
  await text(p, 'Sri Balaji Hardware');
  await tap(p, `reg:cat:${await catId('hardware')}`);
  await say(p, { kind: 'location', lat: 13.1, lng: 80.16, name: 'Shop' });
  await photo(p); // signboard
  await tap(p, 'reg:id:digilocker');
  assert.match((await lastOut(p)).body.text, /DEMO identity check/);
  await tap(p, 'reg:dl:allow');
  await photo(p); // selfie
  assert.match((await lastOut(p)).body.text, /photo of your shop front/);
  await photo(p); // photo for customers
  await tap(p, 'reg:submit');
  const m = (await q<any>("select * from members where phone = $1 and role = 'shop'", [p]))[0];
  assert.ok(m.profile_photo, 'shown to customers once approved');
  assert.equal(m.status, 'pending_review');
  assert.equal(m.id_method, 'digilocker_mock');
  assert.match(m.id_provider_ref, /^DEMO-/);
  assert.equal(m.name_match, 'match');
  assert.equal(m.business_name, 'Sri Balaji Hardware');
});

test('verification queue: viewing is logged; approval needs 18+ tick, ID name, and a note to override a mismatch', async () => {
  const queue = await get('/admin/api/members?status=pending_review');
  assert.ok(queue.some((m: any) => Number(m.id) === workerId));
  const d = await get(`/admin/api/members/${workerId}`);
  assert.equal(d.files.length, 2);
  const ref = d.member.ref;
  assert.equal((await q("select 1 from audit_log where action = 'admin.viewed_member' and subject_ref = $1", [ref])).length, 1);
  const img = await fetch(`${base}/admin/api/members/${workerId}/files/${d.files[0].id}`);
  assert.equal(img.status, 200);
  assert.equal((await q("select 1 from audit_log where action = 'admin.viewed_photo' and subject_ref = $1", [ref])).length, 1);
  assert.equal((await fetch(`${base}/admin/api/members/${workerId + 999}/files/${d.files[0].id}`)).status, 404);

  const decide = (body: unknown) => post(`/admin/api/members/${workerId}/decision`, body);
  assert.equal((await decide({ decision: 'approve', idName: 'Ravi Kumar' })).status, 400);           // no 18+ tick
  assert.equal((await decide({ decision: 'approve', ageConfirmed: true })).status, 400);              // no ID name
  assert.equal((await decide({ decision: 'approve', ageConfirmed: true, idName: 'Suresh Babu' })).status, 400); // mismatch, no note
  const ok = await (await decide({ decision: 'approve', ageConfirmed: true, idName: 'KUMAR RAVI' })).json();
  assert.equal(ok.status, 'verified');
  assert.equal(ok.nameMatch, 'match');
  assert.match((await lastOut(worker)).body.text, /ID Verified/);
  assert.equal((await decide({ decision: 'approve', ageConfirmed: true, idName: 'x' })).status, 409); // already decided
  const due = await q('select delete_after from member_files where member_id = $1', [workerId]);
  assert.ok(due.every((f: any) => f.delete_after));
});

test('rejecting for an unmasked Aadhaar deletes that photo at once and tells the member why', async () => {
  const p = await newPhone('Arun');
  const m = await registerWorker(p, 'Arun Prakash');
  const files = await q<{ kind: string; file: string }>('select kind, file from member_files where member_id = $1', [m.id]);
  assert.equal((await post(`/admin/api/members/${m.id}/decision`, { decision: 'reject' })).status, 400);
  assert.equal((await post(`/admin/api/members/${m.id}/decision`, { decision: 'reject', reasonCode: 'unmasked_aadhaar', note: 'full number visible' })).status, 200);
  const idFile = files.find((f) => f.kind === 'id_photo')!.file;
  assert.ok(!existsSync(path.join(privateDir(), idFile)));
  assert.deepEqual((await q('select kind from member_files where member_id = $1', [m.id])).map((r: any) => r.kind), ['selfie']);
  assert.match((await lastOut(p)).body.text, /not masked/);
  const log = (await q<any>("select reason, data from audit_log where action = 'member.rejected'"))[0];
  assert.equal(log.reason, 'unmasked_aadhaar'); // code only; the free-text note stays on the member row
  assert.ok(!JSON.stringify(log).includes('full number visible'));
});

test('re-applying after a rejection removes the old photo files too', async () => {
  const p = (await q<any>("select phone, id from members where status = 'rejected' and role = 'worker'"))[0];
  const oldFiles = await q<{ file: string }>('select file from member_files where member_id = $1', [p.id]);
  assert.ok(oldFiles.length >= 1);
  await registerWorker(p.phone, 'Arun Prakash');
  for (const f of oldFiles) assert.ok(!existsSync(path.join(privateDir(), f.file)), 'old photo left on disk');
  assert.equal((await q('select 1 from members where id = $1', [p.id])).length, 0);
});

test('old buttons never delete: a stale "No" after agreeing, or "Yes, delete" after Cancel', async () => {
  // Arun agreed long ago; tapping "No" under the old notice must not wipe him.
  const arun = (await q<any>("select phone from members where full_name = 'Arun Prakash'"))[0].phone;
  await tap(arun, 'consent:no');
  assert.equal((await q('select 1 from contacts where phone = $1', [arun])).length, 1);
  await text(arun, 'DELETE MY DATA');
  await tap(arun, 'delete:no');
  await tap(arun, 'delete:yes'); // the old "Yes" button from the same message, after Cancel
  assert.equal((await q('select 1 from contacts where phone = $1', [arun])).length, 1);
  await text(arun, 'DELETE MY DATA');
  await post('/admin/api/clock/skip', { minutes: 15 }); // confirmation goes stale after 10 minutes
  await tap(arun, 'delete:yes');
  assert.equal((await q('select 1 from contacts where phone = $1', [arun])).length, 1);
});

test('only verified members can be referred', async () => {
  assert.equal(isReferable({ status: 'verified' }), true);
  for (const s of ['draft', 'pending_review', 'rejected', 'suspended'] as const) assert.equal(isReferable({ status: s }), false);
  const rows = await q<{ status: string }>(`select m.status from members m where ${referableSql('m')}`);
  assert.deepEqual(rows.map((r) => r.status), ['verified']);
});

test('retention: photos go 7 days after the decision; unanswered notices go after 2 days; one pending sweep only', async () => {
  await ensureRetentionScheduled();
  await ensureRetentionScheduled();
  assert.equal((await q("select 1 from jobs where key = 'privacy.retention' and status = 'pending'")).length, 1);
  const silent = await newPhone('Never answers', false);
  const files = await q<{ file: string }>('select file from member_files where member_id = $1', [workerId]);
  await post('/admin/api/clock/skip', { minutes: 8 * 24 * 60 });
  assert.equal((await q('select 1 from member_files where member_id = $1', [workerId])).length, 0);
  for (const f of files) assert.ok(!existsSync(path.join(privateDir(), f.file)));
  assert.equal((await q('select status from members where id = $1', [workerId]))[0].status, 'verified'); // result kept
  assert.equal((await q('select 1 from contacts where phone = $1', [silent])).length, 0);
  assert.ok((await q("select 1 from audit_log where action = 'privacy.retention_sweep'")).length >= 1);
  assert.equal((await q("select 1 from jobs where key = 'privacy.retention' and status = 'pending'")).length, 1);
});

test('DELETE MY DATA for a verified member: every row and file gone; the legal log holds no phone or name', async () => {
  const shop = (await q<any>("select m.phone, m.id from members m where role = 'shop'"))[0];
  const files = await q<{ file: string }>('select file from member_files where member_id = $1', [shop.id]);
  assert.ok(files.length >= 1); // signboard (kept until deletion)
  await text(shop.phone, 'DELETE MY DATA');
  await tap(shop.phone, 'delete:yes');
  for (const table of ['contacts', 'messages', 'members', 'conversation_state']) {
    assert.equal((await q(`select 1 from ${table} where phone = $1`, [shop.phone])).length, 0, table);
  }
  assert.equal((await q('select 1 from member_files where member_id = $1', [shop.id])).length, 0);
  for (const f of files) assert.ok(!existsSync(path.join(privateDir(), f.file)));
  const audit = JSON.stringify(await q('select * from audit_log'));
  for (const secret of [shop.phone, worker, 'Lakshmi', 'Ravi Kumar', 'Balaji', '9876543210']) assert.ok(!audit.includes(secret), `audit contains ${secret}`);
});

test('badge wording: only "ID Verified"; never "Safe" or "Police Verified" anywhere', () => {
  assert.equal(BADGE, 'ID Verified');
  const all = [...allTexts(), ...Object.values(TEMPLATES).flatMap((t: any) => Object.values(t.body) as string[])];
  for (const s of all) {
    assert.ok(!/\bsafe\b/i.test(s), s);
    assert.ok(!/police\s+verified/i.test(s), s);
  }
});

test('name matching', () => {
  assert.equal(nameMatch('Ravi Kumar', 'KUMAR RAVI'), 'match');
  assert.equal(nameMatch('R. Kumar', 'Ravi Kumar'), 'partial');
  assert.equal(nameMatch('Ravi Kumar S', 'Ravi Kumar'), 'partial');
  assert.equal(nameMatch('R Kumar', 'S Kumar'), 'mismatch');
  assert.equal(nameMatch('Ravi', 'Suresh'), 'mismatch');
});

test('dashboard refuses cross-site button presses', async () => {
  assert.equal((await post(`/admin/api/members/${workerId}/decision`, { decision: 'reject', reasonCode: 'other' }, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await post('/admin/api/clock/skip', { minutes: 1 }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
});
