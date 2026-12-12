// Jobs: a job seeker joins with the jobs they want (ID check like every member); a company joins with at least
// 2 certificates and is approved by a person; the approved company gets candidates' names and private profile
// links; a candidate's number goes to the company only after they say yes. Pause, change jobs, limits.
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
const { readRoles } = await import('../src/employment/roles.js');
const { validateOutbound } = await import('../src/messaging/validate.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '';
before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
  await cancelJobs('privacy.retention'); await cancelJobs('reports.monthly'); await cancelJobs('billing.daily');
});
after(async () => { await app.stop(); });

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const PDF = `data:application/pdf;base64,${Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF').toString('base64')}`;
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const say = (phone: string, body: unknown) => post(`/sim/api/phones/${phone}/inbound`, body);
const text = (phone: string, t: string) => say(phone, { kind: 'text', text: t });
const tap = (phone: string, id: string) => say(phone, { kind: 'choice', id, title: id });
const photo = (phone: string) => say(phone, { kind: 'image', dataUrl: PNG });
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const outs = async (phone: string) => q<any>("select id, kind, body from messages where phone = $1 and direction = 'out' order by id", [phone]);
const lastOut = async (phone: string) => (await outs(phone)).at(-1);
const bodyText = (m: any) => m.body.text ?? m.body.fallbackText ?? '';
const ids = (m: any) => (m.body.buttons ?? m.body.sections?.[0]?.rows ?? []).map((b: any) => b.id);
const ready = async (body: unknown) => (await (await post('/sim/api/phones', body)).json()).phone as string;
async function person(name: string) {
  const phone = await ready({ name });
  await text(phone, 'hi');
  await tap(phone, 'consent:yes:en');
  return phone;
}
const memberOf = async (phone: string, role: string) => (await q<any>('select * from members where phone = $1 and role = $2', [phone, role]))[0];

let seeker = '', company = '', companyId = 0, token = '';

test('job roles are read from typed words', async () => {
  const r = await readRoles('driver, delivery boy and watchman / office boy, astronaut');
  assert.deepEqual(r.roles.map((x) => x.slug), ['driver', 'delivery', 'security', 'housekeeping']);
  assert.deepEqual(r.unknown, ['astronaut']);
  assert.deepEqual((await readRoles('CNC operator')).roles.map((x) => x.slug), ['cnc']);
  assert.deepEqual((await readRoles('accounts and tally')).roles.map((x) => x.slug), ['accountant']);
  assert.deepEqual((await readRoles('i need IT staffs')).roles.map((x) => x.slug), ['it'], 'backup reader, AI off');
  assert.deepEqual((await readRoles('I need it now')).roles.map((x) => x.slug), [], 'lower-case "it" is just a word');
  assert.deepEqual((await readRoles('i need a pilot')).unknown, ['pilot']);
});

test('a job seeker joins: jobs typed at once, area, experience, about, the same ID check, photo; then approved', async () => {
  seeker = await person('Ravi');
  await tap(seeker, 'menu:jobs');
  const menu = await lastOut(seeker);
  assert.deepEqual(ids(menu), ['jobs:join:job_seeker', 'jobs:join:employer']);
  await tap(seeker, 'jobs:join:job_seeker');
  assert.match(bodyText(await lastOut(seeker)), /register you as Job seeker/);
  await text(seeker, 'Ravi Kumar');
  await text(seeker, '1995');
  const ask = await lastOut(seeker);
  assert.equal(ask.kind, 'list');
  assert.match(ask.body.text, /Which jobs are you looking for\? Type them all/);
  assert.equal(ask.body.sections[0].rows.length, 10, '9 jobs and "More jobs"');
  await text(seeker, 'driver, delivery boy and watchman, astronaut');
  const added = await lastOut(seeker);
  assert.match(bodyText(added), /Your jobs: Driver, Delivery rider, Security guard\./);
  assert.match(bodyText(added), /Not on our list yet: astronaut/);
  assert.deepEqual(ids(added), ['reg:jr:add', 'reg:jr:done']);
  await tap(seeker, 'reg:jr:add');
  assert.match(bodyText(await lastOut(seeker)), /Your jobs so far: Driver, Delivery rider, Security guard/);
  await tap(seeker, 'reg:jr:more:1');
  const page2 = await lastOut(seeker);
  const cook = page2.body.sections[0].rows.find((r: any) => r.title.startsWith('Cook')) ?? (await (async () => { await tap(seeker, 'reg:jr:more:2'); return (await lastOut(seeker)).body.sections[0].rows.find((r: any) => r.title.startsWith('Cook')); })());
  await tap(seeker, cook.id);
  assert.match(bodyText(await lastOut(seeker)), /Driver, Delivery rider, Security guard, Cook/);
  await tap(seeker, 'reg:jr:done');
  assert.equal((await lastOut(seeker)).kind, 'location_request');
  await say(seeker, { kind: 'location', lat: 13.0970, lng: 80.1870, name: 'Home' });
  assert.match(bodyText(await lastOut(seeker)), /years of work experience/);
  await text(seeker, 'about three');
  assert.match(bodyText(await lastOut(seeker)), /send a number of years/);
  await text(seeker, '3 years');
  await text(seeker, '12th pass, two-wheeler licence, Tamil and English');
  await tap(seeker, 'reg:id:digilocker');
  await tap(seeker, 'reg:dl:allow');
  await photo(seeker); // selfie
  await photo(seeker); // profile photo (companies see it)
  const sum = await lastOut(seeker);
  assert.match(bodyText(sum), /Jobs wanted: Driver, Delivery rider, Security guard, Cook/);
  assert.match(bodyText(sum), /Experience: 3 years/);
  assert.match(bodyText(sum), /About: 12th pass, two-wheeler licence/);
  await tap(seeker, 'reg:submit');
  const m = await memberOf(seeker, 'job_seeker');
  assert.equal(m.status, 'pending_review');

  const d = await (await post(`/admin/api/members/${m.id}/decision`, { decision: 'approve', ageConfirmed: true })).json();
  assert.equal(d.status, 'verified');
  const ok = await lastOut(seeker);
  assert.match(bodyText(ok), /ID Verified as Job seeker\. Approved companies near you/);
  assert.deepEqual(ids(ok), ['menu:jobs', 'nav:menu']);
});

test('a company joins with 2 certificates (PDF or photo), kept private; approval needs the certificates checked', async () => {
  company = await person('Kannan');
  await tap(company, 'menu:jobs');
  await tap(company, 'jobs:join:employer');
  await text(company, 'Kannan S');
  await text(company, '1980');
  assert.match(bodyText(await lastOut(company)), /company's registered name/);
  await text(company, 'Kannan Precision Works Pvt Ltd');
  const docs = await lastOut(company);
  assert.match(docs.body.text, /Send at least 2 company certificates/);
  assert.deepEqual(ids(docs), ['reg:cd:coi', 'reg:cd:pan', 'reg:cd:tan', 'reg:cd:msme', 'reg:cd:gstin'], 'no Continue before 2');
  await tap(company, 'reg:cd:done');
  assert.match(bodyText(await lastOut(company)), /at least 2 different certificates first/);
  await tap(company, 'reg:cd:gstin');
  assert.match(bodyText(await lastOut(company)), /Send the GST registration certificate \(GSTIN\) as a PDF or a clear photo/);
  await text(company, 'will send later');
  assert.match(bodyText(await lastOut(company)), /Please send the GST registration certificate/);
  await say(company, { kind: 'document', dataUrl: PDF, filename: 'gst.pdf' });
  const one = await lastOut(company);
  assert.match(one.body.text, /^Got it: GST \(GSTIN\) \(1 sent\)\. Send 1 more certificate/);
  assert.match(one.body.sections[0].rows.find((r: any) => r.id === 'reg:cd:gstin').description, /^✓ /);
  await tap(company, 'reg:cd:coi');
  await photo(company);
  const two = await lastOut(company);
  assert.match(bodyText(two), /That is enough to check your company/);
  assert.deepEqual(ids(two), ['reg:cd:more', 'reg:cd:done']);
  await tap(company, 'reg:cd:done');
  assert.equal((await lastOut(company)).kind, 'location_request');
  await say(company, { kind: 'location', lat: 13.0982, lng: 80.1689, name: 'Factory' });
  await tap(company, 'reg:id:digilocker');
  await tap(company, 'reg:dl:allow');
  await photo(company); // selfie; no profile photo for a company
  const sum = await lastOut(company);
  assert.match(bodyText(sum), /Certificates: COI, GST \(GSTIN\)/);
  await tap(company, 'reg:submit');
  assert.match(bodyText(await lastOut(company)), /check your company certificates and your ID/);
  const m = await memberOf(company, 'employer');
  companyId = Number(m.id);
  assert.equal(m.status, 'pending_review');
  // private: in the private folder, not in the chat record
  const files = await q<any>("select doc_type from member_files where member_id = $1 and kind = 'company_doc' order by doc_type", [m.id]);
  assert.deepEqual(files.map((f: any) => f.doc_type), ['coi', 'gstin']);
  const docMsgs = await q<any>("select body from messages where phone = $1 and direction = 'in' and kind in ('image', 'document')", [company]);
  assert.ok(docMsgs.filter((x: any) => x.body.purpose === 'company_doc').length === 2 && docMsgs.every((x: any) => !x.body.file || x.body.purpose !== 'company_doc'));

  // a company that is not approved yet cannot search
  await text(company, 'hire');
  assert.match(bodyText(await lastOut(company)), /Your company is being checked/);

  // the reviewer sees the certificates; approving needs them ticked as checked
  const detail = await (await fetch(`${base}/admin/api/members/${m.id}`)).json();
  assert.ok(detail.files.some((f: any) => f.kind === 'company_doc' && f.doc_type === 'gstin' && f.pdf === true));
  const pdfFile = detail.files.find((f: any) => f.doc_type === 'gstin');
  assert.equal((await fetch(`${base}/admin/api/members/${m.id}/files/${pdfFile.id}`)).headers.get('content-type'), 'application/pdf');
  const no = await post(`/admin/api/members/${m.id}/decision`, { decision: 'approve', ageConfirmed: true });
  assert.equal(no.status, 400);
  assert.match((await no.json()).error, /certificates checked/);
  const yes = await (await post(`/admin/api/members/${m.id}/decision`, { decision: 'approve', ageConfirmed: true, docsChecked: true })).json();
  assert.equal(yes.status, 'verified');
  const ok = await lastOut(company);
  assert.match(bodyText(ok), /Kannan Precision Works Pvt Ltd is now an approved company/);
  assert.deepEqual(ids(ok), ['hire:start', 'nav:menu']);
});

test('the approved company finds candidates: names and private profile links, never numbers; the candidate is told once', async () => {
  await tap(company, 'hire:start');
  assert.match(bodyText(await lastOut(company)), /Which job are you hiring for\?/);
  await text(company, 'driver');
  const [list, ask] = (await outs(company)).slice(-2);
  assert.match(bodyText(list), /^1 ID-verified person for Driver near Ambattur Estate:/);
  assert.match(bodyText(list), /1\. Ravi Kumar · 3 yrs · Padi, \d\.\d km\nhttp:\/\/localhost:\d+\/p\/[A-Za-z0-9_-]{24}/);
  assert.ok(!bodyText(list).includes(seeker.slice(2)), 'no phone number');
  token = bodyText(list).match(/\/p\/([A-Za-z0-9_-]{24})/)![1];
  assert.deepEqual(ids(ask), [`hire:ask:${token}`, 'hire:again']);
  validateOutbound(ask.body);
  const told = await lastOut(seeker);
  assert.match(bodyText(told), /Your job profile was sent to Kannan Precision Works Pvt Ltd, an approved company, for a Driver job/);
  assert.deepEqual(ids(told), ['emp:pause']);
  // the same company again: the same link, and the candidate is not told twice
  const before = (await outs(seeker)).length;
  await text(company, 'hire');
  await text(company, 'driver');
  assert.equal((await outs(seeker)).length, before);
  assert.ok(bodyText((await outs(company)).at(-2)).includes(`/p/${token}`));

  // the profile page: details and photo, no number, "Ask to talk"
  const url = bodyText(list).match(/http:\/\/\S+/)![0];
  const page = await fetch(url);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Ravi Kumar/);
  assert.match(html, /Driver<\/span><span>Delivery rider<\/span><span>Security guard<\/span><span>Cook/);
  assert.match(html, /12th pass, two-wheeler licence/);
  assert.match(html, /Ask to talk/);
  assert.ok(!html.includes(seeker.slice(2)) && !html.includes(seeker.slice(-5)), 'no phone number on the page yet');
  assert.equal((await fetch(`${url}/photo`)).status, 200);
  assert.equal((await fetch(url.replace(token, 'x'.repeat(24)))).status, 404);
});

test('asking to talk: the candidate decides; their number goes to the company only on yes', async () => {
  const url = `http://localhost:${(app.webhook.address() as AddressInfo).port}/p/${token}`;
  const r = await fetch(`${url}/ask`, { method: 'POST', redirect: 'manual' });
  assert.equal(r.status, 303);
  const req = await lastOut(seeker);
  assert.match(bodyText(req), /Kannan Precision Works Pvt Ltd, an approved company near Ambattur Estate, wants to talk to you about a Driver job\. Share your phone number/);
  assert.deepEqual(ids(req), [`emp:share:yes:${companyId}`, `emp:share:no:${companyId}`]);
  assert.match(bodyText(await lastOut(company)), /We asked Ravi Kumar/);
  assert.match(await (await fetch(url)).text(), /You asked Ravi Kumar/);
  // asking again from chat: already asked, nothing sent to the candidate
  const n = (await outs(seeker)).length;
  await tap(company, `hire:ask:${token}`);
  assert.match(bodyText(await lastOut(company)), /already asked Ravi Kumar/);
  assert.equal((await outs(seeker)).length, n);

  await tap(seeker, `emp:share:yes:${companyId}`);
  assert.match(bodyText(await lastOut(company)), new RegExp(`Ravi Kumar agreed to talk about the Driver job\\. Call them: \\+91 ${seeker.slice(2, 7)} ${seeker.slice(7)}`));
  assert.match(bodyText(await lastOut(seeker)), new RegExp(`Shared\\. Kannan Precision Works Pvt Ltd will call you\\. Their contact: Kannan S, \\+91 ${company.slice(2, 7)}`));
  assert.match(await (await fetch(url)).text(), new RegExp(`tel:\\+91${seeker.slice(2)}`));
  await tap(seeker, `emp:share:yes:${companyId}`);
  assert.match(bodyText(await lastOut(seeker)), /no request waiting/);
  assert.ok((await q<any>("select count(*)::int as n from audit_log where action = 'hire.contact_shared'"))[0].n === 1);
});

test('"No, thanks" tells the company, never the number; another company cannot use this link', async () => {
  const other = await ready({ name: 'Mani', as: 'employer', place: 'Ambattur OT', business: 'Mani Logistics' });
  await text(other, 'hire');
  await text(other, 'security');
  const list = (await outs(other)).at(-2);
  assert.match(bodyText(list), /Ravi Kumar/);
  const t2 = bodyText(list).match(/\/p\/([A-Za-z0-9_-]{24})/)![1];
  assert.notEqual(t2, token);
  await tap(other, `hire:ask:${token}`); // the first company's link
  assert.match(bodyText(await lastOut(other)), /not available any more/);
  await tap(other, `hire:ask:${t2}`);
  const oid = Number((await memberOf(other, 'employer')).id);
  await tap(seeker, `emp:share:no:${oid}`);
  assert.match(bodyText(await lastOut(other)), /Ravi Kumar is not available for the Security guard job right now/);
  assert.ok(!bodyText(await lastOut(other)).includes(seeker.slice(2)));
  assert.match(bodyText(await lastOut(seeker)), /Your number was not shared/);
});

test('a job seeker pauses, changes jobs and comes back; paused people are not found', async () => {
  await text(seeker, 'jobs');
  const prof = await lastOut(seeker);
  assert.match(bodyText(prof), /Your job profile\nJobs: Driver, Delivery rider, Security guard, Cook \/ Kitchen staff\nExperience: 3 years\nArea: Padi/);
  assert.deepEqual(ids(prof), ['jobs:roles', 'emp:pause', 'nav:menu']);
  await tap(seeker, 'emp:pause');
  assert.match(bodyText(await lastOut(seeker)), /^Paused\. Companies will not see you/);
  await text(company, 'hire');
  await text(company, 'cook');
  assert.match(bodyText(await lastOut(company)), /No ID-verified Cook \/ Kitchen staff looking for work within 25 km yet/);
  await tap(seeker, 'emp:resume');
  await tap(seeker, 'jobs:roles');
  await text(seeker, 'accountant, data entry');
  await tap(seeker, 'jobs:done');
  assert.match(bodyText(await lastOut(seeker)), /^Saved\.\n\nYour job profile\nJobs: Accountant, Data entry operator/);
  await text(company, 'hire');
  await text(company, 'driver');
  assert.match(bodyText(await lastOut(company)), /No ID-verified Driver/);
  await text(company, 'hire');
  await text(company, 'tally accounts');
  assert.match(bodyText((await outs(company)).at(-2)), /Ravi Kumar/);
});

test('only approved companies search; daily search limit; ended links stop; a company rejected for its certificates is told why', async () => {
  const c = await person('Plain customer');
  await text(c, 'find employees');
  assert.match(bodyText(await lastOut(c)), /Only approved companies can find employees/);

  await q("update profile_links set expires_at = now() - interval '1 minute' where token = $1", [token]);
  assert.equal((await fetch(`http://localhost:${(app.webhook.address() as AddressInfo).port}/p/${token}`)).status, 410);

  const busy = await ready({ name: 'Busy', as: 'employer', place: 'Padi', business: 'Busy Co' });
  const bid = Number((await memberOf(busy, 'employer')).id);
  for (let i = 0; i < 10; i++) await q('insert into job_searches (employer_id, role_id, sent, created_at) values ($1, 1, 0, now())', [bid]);
  await text(busy, 'hire');
  await text(busy, 'driver');
  assert.match(bodyText(await lastOut(busy)), /made 10 searches today/);

  const bad = await person('Fake Co');
  await tap(bad, 'menu:jobs');
  await tap(bad, 'jobs:join:employer');
  await text(bad, 'Fake Person');
  await text(bad, '1985');
  await text(bad, 'Fake Co');
  await tap(bad, 'reg:cd:pan'); await photo(bad);
  await tap(bad, 'reg:cd:tan'); await photo(bad);
  await tap(bad, 'reg:cd:done');
  await say(bad, { kind: 'location', lat: 13.1143, lng: 80.1548 });
  await tap(bad, 'reg:id:digilocker'); await tap(bad, 'reg:dl:allow'); await photo(bad);
  await tap(bad, 'reg:submit');
  const m = await memberOf(bad, 'employer');
  await post(`/admin/api/members/${m.id}/decision`, { decision: 'reject', reasonCode: 'company_docs_invalid' });
  assert.match(bodyText(await lastOut(bad)), /company certificates were missing, unclear or did not match the company name/);
});

test('deleting a job seeker removes their roles and links', async () => {
  const s = await memberOf(seeker, 'job_seeker');
  await (await import('../src/privacy/delete.js')).deleteContactData(seeker, { actor: 'test', reasonCode: 'user_request' } as any);
  assert.equal((await q<any>('select count(*)::int as n from member_job_roles where member_id = $1', [s.id]))[0].n, 0);
  assert.equal((await q<any>('select count(*)::int as n from profile_links where seeker_id = $1', [s.id]))[0].n, 0);
});
