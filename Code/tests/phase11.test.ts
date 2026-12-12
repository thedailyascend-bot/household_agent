// Phase 11 tests: the public website on the webhook port (the pages Razorpay asks for + the privacy
// policy), figures taken from the code's constants, missing business details shown (never invented),
// values escaped, no cookies/forms, not on the local port; consent notice v4 with payments + policy link.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on', AGENT_WHATSAPP_NUMBER: '',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', LAUNCH_DATE: '', BILLING_ENABLED: '',
  PUBLIC_SITE_URL: 'https://example.in/', PRIVACY_POLICY_URL: '',
  COMPANY_LEGAL_NAME: 'Test <b>Homes</b> & Co', COMPANY_ADDRESS: '', CONTACT_EMAIL: 'help@example.in', CONTACT_PHONE: '',
  GRIEVANCE_OFFICER_NAME: '', GRIEVANCE_OFFICER_EMAIL: '',
});

import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';

const { startServer } = await import('../src/server.js');
const { cancelJobs } = await import('../src/jobs/queue.js');
const { consentNotice } = await import('../src/privacy/consent.js');
const { CONSENT_VERSION, RETENTION } = await import('../src/privacy/policy.js');
const { MONTHLY, WALLET, LISTING_FEE, NOTICE_DAYS, TEN_X } = await import('../src/billing/rules.js');
const { LISTING_DAYS } = await import('../src/property/listings.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '', hook = '';
before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  hook = `http://localhost:${(app.webhook.address() as AddressInfo).port}`;
  for (const k of ['privacy.retention', 'reports.monthly', 'billing.daily']) await cancelJobs(k);
  await (await import('./auth-helper.js')).signInForTests(base);
});
after(async () => { await app.stop(); });

const PAGES = ['/', '/pricing', '/privacy', '/terms', '/refunds', '/shipping', '/contact'];
const page = async (p: string) => { const r = await fetch(hook + p); return { r, html: await r.text() }; };

test('every page Razorpay asks for is public on the webhook port: draft-marked, no cookies, no forms, locked-down headers', async () => {
  for (const p of PAGES) {
    const { r, html } = await page(p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type') ?? '', /text\/html/);
    assert.equal(r.headers.get('set-cookie'), null, p);
    assert.match(r.headers.get('content-security-policy') ?? '', /default-src 'none'.*form-action 'none'/);
    assert.match(html, /DRAFT/);
    assert.doesNotMatch(html, /<form|<script/i, p);
    for (const q of PAGES) assert.ok(html.includes(`href="${q}"`), `${p} links ${q}`);
  }
  // Meta's webhook still works on the same port, and unknown paths are still 404.
  assert.equal(await (await fetch(`${hook}/webhook?hub.mode=subscribe&hub.verify_token=test-verify&hub.challenge=9`)).text(), '9');
  assert.equal((await fetch(`${hook}/admin`)).status, 404);
  assert.equal((await fetch(`${hook}/login`)).status, 404);
});

test('the website is not served on the local port (that one is behind admin sign-in)', async () => {
  const r = await fetch(`${base}/privacy`);
  assert.notEqual(r.status, 200);
});

test('figures come from the code: prices, wallet, notice, 10x rule, listing days, retention', async () => {
  const pricing = (await page('/pricing')).html;
  for (const s of [`₹${MONTHLY.worker}`, `₹${MONTHLY.broker}`, `₹${MONTHLY.shop}`, `₹${WALLET.worker}`, `₹${WALLET.minTopUp}`, `₹${LISTING_FEE}`, `${NOTICE_DAYS} days' notice`, `${TEN_X} times`, `${LISTING_DAYS} days`, 'Customers: always free']) {
    assert.ok(pricing.includes(s), s);
  }
  assert.match(pricing, /nobody is charged today/); // billing is off
  const privacy = (await page('/privacy')).html;
  for (const d of Object.values(RETENTION)) assert.ok(privacy.includes(`${d} days`), `retention ${d}`);
  assert.match(privacy, /DELETE MY DATA/);
  assert.match(privacy, /never store your Aadhaar number/);
  assert.match((await page('/shipping')).html, /Nothing physical is shipped/);
  assert.match((await page('/refunds')).html, /Customers never pay/);
});

test('business details: shown when set (escaped), "not set yet" when missing — never invented', async () => {
  const contact = (await page('/contact')).html;
  assert.ok(contact.includes('Test &lt;b&gt;Homes&lt;/b&gt; &amp; Co'));
  assert.doesNotMatch(contact, /<b>Homes<\/b>/);
  assert.ok(contact.includes('mailto:help@example.in'));
  for (const env of ['COMPANY_ADDRESS', 'CONTACT_PHONE', 'GRIEVANCE_OFFICER_NAME', 'GRIEVANCE_OFFICER_EMAIL', 'AGENT_WHATSAPP_NUMBER']) {
    assert.ok(contact.includes(`not set yet (${env})`), env);
  }
  const s = await (await fetch(`${base}/admin/api/settings`)).json();
  assert.equal(s.website.url, 'https://example.in');
  assert.deepEqual(s.website.missing.sort(), ['AGENT_WHATSAPP_NUMBER', 'COMPANY_ADDRESS', 'CONTACT_PHONE', 'GRIEVANCE_OFFICER_EMAIL', 'GRIEVANCE_OFFICER_NAME']);
  assert.equal(s.privacy.privacyPolicyUrl, 'https://example.in/privacy');
});

test('consent notice v4: payments and wallet in both languages, policy link from PUBLIC_SITE_URL', () => {
  assert.equal(CONSENT_VERSION, '2026-12-v4');
  const n = consentNotice();
  assert.match(n, /Payments: customers never pay\. Members pay only after 30 days' notice/);
  assert.match(n, /card and UPI details stay with the payment company/);
  assert.match(n, /கட்டணம்: வாடிக்கையாளர்கள் ஒருபோதும் பணம் செலுத்துவதில்லை/);
  assert.match(n, /Full policy: https:\/\/example\.in\/privacy/);
  assert.match(n, /முழு கொள்கை: https:\/\/example\.in\/privacy/);
  assert.doesNotMatch(n, /à®|Â·|â€/);
});

test('consent notice is sent as two messages (English, Tamil), each with room to spare even with long real details', async () => {
  const { config } = await import('../src/config.js');
  const { consentNoticeParts } = await import('../src/privacy/consent.js');
  const saved = { name: config.agentName, g: { ...config.grievance }, url: config.privacyUrl };
  const c = config as any;
  Object.assign(c, { agentName: 'Ambattur Household Helper Services', privacyUrl: 'https://www.ambattur-household-helper-services.co.in/privacy' });
  Object.assign(c.grievance, { name: 'Dr. Annamalai Ramasubramanian Venkatesan', email: 'grievance.officer@ambattur-household-helper-services.co.in' });
  try {
    const parts = consentNoticeParts();
    assert.equal(parts.length, 2);
    for (const p of parts) assert.ok(p.length <= 2500, `part is ${p.length} characters`);
    assert.match(parts[0], /Dr\. Annamalai/);
    assert.match(parts[1], /முழு கொள்கை: https:\/\/www\.ambattur/);
  } finally {
    Object.assign(c, { agentName: saved.name, privacyUrl: saved.url });
    Object.assign(c.grievance, saved.g);
  }
  // A new contact really gets both parts, then the buttons.
  const post = (p: string, body: unknown) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const { phone } = await (await post('/sim/api/phones', { name: 'Notice reader' })).json();
  await post(`/sim/api/phones/${phone}/inbound`, { kind: 'text', text: 'hi' });
  const { getDb } = await import('../src/db/index.js');
  const out = (await (await getDb()).query<any>("select body from messages where phone = $1 and direction = 'out' order by id", [phone])).rows.map((r) => r.body);
  assert.equal(out.length, 3);
  assert.match(out[0].text, /^\*Household Agent: before we start\*/);
  assert.match(out[1].text, /^\*Household Agent: தொடங்கும் முன்\*/);
  assert.equal(out[2].buttons[0].id, 'consent:yes:en');
});
