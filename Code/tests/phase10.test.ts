// Phase 10 tests: named admins. Locked with no admin (no bypass); everything local needs a session
// (dashboard, simulator, clock, events, photos, test checkout); lockout after 5 wrong passwords; sessions
// on real time; logout and disable; the legal log names the admin; urgent-review alerts (counts only).
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on', AGENT_WHATSAPP_NUMBER: '',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', LAUNCH_DATE: '', BILLING_ENABLED: '',
});

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { clock } = await import('../src/clock.js');
const { cancelJobs } = await import('../src/jobs/queue.js');
const { createAdmin } = await import('../src/admin/auth.js');
const { CONSENT_VERSION } = await import('../src/privacy/policy.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '', hook = '';
before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  hook = `http://localhost:${(app.webhook.address() as AddressInfo).port}`;
  for (const k of ['privacy.retention', 'reports.monthly', 'billing.daily']) await cancelJobs(k);
});
after(async () => { await app.stop(); });

const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const call = (path: string, opts: { cookie?: string; method?: string; body?: unknown; form?: Record<string, string> } = {}) => fetch(base + path, {
  method: opts.method ?? (opts.body || opts.form ? 'POST' : 'GET'), redirect: 'manual',
  headers: { ...(opts.cookie ? { cookie: opts.cookie } : {}), ...(opts.form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : opts.body ? { 'Content-Type': 'application/json' } : {}) },
  body: opts.form ? new URLSearchParams(opts.form).toString() : opts.body ? JSON.stringify(opts.body) : undefined,
});
async function login(name: string, password: string): Promise<{ status: number; cookie?: string; setCookie: string }> {
  const r = await call('/login', { form: { name, password } });
  const setCookie = r.headers.get('set-cookie') ?? '';
  return { status: r.status, cookie: setCookie.startsWith('hh_session=') && !setCookie.startsWith('hh_session=;') ? setCookie.split(';')[0] : undefined, setCookie };
}
const pw = () => randomBytes(18).toString('base64');

test('with no admin, everything local is locked — no bypass — and the sign-in page says how to create one', async () => {
  const page = await call('/admin');
  assert.equal(page.status, 303);
  assert.equal(page.headers.get('location'), '/login');
  assert.match(await (await call('/login')).text(), /No admin exists yet.*npm run admin -- add/s);
  for (const p of ['/admin/api/overview', '/sim/api/phones', '/sim/api/events', '/sim/media/x.png', '/pay/test/pay_x', '/health', '/admin/api/billing']) {
    assert.equal((await call(p)).status, 401, p);
  }
  assert.equal((await call('/admin/api/clock/skip', { body: { minutes: 60 } })).status, 401); // time-skip triggers deletion: locked
  assert.equal((await call('/sim')).status, 303);
  // The Meta webhook (the only tunnelled port) does not need a sign-in: Meta signs its own requests.
  assert.equal(await (await fetch(`${hook}/webhook?hub.mode=subscribe&hub.verify_token=test-verify&hub.challenge=7`)).text(), '7');
});

test('weak passwords are refused; passwords are stored only as salted hashes', async () => {
  await assert.rejects(createAdmin('weak', 'short'), /at least 12/);
  const p = pw();
  await createAdmin('priya', p);
  const row = (await q<any>("select password_hash from admins where name = 'priya'"))[0];
  assert.match(row.password_hash, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.ok(!row.password_hash.includes(p));
  (globalThis as any).priyaPw = p;
});

test('wrong passwords: 5 in 15 minutes lock that name (even with the right password); other names unaffected', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await login('priya', 'wrong-password-123')).status, 401);
  assert.equal((await login('priya', (globalThis as any).priyaPw)).status, 429);
  assert.ok((await q("select 1 from audit_log where action = 'admin.login_failed'")).length >= 5);
  // A password typed into the name box must not be kept in the permanent log.
  await login('my-secret-pass-typed-here', 'x');
  assert.equal((await q("select 1 from audit_log where subject_ref like '%my-secret%'")).length, 0);
  assert.equal((await q("select 1 from audit_log where actor = 'admin:unknown'")).length, 0);
  const other = pw();
  await createAdmin('kumar', other);
  assert.ok((await login('kumar', other)).cookie);
});

let cookie = '';
test('a session: HttpOnly, SameSite=Strict; dashboard, simulator, clock open; the legal log names the admin', async () => {
  const p = pw();
  await createAdmin('anand', p);
  const s = await login('anand', p);
  assert.equal(s.status, 303);
  assert.match(s.setCookie, /HttpOnly/);
  assert.match(s.setCookie, /SameSite=Strict/);
  cookie = s.cookie!;
  assert.equal((await call('/admin', { cookie })).status, 200);
  assert.equal((await call('/sim/api/phones', { cookie })).status, 200);
  assert.equal((await call('/admin/api/clock/skip', { cookie, body: { minutes: 1 } })).status, 200);
  const log = await q<any>("select actor from audit_log where action = 'admin.clock_skipped'");
  assert.equal(log.at(-1).actor, 'admin:anand');
  assert.equal((await q("select 1 from audit_log where actor = 'admin:local'")).length, 0);
  assert.ok((await q('select 1 from admin_sessions')).length >= 1);
  assert.ok(!(JSON.stringify(await q('select * from admin_sessions'))).includes(cookie.split('=')[1]), 'only a hash of the session is stored');
});

test('sessions run on real time: a 2-day time-skip does not sign anyone out', async () => {
  assert.equal((await call('/admin/api/clock/skip', { cookie, body: { minutes: 2 * 24 * 60 } })).status, 200);
  assert.equal((await call('/admin/api/overview', { cookie })).status, 200);
});

test('logout ends the session; a disabled admin is signed out everywhere', async () => {
  const p = pw();
  await createAdmin('temp', p);
  const t = (await login('temp', p)).cookie!;
  assert.equal((await call('/admin/api/overview', { cookie: t })).status, 200);
  await call('/logout', { cookie: t, method: 'POST' });
  assert.equal((await call('/admin/api/overview', { cookie: t })).status, 401);
  const t2 = (await login('temp', p)).cookie!;
  await q("update admins set disabled_at = now() where name = 'temp'");
  assert.equal((await call('/admin/api/overview', { cookie: t2 })).status, 401);
});

test('urgent reviews alert admins who gave a phone (counts only), and again when overdue', async () => {
  await q("update admins set phone = '919100000001' where name = 'anand'");
  const now = clock.now();
  await q(`insert into contacts (phone, ref, channel, display_name, lang, consent_version, consented_at, last_inbound_app_at, last_inbound_real_at, created_at)
           values ('919100000002', 'c_w', 'sim', 'Worker', 'en', $1, $2, $2, $2, $2), ('919100000003', 'c_c', 'sim', 'Customer', 'en', $1, $2, $2, $2, $2)`, [CONSENT_VERSION, now]);
  const m = (await q<{ id: number }>(`insert into members (ref, phone, role, status, full_name, category_id, created_at, updated_at, verified_at)
           values ('m_w', '919100000002', 'worker', 'verified', 'Worker W', 1, $1, $1, $1) returning id`, [now]))[0];
  const r = (await q<{ id: number }>(`insert into requests (ref, module, seeker_phone, category_id, urgency, location, status, assigned_member_id, assigned_at, created_at, updated_at)
           values ('r_x', 'service', '919100000003', 1, 'now', st_setsrid(st_makepoint(80.15, 13.11), 4326)::geography, 'assigned', $1, $2, $2, $2) returning id`, [m.id, now]))[0];
  await call('/sim/api/phones/919100000003/inbound', { cookie, body: { kind: 'choice', id: `rep:${r.id}:theft`, title: 'Theft' } });
  const msgs = await q<any>("select body from messages where phone = '919100000001' and direction = 'out' order by id");
  assert.equal(msgs.length, 1);
  assert.match(JSON.stringify(msgs[0].body), /1 new critical report \(review within 24 h\)/);
  assert.ok(!JSON.stringify(msgs[0].body).includes('Worker W') && !JSON.stringify(msgs[0].body).includes('Customer'), 'counts only');
  await call('/admin/api/clock/skip', { cookie, body: { minutes: 25 * 60 } });
  const after = await q<any>("select body from messages where phone = '919100000001' and direction = 'out' order by id");
  assert.match(JSON.stringify(after.at(-1).body), /OVERDUE review/);
});
