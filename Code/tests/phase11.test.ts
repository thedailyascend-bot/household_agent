// Phase 11 tests: the public website on the webhook port (the pages Razorpay asks for + the privacy
// policy), figures taken from the code's constants, missing business details shown (never invented),
// values escaped, no cookies/forms, not on the local port; short consent notice v6 (the full one under Read more) with the policy link in the chosen language.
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

test('consent notice v6, the full text under Read more: one language, policy and terms by link (English and Tamil pages)', () => {
  assert.equal(CONSENT_VERSION, '2027-01-v6');
  const en = consentNotice('en'), ta = consentNotice('ta');
  assert.match(en, /never store your Aadhaar number/);
  assert.match(en, /Data Protection Board of India/);
  assert.match(en, /Privacy policy and terms: https:\/\/example\.in\/privacy\n/);
  assert.match(en, /18 or older/);
  assert.doesNotMatch(en, /[஀-௿]/); // English only
  assert.match(ta, /ஆதார்/);
  assert.match(ta, /தனியுரிமைக் கொள்கை மற்றும் விதிமுறைகள்: https:\/\/example\.in\/privacy\/ta/);
  assert.doesNotMatch(ta, /Data Protection Board/); // Tamil only (DELETE MY DATA stays a typed command)
  assert.doesNotMatch(en + ta, /à®|Â·|â€/);
  assert.doesNotMatch(en, /Payments: customers never pay/); // the full text stays on the website
});

test('Tamil policy page: a clear placeholder that points to the English policy, never an invented translation', async () => {
  const r = await fetch(`${hook}/privacy/ta`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /<html lang="ta">/);
  assert.match(html, /not ready yet \(placeholder\)/);
  assert.match(html, /href="\/privacy"/);
  assert.match(html, /href="\/terms"/);
  const s = await (await fetch(`${base}/admin/api/settings`)).json();
  assert.equal(s.privacy.privacyPolicyUrlTa, 'https://example.in/privacy/ta');
});

test('the notice fits one WhatsApp button message even with long real details, in both languages', async () => {
  const { config } = await import('../src/config.js');
  const { LIMITS } = await import('../src/messaging/validate.js');
  const saved = { name: config.agentName, g: { ...config.grievance }, url: config.privacyUrl, ta: config.privacyUrlTa };
  const c = config as any;
  Object.assign(c, { agentName: 'Ambattur Household Helper Services', privacyUrl: 'https://www.ambattur-household-helper-services.co.in/privacy',
    privacyUrlTa: 'https://www.ambattur-household-helper-services.co.in/privacy/ta' });
  Object.assign(c.grievance, { name: 'Dr. Annamalai Ramasubramanian Venkatesan', email: 'grievance.officer@ambattur-household-helper-services.co.in' });
  try {
    for (const lang of ['en', 'ta'] as const) {
      const n = consentNotice(lang);
      assert.ok([...n].length <= LIMITS.interactiveBody, `${lang} notice is ${[...n].length} characters`);
      assert.match(n, /Dr\. Annamalai/);
    }
  } finally {
    Object.assign(c, { agentName: saved.name, privacyUrl: saved.url, privacyUrlTa: saved.ta });
    Object.assign(c.grievance, saved.g);
  }
  // A new contact: "hi" gets the language buttons; "தமிழ்" gets the Tamil notice with its buttons, in one message.
  const post = (p: string, body: unknown) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const { phone } = await (await post('/sim/api/phones', { name: 'Notice reader' })).json();
  await post(`/sim/api/phones/${phone}/inbound`, { kind: 'text', text: 'hi' });
  await post(`/sim/api/phones/${phone}/inbound`, { kind: 'choice', id: 'consent:lang:ta', title: 'தமிழ்' });
  await post(`/sim/api/phones/${phone}/inbound`, { kind: 'text', text: 'சமையலறையில் குழாய் கசிவு, பிளம்பர் வேண்டும்' });
  const { getDb } = await import('../src/db/index.js');
  const out = (await (await getDb()).query<any>("select body from messages where phone = $1 and direction = 'out' order by id", [phone])).rows.map((r) => r.body).filter((b: any) => b.buttons?.some((x: any) => x.id.startsWith('consent:')));
  assert.equal(out.length, 2);
  assert.deepEqual(out[0].buttons.map((b: any) => b.title), ['English', 'தமிழ்']);
  assert.match(out[1].text, /^தொடங்கும் முன்/);
  assert.deepEqual(out[1].buttons.map((b: any) => b.id), ['consent:yes:ta', 'consent:no:ta', 'consent:more:ta']);
});
