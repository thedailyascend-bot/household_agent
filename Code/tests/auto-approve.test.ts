// Automatic approval of workers and shops: off until switched on, only these two roles, only people who were told,
// approved only when every rule passes, asked again for an unclear photo, and a person for every doubt.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '', META_PHONE_NUMBER_ID: '', META_WABA_ID: '',
  META_ACCESS_TOKEN: '', META_APP_SECRET: 'x', META_VERIFY_TOKEN: 'x', RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', ANTHROPIC_API_KEY: 'test-key', AI_READS_REPLIES: 'off', DEMO_IDENTITY_CHECK: 'on',
});
const GOOD = {
  id_card: { kind: 'aadhaar', readable: true, whole_card: true, name: 'Selvam Kumar', birth_year: 1990, full_aadhaar_number: false, expired_year: 0, copy: false, altered_or_sample: false },
  selfie: { people: 1, face_clear: true, fingers: -1, copy: false, not_a_photo: false },
  faces: { id_face_usable: true, same: 'clearly_same' },
  shop_front: { is_shop: true, sign_readable: true, name: 'Balaji Hardwares', sells: ['hardware'], copy: false },
  profile_photo: { shows: 'one_person', clear: true, contact_or_advert: false, unsuitable: false, id_card: false },
};
type Seen = { [K in keyof typeof GOOD]?: Partial<Record<string, unknown>> };
let seen: Seen = {}, down = false, during: (() => Promise<void>) | undefined;
const asked: any[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: any, init?: any) => {
  if (!String(url).startsWith('https://api.anthropic.com/')) return realFetch(url, init);
  const body = JSON.parse(init.body), name = body.tools?.[0]?.name as keyof typeof GOOD;
  if (!GOOD[name] || down) return new Response('{"error":{"message":"test: off"}}', { status: 503 });
  asked.push(body);
  if (during) { const d = during; during = undefined; await d(); }
  const input: any = { ...GOOD[name], ...seen[name] };
  if (input.fingers === -1) input.fingers = (await q('select liveness_code as n from members order by id desc limit 1'))[0].n;
  return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 't', name, input }], stop_reason: 'tool_use', usage: { input_tokens: 3000, output_tokens: 80 } }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { privateDir } = await import('../src/config.js');
const { cancelJobs, runDueJobs } = await import('../src/jobs/queue.js');
const { AUTO, autoCheck, sameName, shopNameFits, verdict } = await import('../src/members/autoApprove.js');
let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  for (const k of ['privacy.retention', 'reports.monthly', 'billing.daily', 'members.weekly', 'ops.backup', 'ops.rate']) await cancelJobs(k);
});
after(async () => { await app.stop(); globalThis.fetch = realFetch; });
beforeEach(async () => { seen = {}; down = false; during = undefined; asked.length = 0; await q('delete from member_auto_checks'); await q("delete from members"); });

const q = async <T = any>(sql: string, p: unknown[] = []) => (await (await getDb()).query<T>(sql, p)).rows as any[];
async function call(p: string, body?: object): Promise<any> {
  const r = await fetch(base + p, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const j = await r.json();
  if (!r.ok) throw new Error(JSON.stringify(j));
  return j;
}
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
let n = 0;
const inb = (p: string, b: object) => call(`/sim/api/phones/${p}/inbound`, b);
const text = (p: string, t: string) => inb(p, { kind: 'text', text: t });
const tap = (p: string, id: string) => inb(p, { kind: 'choice', id, title: id });
/** Every photo is a different file, unless one is given. */
const photo = (p: string, tag = `p${++n}`) => inb(p, { kind: 'image', dataUrl: `data:image/png;base64,${Buffer.concat([PNG, Buffer.from(tag)]).toString('base64')}` });
const last = async (p: string) => (await q("select body from messages where phone = $1 and direction = 'out' order by id desc limit 1", [p]))[0].body;
const member = async (p: string) => (await q('select * from members where phone = $1', [p]))[0];
const check = async (p: string) => (await q('select c.* from member_auto_checks c join members m on m.id = c.member_id where m.phone = $1 order by c.id desc limit 1', [p]))[0];
const flip = (enabled: boolean) => call('/admin/api/auto-approval', { enabled });
const catId = async (slug: string) => (await q('select id from categories where slug = $1', [slug]))[0].id;

interface Join { name?: string; year?: string; years?: string; ref?: string; shop?: string; id?: 'photo' | 'digilocker'; idTag?: string }
/** Joins up to the summary. */
async function join(x: Join = {}): Promise<string> {
  const { phone } = await call('/sim/api/phones', { name: 'Applicant' });
  await text(phone, 'hi'); await tap(phone, 'consent:yes:en');
  await tap(phone, 'menu:register'); await tap(phone, `reg:role:${x.shop ? 'shop' : 'worker'}`);
  await text(phone, x.name ?? 'Selvam Kumar'); await text(phone, x.year ?? '1990');
  if (x.shop) {
    await text(phone, x.shop); await tap(phone, `reg:cat:${await catId('hardware')}`); await text(phone, 'Padi'); await photo(phone);
  } else {
    await tap(phone, `reg:cat:${await catId('plumber')}`); await text(phone, 'Padi'); await text(phone, x.years ?? '8'); await text(phone, 'pipe leaks');
    await text(phone, `Ravi ${x.ref ?? `98765${String(43210 + ++n)}`}`);
  }
  if (x.id === 'digilocker') { await tap(phone, 'reg:id:digilocker'); await tap(phone, 'reg:dl:allow'); }
  else { await tap(phone, 'reg:id:photo'); await tap(phone, 'reg:idt:aadhaar_masked'); await photo(phone, x.idTag); }
  await photo(phone); await photo(phone); // selfie, profile photo
  return phone;
}
/** The 5 to 10 minute wait is over (tested by itself below). */
const waited = async () => { await q("update jobs set run_at = now() - interval '1 day' where type = 'member.autocheck' and status = 'pending'"); await runDueJobs(); };
const sendIt = async (p: string) => { await tap(p, 'reg:submit'); await waited(); };

test('off (as it starts): nobody is told about AI, no photo is sent, a person decides', async () => {
  assert.equal((await call('/admin/api/auto-approval')).enabled, false);
  const p = await join();
  assert.doesNotMatch((await last(p)).text, /\bAI\b/);
  await sendIt(p);
  assert.match((await last(p)).text, /by hand/);
  assert.equal((await member(p)).status, 'pending_review');
  assert.equal(asked.length, 0);
  // switched on later: this one was not told, so it still waits for a person
  await flip(true);
  assert.equal(await autoCheck((await member(p)).id), 'skipped');
  assert.equal(asked.length, 0);
});

test('a worker who passes every rule is approved, and the AI is never told what we expect', async () => {
  await flip(true);
  const p = await join();
  assert.match((await last(p)).text, /AI checks your photos and answers first/);
  await tap(p, 'reg:submit');
  assert.match((await last(p)).text, /have your details and will check them/);
  await waited();
  const m = await member(p), c = await check(p);
  assert.deepEqual([m.status, m.reviewed_by, m.id_name, m.name_match, m.age_confirmed], ['verified', 'Automatic check', 'Selvam Kumar', 'match', true]);
  assert.deepEqual([c.outcome, c.id_name, c.rules.every((r: any) => r.ok)], ['approved', null, true]);
  assert.match((await last(p)).text, /ID Verified/);
  assert.equal(asked.length, 4);
  const sent = JSON.stringify(asked.map((b) => ({ ...b, messages: b.messages[0].content.filter((x: any) => x.type === 'text') })));
  assert.doesNotMatch(sent, /Selvam|1990/);
  assert.doesNotMatch(sent, new RegExp(p));
  assert.ok((await q("select delete_after from member_files where member_id = $1 and kind in ('id_photo', 'selfie')", [m.id])).every((f) => f.delete_after), 'the photos are still deleted on time');
  const log = (await q("select actor, reason from audit_log where subject_ref = $1 and action = 'member.verified'", [m.ref]))[0];
  assert.deepEqual([log.actor, log.reason], ['system', 'approved_by_automatic_check']);
  const r = await call('/admin/api/auto-approval');
  assert.equal(r.recent[0].id, m.id);
  assert.equal(await autoCheck(m.id), 'skipped');
});

test('a shop: the sign and what it sells must fit', async () => {
  await flip(true);
  const a = await join({ shop: 'Sri Balaji Hardware' });
  await sendIt(a);
  assert.equal((await member(a)).status, 'verified');
  assert.equal(asked.length, 5);
  seen = { id_card: { name: 'Meena Ravi', birth_year: 1985 }, shop_front: { name: 'Murugan Hardware' } };
  const b = await join({ shop: 'Sri Balaji Hardware', name: 'Meena Ravi', year: '1985' });
  await sendIt(b);
  assert.deepEqual([(await member(b)).status, (await check(b)).reason], ['pending_review', 'sign_name']);
  assert.equal(shopNameFits('KR Electricals', 'K.R. ELECTRICALS'), true);
  assert.equal(shopNameFits('Hardware Store', 'Lakshmi Hardware'), false, 'words every shop has prove nothing');
});

test('every doubt goes to a person with the reason; nobody is rejected', async () => {
  await flip(true);
  const cases: Array<[Seen, string]> = [
    [{ id_card: { name: 'Mani Raj' } }, 'id_name'], [{ id_card: { birth_year: 1991 } }, 'id_year'], [{ id_card: { birth_year: 0 } }, 'id_year'],
    [{ id_card: { kind: 'other_card' } }, 'id_kind'], [{ id_card: { expired_year: 2020 } }, 'id_kind'], [{ id_card: { altered_or_sample: true } }, 'id_genuine'], [{ id_card: { copy: undefined } }, 'id_genuine'],
    [{ faces: { same: 'not_sure' } }, 'same_face'], [{ faces: { same: 'different' } }, 'same_face'], [{ selfie: { people: 2 } }, 'selfie_live'], [{ selfie: { copy: true } }, 'selfie_live'],
    [{ selfie: { fingers: 0 }, faces: { same: 'different' } }, 'same_face'], // a real doubt is not hidden by a photo to take again
  ];
  for (const [s, code] of cases) {
    await q('delete from members');
    seen = s;
    const p = await join();
    await sendIt(p);
    assert.deepEqual([(await member(p)).status, (await check(p)).outcome, (await check(p)).reason], ['pending_review', 'person', code]);
    assert.match((await last(p)).text, /have your details and will check them/, 'they are not told anything bad');
  }
  const row = (await call('/admin/api/members?status=pending_review'))[0];
  assert.match(row.auto.text, /face is clearly the one on the ID/);
  const d = await call(`/admin/api/members/${row.id}`);
  assert.equal(d.autoCheck.id_name, 'Selvam Kumar');
  // the person still decides as before
  await call(`/admin/api/members/${row.id}/decision`, { decision: 'approve', idName: 'Selvam Kumar', ageConfirmed: true });
  assert.equal((await check(row.phone)).id_name, null);
});

test('plain rules come first: with a doubt there, no photo goes to the AI', async () => {
  await flip(true);
  const go = async (x: Join) => { const p = await join(x); await sendIt(p); return (await check(p)).reason; };
  assert.equal(await go({ name: 'Digi Person', id: 'digilocker' }), 'real_id_photo');
  assert.equal(await go({ name: 'Arun Das', years: '30' }), 'experience');
  assert.equal(asked.length, 0);
  const first = await join({ idTag: 'same-card' }); await sendIt(first);
  assert.equal((await member(first)).status, 'verified');
  asked.length = 0;
  assert.equal(await go({ name: 'Selvam Kumar' }), 'one_person');
  assert.equal(await go({ name: 'Other Man', idTag: 'same-card' }), 'new_photos');
  await q("update members set status = 'suspended' where phone = $1", [first]);
  assert.equal(await go({ name: 'Friend One', ref: first.slice(2) }), 'reference');
  assert.equal(asked.length, 0);
});

test('an unclear photo: asked for a new one, twice at most, and they can ask for a person', async () => {
  await flip(true);
  seen = { id_card: { readable: false, name: '', birth_year: 0 } };
  const p = await join();
  for (let i = 0; i < AUTO.askAgain; i++) {
    await sendIt(p);
    assert.equal((await member(p)).status, 'draft');
    assert.match((await last(p)).text, /could not read your ID clearly/);
    await photo(p); await photo(p); // the new ID photo can be sent straight away, then a new selfie
    assert.match((await last(p)).text, /Please check/);
  }
  await sendIt(p);
  assert.deepEqual([(await member(p)).status, (await check(p)).reason], ['pending_review', 'id_clear']);
  // the selfie: a new number of fingers, then approved
  await q('delete from members');
  seen = { selfie: { fingers: 9 } };
  const s = await join(); await sendIt(s);
  const code = (await member(s)).liveness_code;
  assert.match((await last(s)).text, new RegExp(`holding up ${code} fingers?\\b`));
  seen = {};
  await photo(s); await sendIt(s);
  assert.equal((await member(s)).status, 'verified');
  // a person instead
  await q('delete from members');
  seen = { profile_photo: { contact_or_advert: true } };
  const w = await join(); await sendIt(w);
  const b = (await last(w)).buttons.map((x: any) => x.id);
  asked.length = 0;
  await tap(w, b.at(-1)); await waited();
  assert.deepEqual([(await member(w)).status, (await member(w)).ai_check_ok, asked.length], ['pending_review', false, 0]);
});

test('a full Aadhaar number: that photo is deleted at once and a masked one asked for', async () => {
  await flip(true);
  seen = { id_card: { full_aadhaar_number: true }, faces: { same: 'not_sure' } };
  const p = await join();
  const file = (await q("select file from member_files f join members m on m.id = f.member_id where m.phone = $1 and kind = 'id_photo'", [p]))[0].file;
  assert.ok(existsSync(path.join(privateDir(), file)));
  await sendIt(p);
  assert.match((await last(p)).text, /shows the full number, so we deleted it/);
  assert.equal(existsSync(path.join(privateDir(), file)), false);
});

test('PERSON, the AI not answering, and switching off while it reads: a person decides', async () => {
  await flip(true);
  const a = await join(); await text(a, 'PERSON'); await waited();
  assert.equal((await member(a)).status, 'pending_review'); assert.equal(asked.length, 0);
  assert.match((await last(a)).text, /by hand/);
  await q('delete from members'); down = true;
  const b = await join(); await sendIt(b);
  assert.equal(await check(b), undefined, 'tried again first');
  await call('/admin/api/clock/skip', { minutes: 3 }); // the job itself tries twice more
  assert.equal((await check(b)).reason, 'ai_ready');
  await q('delete from members'); down = false;
  const c = await join(); during = async () => { await flip(false); };
  await sendIt(c);
  assert.equal((await member(c)).status, 'pending_review');
  await q('delete from members'); await flip(true);
  const d = await join(); during = async () => { await q("update members set status = 'rejected' where phone = $1", [d]); };
  await sendIt(d);
  assert.equal((await member(d)).status, 'rejected', 'a decision by a person is never overwritten');
});

test('spot check and daily limit', async () => {
  await flip(true);
  const fill = async (k: number) => { const m = await member(await join({ name: 'Filler Man' })); await q(`insert into member_auto_checks (member_id, submitted_at, outcome, created_at) select $1, now() - (i || ' minutes')::interval, 'approved', now() from generate_series(1, ${k}) i`, [m.id]); };
  await fill(AUTO.spotCheckEvery - 1);
  const p = await join(); await sendIt(p);
  assert.equal((await check(p)).reason, 'spot_check');
  await q('delete from members');
  await fill(AUTO.perDay);
  const r = await join(); await sendIt(r);
  assert.equal((await check(r)).reason, 'day_limit');
});

test('only workers and shops: a house owner is never told or checked', async () => {
  await flip(true);
  const { phone } = await call('/sim/api/phones', { name: 'Owner' });
  await text(phone, 'hi'); await tap(phone, 'consent:yes:en'); await tap(phone, 'menu:register'); await tap(phone, 'reg:role:owner');
  await text(phone, 'Gopal Raman'); await text(phone, '1970'); await tap(phone, 'reg:id:photo'); await tap(phone, 'reg:idt:voter_id'); await photo(phone); await photo(phone);
  assert.doesNotMatch((await last(phone)).text, /\bAI\b/);
  await sendIt(phone);
  assert.deepEqual([(await member(phone)).status, asked.length], ['pending_review', 0]);
  await flip(false);
});

test('the verdict: a doubt that only comes from an unclear photo is not a doubt yet', () => {
  assert.deepEqual(verdict([{ code: 'id_clear', ok: false }, { code: 'id_name', ok: false }, { code: 'same_face', ok: false }], 0), { outcome: 'again', reason: 'id_clear', again: 'id_photo' });
  assert.equal(verdict([{ code: 'id_clear', ok: false }, { code: 'id_genuine', ok: false }], 0).outcome, 'person');
  assert.equal(verdict([{ code: 'id_clear', ok: false }], 2).outcome, 'person');
});

test('rejected by a person, or left in doubt, then joining again: a person looks again', async () => {
  await flip(true);
  seen = { faces: { same: 'different' } };
  const p = await join(); await sendIt(p);
  await call(`/admin/api/members/${(await member(p)).id}/decision`, { decision: 'reject', reasonCode: 'selfie_mismatch' });
  seen = {}; asked.length = 0;
  const again = async (phone: string) => {
    await tap(phone, 'menu:register'); await tap(phone, 'reg:role:worker'); await text(phone, 'Selvam Kumar'); await text(phone, '1990'); await tap(phone, `reg:cat:${await catId('plumber')}`);
    await text(phone, 'Padi'); await text(phone, '8'); await text(phone, 'pipe leaks'); await text(phone, `Ravi 98765${43210 + ++n}`);
    await tap(phone, 'reg:id:photo'); await tap(phone, 'reg:idt:aadhaar_masked'); for (let i = 0; i < 3; i++) await photo(phone);
    await sendIt(phone);
  };
  await again(p);
  assert.deepEqual([(await member(p)).status, (await check(p)).reason, asked.length], ['pending_review', 'history', 0]);
  // a strike under another role counts too
  await q('delete from members');
  const s = await join({ name: 'Struck Man' });
  await q("insert into members (ref, phone, role, status, full_name, created_at, updated_at) values ('m_brk', $1, 'broker', 'verified', 'Struck Man', now(), now())", [s]);
  await q("insert into strikes (member_id, status, created_at, expires_at) select id, 'active', now(), now() + interval '30 days' from members where ref = 'm_brk'");
  await sendIt(s);
  assert.equal((await q("select c.reason from member_auto_checks c join members m on m.id = c.member_id where m.phone = $1 and m.role = 'worker'", [s]))[0].reason, 'history');
  await flip(false);
});

test('a bad selfie, then "Ask our team": the person sees the number that selfie was taken for', async () => {
  await flip(true);
  seen = { selfie: { fingers: 9 } };
  const p = await join(), code = (await member(p)).liveness_code;
  await sendIt(p);
  await tap(p, (await last(p)).buttons.at(-1).id);
  assert.deepEqual([(await member(p)).status, (await member(p)).liveness_code], ['pending_review', code]);
  await flip(false);
  // PERSON means nothing when nobody was told about AI
  await q('delete from members');
  const o = await join(); await text(o, 'person');
  assert.equal((await member(o)).status, 'draft');
});

test('names: initials are fine, one shared word is not', () => {
  for (const [a, b] of [['Selvam Kumar', 'KUMAR SELVAM'], ['Selvam K', 'Selvam Kumar'], ['K. Selvam', 'Selvam Kumar'], ['Selvam', 'Selvam']]) assert.equal(sameName(a!, b!), true, `${a} / ${b}`);
  for (const [a, b] of [['Kumar', 'Selvam Kumar'], ['Selvam Kumar', 'Kumar'], ['Selvam Kumar', 'Mani Kumar'], ['Selvam Kumar', '']]) assert.equal(sameName(a!, b!), false, `${a} / ${b}`);
});

test('nothing happens for 5 to 10 minutes; the team can decide in that time', async () => {
  await flip(true);
  const p = await join();
  await tap(p, 'reg:submit');
  const mins = async () => { const j = (await q("select extract(epoch from run_at - created_at) / 60 as m from jobs where type = 'member.autocheck' and status = 'pending'")); assert.equal(j.length, 1); return Number(j[0].m); };
  assert.ok((await mins()) >= 5 && (await mins()) <= 10.01, String(await mins()));
  assert.ok((await call('/admin/api/members?status=pending_review'))[0].auto_at, 'the queue shows when');
  const before = await last(p);
  await call('/admin/api/clock/skip', { minutes: 4 });
  assert.deepEqual([asked.length, (await member(p)).status, await last(p)], [0, 'pending_review', before]);
  await call('/admin/api/clock/skip', { minutes: 7 });
  assert.equal((await member(p)).status, 'verified');
  // decided by the team while it waits: the AI never looks
  await q('delete from members'); asked.length = 0;
  const r = await join({ name: 'Early Bird' });
  await tap(r, 'reg:submit');
  await call(`/admin/api/members/${(await member(r)).id}/decision`, { decision: 'approve', idName: 'Early Bird', ageConfirmed: true });
  await call('/admin/api/clock/skip', { minutes: 11 });
  assert.deepEqual([asked.length, (await member(r)).reviewed_by === 'Automatic check'], [0, false]);
  await flip(false);
});
