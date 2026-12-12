// Every free message is decided by the AI (faked here: no real calls, no cost), then acted on.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: 'test-key-not-real', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', AGENT_WHATSAPP_NUMBER: '',
});
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const realFetch = globalThis.fetch;
const asked: any[] = [];
let decision: Record<string, unknown> | null = null; // what the fake AI decides next (null: the call fails)
let rolesPick: Record<string, unknown> | null = null; // the fake AI's reading of typed job words
globalThis.fetch = (async (url: any, init?: any) => {
  if (!String(url).startsWith('https://api.anthropic.com/')) return realFetch(url, init);
  const body = JSON.parse(init.body);
  const tool = body.tools?.[0]?.name;
  if (tool === 'pick_roles' && rolesPick) {
    asked.push(body);
    return new Response(JSON.stringify({ content: [{ type: 'tool_use', id: 'tu_2', name: 'pick_roles', input: rolesPick }], stop_reason: 'tool_use',
      usage: { input_tokens: 700, output_tokens: 20 } }), { status: 200, headers: { 'content-type': 'application/json' } });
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
async function shop(name: string) {
  const phone = await person(name);
  await q(`insert into members (ref, phone, role, status, full_name, business_name, category_id, location, created_at, updated_at, verified_at)
           values ($1, $2, 'shop', 'verified', $3, $3, (select id from categories where slug = 'hardware'), st_setsrid(st_makepoint(80.184, 13.1086), 4326)::geography, now(), now(), now())`,
    [`m_d${++n}`, phone, name]);
  return phone;
}

test('"here we got 1.5 inch pipe only, no other items": noted as partial, sorry, and a typed yes asks the other shops', async () => {
  const first = await shop('First Hardware');
  await shop('Second Hardware');
  const c = await person('Pipe Customer');
  // a new item, read by the AI: no "worker or item?" question
  await say(c, 'need 1.5 inch pvc pipe and 2 elbows', { kind: 'need', need: 'shop', category: 'hardware', description: '1.5 inch PVC pipe and 2 elbows' });
  assert.doesNotMatch((await lastOut(c)).text ?? '', /someone to do work, or an item/);
  await say(c, 'Korattur'); // the area step reads typed words itself
  const r = (await reqs(c)).at(-1);
  assert.equal(r.module, 'shop');
  const a = (await q<any>('select a.id from alerts a join members m on m.id = a.member_id where a.request_id = $1 and m.phone = $2', [r.id, first]))[0];
  await tap(first, `job:avail:${a.id}`);
  await tap(c, `job:pick:${a.id}`);
  assert.equal((await reqs(c)).at(-1).status, 'assigned');

  await say(c, 'here we got 1.5 inch pipe only, no other items here', { kind: 'action', action: 'shop_stock', value: 'some' });
  assert.equal((await reqs(c)).at(-1).stock_feedback, 'partial');
  assert.match((await lastOut(c)).text, /did not have everything.*ask other shops nearby for the rest/s);
  const sent = asked.at(-1);
  // it must fit the cost-per-call cap with room for the answer (else every call would be skipped)
  const { planCall } = await import('../src/services/aiUsage.js');
  const chars = JSON.stringify({ system: sent.system, tools: sent.tools, messages: sent.messages }).length;
  const plan = await planCall(null, chars, 220, 90);
  console.log(`decide request: ${chars} chars`, plan);
  assert.equal(plan.ok, true, `the decision call must fit the $0.0005 cap (${chars} chars)`);
  assert.match(sent.messages[0].content, /Latest request: shop item, Hardware.*matched with someone/);
  assert.match(sent.messages[0].content, /- shop_stock:/);

  await say(c, 'yes pls', { kind: 'yes' });
  const all = await reqs(c);
  assert.equal(all.length, 2, 'the other shops are asked');
  const who = await q<any>('select m.full_name from alerts a join members m on m.id = a.member_id where a.request_id = $1', [all[1].id]);
  assert.deepEqual(who.map((x) => x.full_name), ['Second Hardware'], 'never the shop that did not have it');
});

test('"i need to buy a house around it" after a rent search: a sale search there, without the old bedrooms', async () => {
  const c = await person('House Hunter');
  await say(c, '2bhk flat for rent in Padi under 10k', { kind: 'need', need: 'property', want: 'rent', ptype: 'flat', bhk: 2, budget: 10000, place: 'Padi' });
  let s = (await q<any>('select last_property_search as s from contacts where phone = $1', [c]))[0].s;
  assert.deepEqual([s.purpose, s.ptype, s.bhk, s.area], ['rent', 'flat', 2, 'Padi'], 'no questions: everything was said');
  await say(c, 'i need to buy a house , did you have any option around it ?', { kind: 'action', action: 'change_search', value: 'buy a house' });
  s = (await q<any>('select last_property_search as s from contacts where phone = $1', [c]))[0].s;
  assert.deepEqual([s.purpose, s.ptype, s.bhk ?? null, s.budget ?? null, s.area], ['sale', 'house', null, null, 'Padi']);
  assert.doesNotMatch((await lastOut(c)).text, /you asked for 2 BHK/);
});

test('thanks, remarks and questions get the AI reply that fits; the decision is saved and reused', async () => {
  const c = await person('Polite Person');
  await say(c, 'okay thank you', { kind: 'reply', reply: 'You are welcome! Happy to help any time.' });
  assert.match((await lastOut(c)).text, /You are welcome! Happy to help any time\./);
  const calls = asked.length;
  await say(c, 'Okay thank you!', { kind: 'reply', reply: 'should not be used' }); // same words, same situation
  assert.equal(asked.length, calls, 'no new AI call');
  assert.match((await lastOut(c)).text, /You are welcome! Happy to help any time\./);
  assert.equal((await q<any>("select count(*)::int as n from ai_calls where purpose = 'decide' and status = 'reused'"))[0].n >= 1, true);
});

test('when the AI is off or fails, the word rules still answer (backup)', async () => {
  const c = await person('Backup Person');
  await say(c, 'okay thank you', null);
  assert.match((await lastOut(c)).text, /welcome/);
});

test('memory: an appeal granted with a warning is remembered, and a later "thank you" is decided with it; DELETE MY DATA removes it', async () => {
  const w = await person('Warned Worker');
  const m = (await q<any>(`insert into members (ref, phone, role, status, full_name, category_id, location, created_at, updated_at, verified_at)
    values ('m_warn', $1, 'worker', 'verified', 'Warned Worker', (select id from categories where slug = 'electrician'),
            st_setsrid(st_makepoint(80.184, 13.1086), 4326)::geography, now(), now(), now()) returning id`, [w]))[0];
  const a = (await q<any>(`insert into appeals (ref, member_id, kind, status, created_at, due_at) values ('ap_warn', $1, 'report', 'open', now(), now() + interval '2 days') returning id`, [m.id]))[0];
  const { decideAppeal } = await import('../src/safety/reports.js');
  assert.equal(await decideAppeal(Number(a.id), 'grant_warning', 'admin:test', 'We dont need to repeat this !!'), true);
  const notes = await q<any>('select note from contact_memory where phone = $1', [w]);
  assert.ok(notes.some((x) => /granted WITH A WARNING.*We dont need to repeat this/.test(x.note)), JSON.stringify(notes));

  await say(w, 'thank you', { kind: 'reply', reply: 'You are welcome! Please make sure it does not happen again.' });
  const sent = asked.at(-1).messages[0].content as string;
  assert.match(sent, /What happened to them lately \(newest first\):\n- today: Their appeal about a customer report against them was granted WITH A WARNING/);
  assert.match((await lastOut(w)).text, /does not happen again/);

  const { deleteContactData } = await import('../src/privacy/delete.js');
  await deleteContactData(w, { actor: 'test', reasonCode: 'test' });
  assert.equal((await q('select 1 from contact_memory where phone = $1', [w])).length, 0);
});

test('a member is handled as a member: "my status and report" shows their account, not customer requests', async () => {
  const e = await person('Elec Member');
  const m = (await q<any>(`insert into members (ref, phone, role, status, full_name, category_id, location, created_at, updated_at, verified_at)
    values ('m_elec', $1, 'worker', 'verified', 'Elec Member', (select id from categories where slug = 'electrician'),
            st_setsrid(st_makepoint(80.184, 13.1086), 4326)::geography, now(), now(), now()) returning id`, [e]))[0];
  await q(`insert into reports (ref, member_id, reporter_phone, source, level, reason, status, points, created_at)
           values ('rp_elec', $1, null, 'followup', 'major', 'no_show', 'dismissed', 0, now())`, [m.id]);
  await say(e, 'can i get my status and report here ?', { kind: 'action', action: 'my_account' });
  const sent = asked.at(-1).messages[0].content as string;
  assert.match(sent, /A MEMBER: worker \(verified, Electrician, active strikes 0/);
  assert.match(sent, /- my_account: \(member\) Their own member account/);
  assert.doesNotMatch(sent, /- request_status:/, 'no requests: the customer status check is not offered');
  assert.match(sent, /- find_worker: \(as customer\)/);
  const out = (await lastOut(e)).text as string;
  assert.match(out, /Your Worker \(Electrician\) account\nStatus: active\. You get alerts\.\nStrikes: 0 of 3/);
  assert.match(out, /Reports in the last 90 days: 1\n• .*: no show \(removed by our team\)/);
  assert.doesNotMatch(out, /You have no requests yet/);
  // the plain command works without the AI
  await say(e, 'my status', null);
  assert.match((await lastOut(e)).text, /Your Worker \(Electrician\) account/);
  // the prompt with a member's tagged actions still fits the per-call cost cap
  const { planCall } = await import('../src/services/aiUsage.js');
  const b = asked.at(-1);
  const plan = await planCall(null, JSON.stringify({ system: b.system, tools: b.tools, messages: b.messages }).length, 220, 90);
  assert.equal(plan.ok, true);
});

test('a typed list of items is never dropped: "Find an item" carries it on, and a long list is kept whole', async () => {
  await shop('List Hardware');
  const c = await person('List Customer');
  const list = '1.5 inch PVC pipe 4 nos, 1.5 inch elbow 6 nos, 1.5 inch tee 2 nos, solvent cement 1 tin, teflon tape 3 rolls, ball valve 1 inch 2 nos, pipe clamps 10 nos';
  assert.ok(list.length > 120);
  await say(c, `need these items: ${list}`, { kind: 'action', action: 'find_item', value: list });
  const out = (await lastOut(c)).text ?? '';
  assert.doesNotMatch(out, /What item do you need/, 'the list is not asked again');
  // the words are kept with the request (the shop type is asked if the words alone do not say it)
  const st = (await q<any>('select data from conversation_state where phone = $1', [c]))[0];
  assert.equal(st.data.description, list, 'the whole list, not cut at 120 characters');
});

test('the decision prompt for a member (more actions) still leaves room for the answer under the cap', async () => {
  const { planCall } = await import('../src/services/aiUsage.js');
  const b = asked.find((x) => /A MEMBER:/.test(x.messages[0].content));
  assert.ok(b, 'a member decision was made earlier');
  const plan = await planCall(null, JSON.stringify({ system: b.system, tools: b.tools, messages: b.messages }).length, 220, 90);
  console.log('member decide prompt', JSON.stringify({ system: b.system, tools: b.tools, messages: b.messages }).length, 'chars', plan);
  assert.equal(plan.ok, true);
  assert.equal((plan as any).maxTokens, 220, 'the full answer length fits');
});

test('an owner says "reduce my rent to 9000 please": the AI picks edit_listing and the listing is changed at once', async () => {
  const { publish } = await import('../src/property/listings.js');
  const owner = await person('Edit Owner');
  const m = (await q<any>(`insert into members (ref, phone, role, status, full_name, location, created_at, updated_at, verified_at)
    values ($1, $2, 'owner', 'verified', 'Edit Owner', st_setsrid(st_makepoint(80.156, 13.115), 4326)::geography, now(), now(), now()) returning id`,
    [`m_d${++n}`, owner]))[0];
  const l = await publish({ memberId: Number(m.id), purpose: 'rent', ptype: 'flat', bhk: 2, price: 10000, lat: 13.115, lng: 80.156, area: 'Ambattur OT', photos: [], listerPhone: owner });
  await say(owner, 'reduce my rent to 9000 please', { kind: 'action', action: 'edit_listing', value: 'price 9000' });
  const b = asked.at(-1);
  assert.match(JSON.stringify(b), /- edit_listing: \(member\)/, 'offered to a member as their own action');
  assert.equal(Number((await q<any>('select price from listings where id = $1', [l.id]))[0].price), 9000);
  // only which thing, no value: that one question is asked
  await say(owner, 'i want to update the photos', { kind: 'action', action: 'edit_listing', value: 'photos' });
  assert.match((await lastOut(owner)).text, /Send up to 3 new photos/);
  const st = (await q<any>('select step from conversation_state where phone = $1', [owner]))[0];
  assert.equal(st.step, 'e_photos');
});

test('jobs through the AI: "I need a driver job" starts joining with Driver kept; a company\'s "need 2 drivers" gets candidates', async () => {
  const c = await person('Job Asker');
  await say(c, 'i need a driver job near padi', { kind: 'action', action: 'join_jobs', value: 'seeker: driver' });
  assert.match(JSON.stringify(asked.at(-1)), /- join_jobs: /, 'offered to a customer');
  assert.match((await lastOut(c)).text, /register you as Job seeker/);
  const s = (await q<any>("select id from members where phone = $1 and role = 'job_seeker'", [c]))[0];
  assert.deepEqual((await q<any>('select r.slug from member_job_roles x join job_roles r on r.id = x.role_id where x.member_id = $1', [s.id])).map((r: any) => r.slug), ['driver']);

  // a verified driver near Padi, and an approved company
  const d = (await (await post('/sim/api/phones', { name: 'Murugan', as: 'job_seeker', place: 'Padi', jobs: 'driver' })).json()).phone as string;
  const co = (await (await post('/sim/api/phones', { name: 'Selvi', as: 'employer', place: 'Korattur', business: 'Selvi Exports' })).json()).phone as string;
  await say(co, 'need 2 drivers for my factory urgently', { kind: 'action', action: 'find_employee', value: 'driver' });
  const prompt = JSON.stringify(asked.at(-1));
  assert.match(prompt, /A MEMBER: employer/);
  assert.match(prompt, /- find_employee: \(member\)/);
  const outsCo = await q<any>("select body from messages where phone = $1 and direction = 'out' order by id desc limit 2", [co]);
  assert.match(outsCo[1].body.text, /ID-verified (person|people) for Driver near Korattur:[\s\S]*Murugan/);
  assert.ok(!outsCo[1].body.text.includes(d.slice(2)));
});

test('a company types "i need IT staffs": the AI reads it as Software / IT and the candidates come at once (saved for next time)', async () => {
  await post('/sim/api/phones', { name: 'Arun', as: 'job_seeker', place: 'Padi', jobs: 'software developer' });
  const co = (await (await post('/sim/api/phones', { name: 'Ram', as: 'employer', place: 'Padi', business: 'Ram Tech' })).json()).phone as string;
  await say(co, 'hire', { kind: 'action', action: 'find_employee' });
  assert.match((await lastOut(co)).text, /Which job are you hiring for/);
  rolesPick = { roles: ['it'], not_listed: [] };
  await say(co, 'i need IT staffs');
  rolesPick = null;
  const picked = asked.at(-1);
  assert.equal(picked.tools[0].name, 'pick_roles');
  assert.match(picked.system[0].text, /it: Software \/ IT/);
  const list = (await q<any>("select body from messages where phone = $1 and direction = 'out' order by id desc limit 2", [co]))[1].body;
  assert.match(list.text, /for Software \/ IT near Padi:[\s\S]*Arun/);
  // the same words again: the saved reading, no AI call
  const calls = asked.length;
  await say(co, 'hire', { kind: 'action', action: 'find_employee' });
  const before = asked.length;
  await say(co, 'i need IT staffs');
  assert.equal(asked.length, before, 'no new AI call');
  assert.ok(before >= calls);
  assert.match((await q<any>("select body from messages where phone = $1 and direction = 'out' order by id desc limit 2", [co]))[1].body.text, /Software \/ IT/);
});
