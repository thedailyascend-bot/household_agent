// Every free message is decided by the AI (faked here: no real calls, no cost), then acted on.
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
  const c2 = await person('Polite Person Two');
  await say(c2, 'Okay thank you!', { kind: 'reply', reply: 'should not be used' }); // the same words at the same point of a chat
  assert.equal(asked.length, calls, 'no new AI call');
  assert.match((await lastOut(c2)).text, /You are welcome! Happy to help any time\./);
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
  assert.match(sent, /- join_jobs: \(as customer\)/);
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

test('a typed list of items is never dropped: a long list is kept whole', async () => {
  await shop('List Hardware');
  const c = await person('List Customer');
  const list = '1.5 inch PVC pipe 4 nos, 1.5 inch elbow 6 nos, 1.5 inch tee 2 nos, solvent cement 1 tin, teflon tape 3 rolls, ball valve 1 inch 2 nos, pipe clamps 10 nos';
  assert.ok(list.length > 120);
  await say(c, `need these items: ${list}`, { kind: 'need', need: 'shop', category: 'hardware', description: list });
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
  await say(co, 'we are short of 2 drivers, kindly arrange', { kind: 'action', action: 'find_employee', value: 'driver' });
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

// ---- the AI reads before any fixed message ----
const outs = async (phone: string) => (await q<any>("select body from messages where phone = $1 and direction = 'out' order by id", [phone])).map((r) => r.body);
const newcomer = async (name: string) => (await (await post('/sim/api/phones', { name })).json()).phone as string;

test('a new person types a need: the AI reply comes first, then the notice with the policy link; nothing starts before I agree', async () => {
  const p = await newcomer('First need');
  asked.length = 0;
  first = { kind: 'need', reply: 'Got it, a plumber for your kitchen pipe leak.' };
  await say(p, 'pipe leak in kitchen, need plumber today');
  first = null;
  const o = await outs(p);
  assert.equal(o.length, 2);
  assert.equal(o[0].text, 'Got it, a plumber for your kitchen pipe leak.');
  assert.match(o[1].text, /^Before we start/);
  assert.deepEqual(o[1].buttons.map((b: any) => b.id), ['consent:yes:en', 'consent:no:en', 'consent:more:en']);
  assert.ok(!JSON.stringify(asked[0]).includes(p) && !JSON.stringify(asked[0]).includes('First need'), 'only their words go to the AI');
  assert.equal((await reqs(p)).length, 0);
  assert.equal((await q("select 1 from ai_answers where purpose = 'first'")).length, 0, 'not saved for reuse');
  await tap(p, 'consent:more:en');
  const url = /http:\/\/localhost:\d+\/privacy/.exec((await outs(p)).at(-1).text)![0]; // no public site set: this computer's page
  assert.equal((await realFetch(url)).status, 200, 'the link opens');
  await tap(p, 'consent:yes:en');
  assert.equal((await q<any>('select flow from conversation_state where phone = $1', [p]))[0].flow, 'service', 'the need is carried on');
});

test('a new person asks a question: answered at once, not answered again after I agree; an earlier need is kept', async () => {
  const p = await newcomer('First question');
  first = { kind: 'answered', reply: 'Yes, it is free for customers.' };
  await say(p, 'is it free to use this?');
  assert.equal((await outs(p)).length, 1, 'no notice: nothing they need yet');
  assert.equal((await outs(p))[0].text, 'Yes, it is free for customers.');
  assert.deepEqual((await outs(p))[0].buttons.map((b: any) => b.id), ['nav:menu']);
  assert.equal((await q<any>('select pending_inbound as x from contacts where phone = $1', [p]))[0].x, null);
  first = { kind: 'need', reply: 'A plumber, sure.' };
  await say(p, 'pipe leak, need plumber today');
  first = { kind: 'answered', reply: 'Yes, every worker is checked.' };
  await say(p, 'are they safe?');
  first = null;
  assert.equal((await q<any>('select pending_inbound as x from contacts where phone = $1', [p]))[0].x.inbound.text, 'pipe leak, need plumber today');
});

test('"do you have plumbers?" is answered without the notice; "yes" to it is the need', async () => {
  const p = await newcomer('Asks then yes');
  first = { kind: 'answered', reply: 'Yes, we have ID-verified plumbers.' };
  await say(p, 'do you have plumbers in ambattur');
  assert.equal((await outs(p)).length, 1);
  await say(p, 'yes');
  first = null;
  assert.ok((await outs(p)).at(-1).buttons?.some((b: any) => b.id === 'consent:yes:en'), JSON.stringify(await outs(p)));
  await tap(p, 'consent:yes:en');
  assert.equal((await q('select 1 from requests where seeker_phone = $1', [p])).length, 1, 'the search has started');
});

test('a first message that asks AND needs: the need is kept even when the AI only answered the question', async () => {
  const p = (await (await post('/sim/api/phones', { name: 'Angry New' })).json()).phone as string;
  first = { kind: 'answered', reply: 'Sorry about last week. I can start once you agree.' };
  await say(p, 'NO ONE CAME LAST WEEK. NOW MY DOOR HINGE IS BROKEN IN AMBATTUR OT. NEED CARPENTER TODAY. CAN YOU DO IT OR NOT??');
  first = null;
  await tap(p, 'consent:yes:en');
  const r = await reqs(p);
  assert.equal(r.length, 1); assert.equal(r[0].location_name, 'Ambattur OT');
});

test('a new house owner asks how to list: answered first, and after I agree the way to join is there', async () => {
  const p = (await (await post('/sim/api/phones', { name: 'Owner New' })).json()).phone as string;
  first = { kind: 'answered', reply: 'You can list your house for rent here.' };
  await say(p, 'i have own house, want to give it for rent, how');
  first = null;
  await tap(p, 'consent:yes:en');
  assert.match(JSON.stringify((await q<any>("select body from messages where phone = $1 and direction = 'out' order by id desc limit 1", [p]))[0].body), /prop:join:owner/);
});

test('a first "i am a painter i want to join" or "support" goes on after I agree, also when the AI answered it', async () => {
  const lastBody = async (p: string) => JSON.stringify((await q<any>("select body from messages where phone = $1 and direction = 'out' order by id desc limit 1", [p]))[0].body);
  for (const [words, then] of [['i am a painter i want to join', /full name/], ['support', /sup:end/], ['i have a hardware shop, how to add it', /full name/], ['add my shop', /full name/], ['how can i join as a shop', /full name|reg:role/]] as [string, RegExp][]) {
    const p = (await (await post('/sim/api/phones', { name: 'First ' + words.slice(0, 5) })).json()).phone as string;
    first = { kind: 'answered', reply: 'We can help with that.' };
    await say(p, words);
    first = null;
    await tap(p, 'consent:yes:en');
    assert.match(await lastBody(p), then, words);
  }
});

test('AI fails on the first words: the notice alone, as before', async () => {
  const p = await newcomer('First no AI');
  await say(p, 'pipe leak, need plumber today');
  const o = await outs(p);
  assert.equal(o.length, 1);
  assert.match(o[0].text, /^Before we start/);
});

test('a typed answer the step cannot use: the AI words replace the fixed message and the buttons stay; with the AI off, the fixed one', async () => {
  const p = await person('Vague place');
  await tap(p, 'menu:service');
  await tap(p, `svc:cat:${(await q<any>("select id from categories where slug = 'plumber'"))[0].id}`);
  await say(p, 'tap is leaking');
  await tap(p, 'svc:when:today');
  asked.length = 0;
  await say(p, 'near my office', { kind: 'reply', reply: 'Which area is your office in? Share a location or type the area.' });
  let m = await lastOut(p);
  assert.equal(m.kind, 'location_request');
  assert.match(m.text, /Which area is your office in/);
  assert.match(JSON.stringify(asked[0].messages), /waiting for: their area/);
  assert.deepEqual((await q<any>('select flow, step from conversation_state where phone = $1', [p]))[0], { flow: 'service', step: 'where' });
  await say(p, 'near the big temple');
  m = await lastOut(p);
  assert.equal(m.kind, 'location_request');
  assert.doesNotMatch(m.text, /Which area is your office in/);
  asked.length = 0;
  await say(p, 'Ambattur OT', { kind: 'reply', reply: 'never used' }); // usable: no AI call
  assert.equal(asked.length, 0);
  assert.equal((await reqs(p)).length, 1);
});

// ---- "suggest something": ideas, not a form ----
const openItem = async (name: string) => { const p = await person(name); await tap(p, 'menu:shop'); return p; };
const at = async (p: string) => (await q<any>('select flow, step from conversation_state where phone = $1', [p]))[0];

test('"Find an item" with a vague wish: the AI suggests, the step stays, and the next words are the item; AI off: the shop type', async () => {
  const p = await openItem('Decorator');
  asked.length = 0;
  await say(p, 'i want this for my house decarations, suggest something', { kind: 'reply', reply: 'LED string lights, wall paint or wall hooks. Which one shall we look for?' });
  let m = await lastOut(p);
  assert.match(m.text, /LED string lights/);
  assert.equal(m.kind, 'text', 'no shop list under the ideas');
  assert.match(JSON.stringify(asked.at(-1).messages), /waiting for: which item they want/);
  assert.deepEqual(await at(p), { flow: 'service', step: 'item' });
  await say(p, 'led strip lights 5 metre');
  assert.deepEqual(await at(p), { flow: 'service', step: 'where' });
  const noAi = await openItem('Decorator Two');
  await say(noAi, 'something pretty for my hall, give ideas'); // the fake AI fails: the old question
  m = await lastOut(noAi);
  assert.ok(m.sections, 'the shop types');
  assert.equal((await at(noAi)).step, 'shop_cat');
});

test('asking whether a price is ok never puts a complaint on a person; a clear complaint is asked with the name first', async () => {
  const plumber = await person('Price Plumber');
  await q(`insert into members (ref, phone, role, status, full_name, category_id, location, created_at, updated_at, verified_at)
    values ('m_price', $1, 'worker', 'verified', 'Price Plumber', (select id from categories where slug = 'plumber'), st_setsrid(st_makepoint(80.1548, 13.1143), 4326)::geography, now(), now(), now())`, [plumber]);
  const { createRequest, respond, assign } = await import('../src/services/engine.js');
  const match = async (name: string) => {
    const c = await person(name);
    const cat = Number((await q<any>("select id from categories where slug = 'plumber'"))[0].id);
    const { request } = await createRequest({ module: 'service', seekerPhone: c, categoryId: cat, description: 'tap', urgency: 'today', lat: 13.1143, lng: 80.1548, locationName: 'Ambattur' });
    const a = (await q<any>('select a.id, m.phone from alerts a join members m on m.id = a.member_id where request_id = $1 order by a.id', [request.id]))[0];
    await respond(Number(a.id), a.phone, 'available'); await assign(Number(request.id), { alertId: Number(a.id), seekerPhone: c });
    return c;
  };
  const reports = async (c: string) => (await q('select 1 from reports where reporter_phone = $1', [c])).length;
  const c = await match('Price Asker');
  await say(c, 'he asked 800 for a tap is it ok', { kind: 'action', action: 'complain', value: 'asked 800 for a tap' }); // even if the AI misreads it
  assert.equal(await reports(c), 0);
  const m = await lastOut(c);
  assert.match(m.text, /Do you want us to record a complaint/);
  await tap(c, m.buttons[0].id);
  assert.equal(await reports(c), 1, 'only after they say yes');
  const d = await match('Clear Complainer');
  await say(d, 'he charged me double and shouted', { kind: 'action', action: 'complain', value: 'charged double and shouted' });
  assert.equal(await reports(d), 0, 'their name is on it only after a yes');
  await tap(d, (await lastOut(d)).buttons[0].id);
  assert.equal(await reports(d), 1);
  const s = await match('Where Is He');
  await say(s, 'is he on the way', { kind: 'action', action: 'request_status' });
  assert.match((await lastOut(s)).text, /where they are now, please call: \+91/);
});

test('first words: a reply that claims someone was already told is never sent; no other scripts in replies', async () => {
  const { ownScripts } = await import('../src/services/ai.js');
  assert.equal(ownScripts('சுவர் ஹூக் மற்றும் フレーム. எது?'), 'சுவர் ஹூக். எது?');
  assert.equal(ownScripts('LED lights, ₹50, வீடு 👍'), 'LED lights, ₹50, வீடு 👍');
  for (const [n, reply] of [['Told One', 'Ambattur la electrician ku sollitten.'], ['Told Two', 'I have informed an electrician near you.']] as const) {
    const p = await newcomer(n);
    first = { kind: 'need', reply };
    await say(p, 'no current in my house, need electrician');
    first = null;
    assert.ok(!(await outs(p)).some((o) => String(o.text).includes(reply)), reply);
  }
});

test('"When?" answered in words: whenever, no hurry, today', async () => {
  const { urgencyOf } = await import('../src/services/understand.js');
  for (const [w, u] of [['whenever he is free', 'flexible'], ['not urgent', 'flexible'], ['today itself', 'today'], ['urgent', 'now'], ['near my office', undefined]] as const) assert.equal(urgencyOf(w), u, w);
});

// ---- a conversation: memory, details added one by one, nothing personal to the AI ----
const prompt = () => asked.at(-1).messages[0].content as string;

test('the AI sees the chat so far and what is collected; details add up over several messages, and the area starts it', async () => {
  const c = await person('Chat Person');
  await say(c, 'hi, something is wrong at home', { kind: 'reply', reply: 'That sounds worrying. What is happening?' });
  assert.equal((await lastOut(c)).text, 'That sounds worrying. What is happening?');
  assert.ok(!(await lastOut(c)).sections, 'a plain reply, no menu under it');
  await say(c, 'water drips from the bathroom ceiling', { kind: 'need', need: 'service', category: 'plumber', description: 'bathroom ceiling dripping', urgency: 'unsaid', say: 'That sounds like a pipe above.' });
  assert.match(prompt(), /They: hi, something is wrong at home\nYou: That sounds worrying/);
  assert.match((await lastOut(c)).text, /^That sounds like a pipe above\.\n\nWhich area are you in\?/);
  await say(c, 'is it dangerous?', { kind: 'reply', reply: 'Keep switches off near it.' });
  assert.match(prompt(), /Being set up now: a worker, \(Plumber\), for: bathroom ceiling dripping/);
  assert.match(prompt(), /waiting for: their area/);
  assert.equal((await lastOut(c)).kind, 'location_request', 'the location button stays');
  await say(c, 'tomorrow 10am please', { kind: 'need', need: 'service', description: 'bathroom ceiling dripping', say: 'Tomorrow at 10 is fine.' }); // no trade named again
  const before = asked.length;
  await say(c, 'ambattur', { kind: 'reply', reply: 'never used' });
  assert.equal(asked.length, before, 'a plain answer needs no AI');
  const r = (await reqs(c))[0];
  assert.equal(r.location_name, 'Ambattur');
  assert.match(r.preferred_label, /10:00 am/);
  assert.equal(r.description, 'bathroom ceiling dripping');
});

test('a change of mind keeps the area; rent or buy is never guessed', async () => {
  const c = await person('Mind Changer');
  await say(c, 'need electrician', { kind: 'need', need: 'service', category: 'electrician', description: 'electrical work' });
  await say(c, 'no wait, a plumber, in Padi', { kind: 'need', need: 'service', category: 'plumber', description: 'sink blocked', place: 'Padi' });
  assert.equal((await reqs(c))[0].location_name, 'Padi');
  const h = await person('House Guess');
  await say(h, 'a small house for my parents', { kind: 'need', need: 'property', want: 'rent', ptype: 'house' });
  assert.match((await lastOut(h)).text, /rent or buy/);
  await tap(h, 'clr:buy');
  assert.equal((await q<any>('select data from conversation_state where phone = $1', [h]))[0].data.purpose, 'sale');
});

test('never to the AI: names, phone numbers, or anything typed while joining as a member', async () => {
  const { createRequest, respond, assign } = await import('../src/services/engine.js');
  const c = await person('Zebedee Customer');
  const cat = Number((await q<any>("select id from categories where slug = 'plumber'"))[0].id);
  const { request } = await createRequest({ module: 'service', seekerPhone: c, categoryId: cat, description: 'tap', urgency: 'today', lat: 13.1143, lng: 80.1548, locationName: 'Ambattur' });
  const a = (await q<any>('select a.id, m.phone, m.full_name from alerts a join members m on m.id = a.member_id where request_id = $1 order by a.id', [request.id]))[0];
  await respond(Number(a.id), a.phone, 'available'); await assign(Number(request.id), { alertId: Number(a.id), seekerPhone: c });
  await say(c, 'what can i do till he comes', { kind: 'reply', reply: 'Keep a bucket under it.' });
  const sent = JSON.stringify(asked.at(-1));
  assert.ok(!sent.includes(a.full_name), 'the worker name');
  assert.ok(!sent.includes('Zebedee'), 'their own name');
  assert.doesNotMatch(sent, /\d{5} ?\d{5}/, 'phone numbers');
  assert.match(sent, /the worker/);
  const w = await person('Joiner');
  await tap(w, 'menu:register'); await tap(w, 'reg:role:worker');
  await say(w, 'Secretname Muthu'); await say(w, '1988');
  await post(`/sim/api/phones/${w}/inbound`, { kind: 'text', text: 'menu' });
  await say(w, 'what paint is good for a wet wall', { kind: 'reply', reply: 'Let it dry first.' });
  assert.ok(!JSON.stringify(asked.at(-1)).includes('Secretname'), 'typed while joining');
});

test('danger: a gas smell or fire gets safety steps at once, with the AI off, before consent too; AC gas is a normal job', async () => {
  const { emergencyOf } = await import('../src/safety/emergency.js');
  for (const [w, e] of [['there is a gas smell in my kitchen', 'gas'], ['cylinder gas leak aaguthu', 'gas'], ['கேஸ் வாசனை வருது', 'gas'], ['my switchboard is on fire', 'fire'], ['ac gas leaking', null],
    ['need gas filling for ac', null], ['fan not working', null], ['gas stove repair', null], ['fire the worker', null]] as const) assert.equal(emergencyOf(w), e, w);
  const n = await newcomer('In Danger');
  await say(n, 'gas leak smell in house');
  assert.match((await outs(n))[0].text, /1906/);
});

test('an area they never said is asked, not guessed; after the results a new area searches again; asking what to do is no complaint', async () => {
  const c = await person('No Area Said');
  await say(c, 'my fan is slow', { kind: 'need', need: 'service', category: 'electrician', description: 'fan slow', place: 'Ambattur', say: 'A slow fan is annoying.' });
  assert.equal((await reqs(c)).length, 0);
  assert.match((await lastOut(c)).text, /Which area are you in/);
  const h = await person('Search Again');
  await say(h, '2 bhk house for rent under 12000 in Korattur', { kind: 'need', need: 'property', want: 'rent', ptype: 'house', bhk: 2, budget: 12000, place: 'Korattur' });
  assert.equal((await at(h)).step, 'results');
  await say(h, 'padi', { kind: 'need', need: 'property', place: 'Padi' });
  const s = (await q<any>('select step, data from conversation_state where phone = $1', [h]))[0];
  assert.deepEqual([s.step, s.data.area, s.data.bhk, s.data.budget], ['results', 'Padi', 2, 12000]);
  const { reasonFrom } = await import('../src/safety/complain.js');
  assert.equal(reasonFrom('he is late, what to do'), 'late');
  const late = (await q<any>("select k.phone from contacts k where k.display_name = 'Where Is He'"))[0].phone;
  await say(late, 'he is late, what to do', { kind: 'action', action: 'complain', value: 'he is late' });
  assert.equal((await q('select 1 from reports where reporter_phone = $1', [late])).length, 0);
});

test('before the notice nobody is pushed to agree, whatever the AI wrote', async () => {
  const { noPush } = await import('../src/services/ai.js');
  for (const [from, to] of [
    ['Sure, a plumber in Padi. Once you agree to the privacy notice below, I can start the search.', 'Sure, a plumber in Padi.'],
    ['I can start looking for a plumber in Padi once you agree.', 'I can start looking for a plumber in Padi.'],
    ['We can find a carpenter, as soon as you accept the notice. The price is agreed directly with the worker.', 'We can find a carpenter. The price is agreed directly with the worker.'],
    ['Tap leak, sari. Privacy notice-ku agree pannunga, naan start pannaren.', 'Tap leak, sari.'],
    ['A fan not working, I can help. Please type it once more in one line with your area.', 'A fan not working, I can help.'],
    ['Yes, it is free for customers.', 'Yes, it is free for customers.'],
    ['You agree the price with the worker directly.', 'You agree the price with the worker directly.'],
  ] as const) assert.equal(noPush(from), to);
});
