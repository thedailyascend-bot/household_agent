// Public website (Phase 11): the pages Razorpay asks for (about, contact, pricing, terms, privacy,
// cancellation & refunds, shipping) and the privacy policy DigiLocker and the consent notice link to.
// Served on the WEBHOOK app (the only public port) because the local app is behind admin sign-in.
// Static: no forms, no cookies, no personal data. Every figure comes from the code's own constants, so
// the pages cannot drift from what the agent actually does. Business details come from .env and are
// shown as "not set yet" when missing — never invented. DRAFT until the lawyer review.
import express, { type Router } from 'express';
import { config } from '../config.js';
import { BADGE, MATCH_RADIUS_KM, MIN_AGE, RETENTION } from '../privacy/policy.js';
import { EARLY_DISCOUNT_PCT, FREE, LISTING_FEE, MEMBERSHIP_DAYS, MONTHLY, NOTICE_DAYS, PRICE_LOCK_MONTHS, SHOP_PRICE_AFTER_INTRO, TEN_X, WALLET } from '../billing/rules.js';
import { LISTING_DAYS } from '../property/listings.js';

/** Date the policy text last changed. Change it with the text. */
export const POLICY_UPDATED = '5 December 2026';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const missing = (env: string) => `<span class="missing">not set yet (${env})</span>`;
const val = (v: string, env: string) => (v ? esc(v) : missing(env));
const rs = (n: number) => `₹${n}`;
const DEFAULT = '<span class="default">our default — to be confirmed</span>';

/** .env values the website needs before it is shown to Razorpay / DigiLocker. */
export function websiteMissing(): string[] {
  const need: [string, string][] = [
    ['PUBLIC_SITE_URL', config.siteUrl], ['COMPANY_LEGAL_NAME', config.company.legalName], ['COMPANY_ADDRESS', config.company.address],
    ['CONTACT_EMAIL', config.company.email], ['CONTACT_PHONE', config.company.phone],
    ['GRIEVANCE_OFFICER_NAME', config.grievance.name], ['GRIEVANCE_OFFICER_EMAIL', config.grievance.email],
    ['AGENT_WHATSAPP_NUMBER', config.agentWhatsAppNumber],
  ];
  return need.filter(([, v]) => !v).map(([k]) => k);
}

const NAV: [string, string][] = [['/', 'Home'], ['/pricing', 'Pricing'], ['/privacy', 'Privacy'], ['/terms', 'Terms'], ['/refunds', 'Cancellation & refunds'], ['/shipping', 'Shipping'], ['/contact', 'Contact']];
const who = () => val(config.company.legalName, 'COMPANY_LEGAL_NAME');
const whatsapp = () => (config.agentWhatsAppNumber
  ? `<a href="https://wa.me/${config.agentWhatsAppNumber}">+${esc(config.agentWhatsAppNumber)}</a>` : missing('AGENT_WHATSAPP_NUMBER'));
const grievance = () => `${val(config.grievance.name, 'GRIEVANCE_OFFICER_NAME')}, ${config.grievance.email
  ? `<a href="mailto:${esc(config.grievance.email)}">${esc(config.grievance.email)}</a>` : missing('GRIEVANCE_OFFICER_EMAIL')}`;

function layout(path: string, title: string, body: string, lang: 'en' | 'ta' = 'en'): string {
  return `<!DOCTYPE html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · ${esc(config.agentName)}</title>
<style>
body{font:16px/1.6 system-ui,sans-serif;color:#1d2327;background:#fbfbfa;margin:0}
header{background:#0f6b5f;color:#fff;padding:14px 20px}header b{font-size:18px}
nav{display:flex;flex-wrap:wrap;gap:4px 16px;margin-top:6px}nav a{color:#d6f0ea;text-decoration:none;font-size:14px}nav a.on{color:#fff;text-decoration:underline}
main{max-width:760px;margin:0 auto;padding:20px}h1{font-size:26px;margin:10px 0}h2{font-size:19px;margin-top:28px}
.draft{background:#fff4dc;border:1px solid #f0d9a8;border-radius:8px;padding:10px 12px;font-size:14px}
.missing{background:#fde8e7;color:#b42318;border-radius:4px;padding:0 4px;font-size:14px}
.default{background:#eef1f3;color:#4a5560;border-radius:4px;padding:0 4px;font-size:13px}
table{border-collapse:collapse;width:100%;margin:8px 0}td,th{border-bottom:1px solid #e3e6e8;padding:7px 6px;text-align:left;vertical-align:top}
footer{max-width:760px;margin:30px auto;padding:14px 20px;border-top:1px solid #e3e6e8;font-size:13px;color:#667781}
</style></head><body>
<header><b>${esc(config.agentName)}</b><nav>${NAV.map(([h, l]) => `<a href="${h}"${h === path ? ' class="on"' : ''}>${l}</a>`).join('')}</nav></header>
<main><p class="draft"><b>DRAFT</b> — this text is waiting for a lawyer's review before launch. Last updated ${POLICY_UPDATED}.</p>
<h1>${esc(title)}</h1>${body}</main>
<footer>${who()} · ${val(config.company.address, 'COMPANY_ADDRESS')}<br>
${config.billingEnabled ? '' : 'Paid plans are not switched on yet: nobody is charged today. '}Customers never pay.</footer>
</body></html>`;
}

const home = () => layout('/', `${config.agentName}: household help on WhatsApp`, `
<p>${esc(config.agentName)} is a WhatsApp assistant for homes in and around ${esc(config.launchArea)}. Send a message, say what you
need, and we connect you with <b>ID-verified</b> people nearby (within ${MATCH_RADIUS_KM} km): plumbers, electricians and other workers, local shops
that have what you need in stock, and house owners or brokers with homes to rent.</p>
<h2>How it works</h2>
<ol><li>Message us on WhatsApp: ${whatsapp()}. Write in Tamil or English.</li>
<li>Say what you need and share your location.</li>
<li>We ask a few nearby members at a time. You pick from those who are free (or we pick for you after a few minutes); only you and the one you pick see each other's details.</li>
<li>Afterwards you rate the visit. Ratings and reports keep the service honest.</li></ol>
<h2>What "${BADGE}" means</h2>
<p>A member's identity document was checked against their selfie. It is not a police check and not a promise about their work. We never call anyone "safe" or "police verified".</p>
<h2>Who pays</h2>
<p>Customers never pay. Workers, shops, brokers and house owners use it free today; see <a href="/pricing">Pricing</a> for what changes later and how much notice we give.</p>
<h2>About us</h2><p>${who()}. ${val(config.company.address, 'COMPANY_ADDRESS')}. <a href="/contact">Contact</a>.</p>`);

const pricing = () => layout('/pricing', 'Pricing', `
<p><b>Customers: always free.</b> Asking for a worker, a shop or a house never costs you anything.</p>
<p><b>Members (workers, shops, brokers, house owners): free today.</b> Paid plans start for a category only after every member in it gets
<b>${NOTICE_DAYS} days' notice</b> on WhatsApp, and a member pays only once the service has brought them at least <b>${TEN_X} times</b> the fee in a month.
A free tier always stays open.</p>
<h2>Planned prices (in Indian rupees)</h2>
<table><tr><th>Who</th><th>Monthly plan (${MEMBERSHIP_DAYS} days)</th><th>Or pay per use (wallet)</th><th>Free tier</th></tr>
<tr><td>Worker</td><td>${rs(MONTHLY.worker)}</td><td>${rs(WALLET.worker)} per job you get</td><td>${FREE.workerJobsPerWeek} jobs a week</td></tr>
<tr><td>Shop</td><td>${rs(MONTHLY.shop)} introductory, later ${rs(SHOP_PRICE_AFTER_INTRO)}</td><td>${rs(WALLET.shop)} per customer sent</td><td>${FREE.shopReferralsPerWeek} customers a week</td></tr>
<tr><td>Broker</td><td>${rs(MONTHLY.broker)}</td><td>${rs(WALLET.broker)} per lead you open</td><td>${FREE.brokerListings} live listings</td></tr>
<tr><td>House owner</td><td colspan="2">${rs(LISTING_FEE)} once per listing, live for ${LISTING_DAYS} days</td><td>—</td></tr></table>
<ul><li>Wallet: top up at least ${rs(WALLET.minTopUp)}. Nothing is taken for an alert you ignore. The balance never expires.</li>
<li>The introductory price is kept for ${PRICE_LOCK_MONTHS} months.</li>
<li>Members who joined before the notice keep ${EARLY_DISCOUNT_PCT}% off for good. ${DEFAULT}</li>
<li>GST: whether prices include GST is ${missing('lawyer / accountant to confirm')}.</li>
<li>Payments are handled by a payment company; we never see card or UPI details. Plans do not renew by themselves.</li></ul>
<p>See <a href="/refunds">Cancellation &amp; refunds</a>.</p>`);

const privacy = () => layout('/privacy', 'Privacy policy', `
<p>This policy explains what ${who()} ("we") keeps about you when you use ${esc(config.agentName)} on WhatsApp, why, for how long,
and your rights under India's Digital Personal Data Protection Act, 2023. You see a short version in the chat before anything else. Until you tap "I agree" we keep only your number and messages,
deleted after ${RETENTION.unconsentedDays} days if you never answer.</p>
<h2>What we keep</h2>
<ul><li>Everyone: your phone number, your messages and voice notes (also what you write to our support team), and any location you share.</li>
<li>Members (workers, shops, brokers, house owners): also your name, year of birth, ID photo and selfie, your trade or shop details, and listings and photos you send. Workers and shops: customers see your name, profile photo, stars, number of jobs, years of experience and the line about what you do best.</li>
<li>Job seekers: also the jobs you want, your experience and the line about you. Approved companies looking for those jobs nearby see your name, photo, jobs, experience and area (never your exact place); your phone number goes to a company only when you say yes to it, and you are told each time your profile is sent to a new company.</li>
<li>Companies that hire: also the company name, the company certificates you send (kept privately, seen only by our team) and the office location.</li>
<li>Ratings and reports about members, and the member's score.</li>
<li>Payments by members: amount, date, what it was for, and wallet balance. Card and UPI details stay with the payment company.</li>
<li>We never store your Aadhaar number.</li></ul>
<h2>Why</h2>
<p>Only to connect you with ID-verified people near you, keep the service safe, and run member billing. We never sell your data and show no advertising.</p>
<h2>Who sees it</h2>
<ul><li>Before a match, others see only your area.</li>
<li>After a match, your name, number and location are shared with the other side of that match only.</li>
<li>Our admins, who must sign in, and every time they open a person's details it is recorded.</li>
<li>Service providers who run it for us: WhatsApp (Meta) to carry messages, the payment company for payments, our hosting provider, and — once it is switched on — an AI service (Anthropic) that helps understand messages and, for workers and shops who are joining, helps check the ID photo, selfie, shop photo and profile photo, and a speech service (Microsoft Azure) that turns voice notes into text and our replies into speech.</li>
<li>Where the law requires it.</li></ul>
<h2>Checking ID</h2>
<p>Members send a photo of an ID document and a selfie; one of our admins compares them and approves or rejects. For workers and shops,
an AI service may look at the photos first and approve an application when every check is passed. We say so in the chat before you send it, and you can type PERSON there to
have only a person check it. The AI never rejects anyone: a doubt always goes to one of our admins. Once identity checking
through DigiLocker is switched on, you will give that permission inside DigiLocker itself. ID and selfie photos are deleted
${RETENTION.idPhotosAfterDecisionDays} days after the decision; only the result is kept.</p>
<h2>How long we keep it</h2>
<table><tr><td>People who never answered the consent message</td><td>${RETENTION.unconsentedDays} days</td></tr>
<tr><td>ID and selfie photos, and the proof a worker sends for a second kind of work, after the decision</td><td>${RETENTION.idPhotosAfterDecisionDays} days</td></tr>
<tr><td>Registrations started but not finished</td><td>${RETENTION.draftRegistrationDays} days</td></tr>
<tr><td>Rejected applications, after the decision</td><td>${RETENTION.rejectedApplicationDays} days</td></tr>
<tr><td>Chat messages and voice notes</td><td>${RETENTION.messagesDays} days</td></tr>
<tr><td>Closed or expired property listings, with photos</td><td>${RETENTION.endedListingsDays} days</td></tr>
<tr><td>Everything about a person with no message for</td><td>${RETENTION.inactiveContactDays} days (not automatic for members with wallet money: a person decides)</td></tr>
<tr><td>Payment records</td><td>as tax law requires, without your name or number</td></tr></table>
<p>If a paused member deletes their data, a coded record (not the phone number) keeps the number from rejoining until the pause would have ended.</p>
<h2>Your rights</h2>
<ul><li><b>Delete:</b> send <b>DELETE MY DATA</b> on WhatsApp at any time. It really deletes, and your name is also removed from other people's chats about you.</li>
<li><b>See, correct, complain, or name someone to act for you:</b> send <b>GRIEVANCE</b> on WhatsApp or write to our grievance officer: ${grievance()}.</li>
<li>If you are not satisfied, you can complain to the Data Protection Board of India.</li></ul>
<h2>Age</h2><p>The service is for people aged ${MIN_AGE} and over. Tapping "I agree" confirms it.</p>
<h2>Security and storage</h2><p>Admin access needs a named sign-in; ID photos are kept in a private store opened only through a logged admin page.
Where the data is hosted: ${missing('set at hosting')}.</p>
<h2>This website</h2><p>These pages use no cookies, no trackers and no forms.</p>
<h2>Changes</h2><p>When this policy changes in a way that matters, the agent asks for your agreement again in the chat.</p>`);

const terms = () => layout('/terms', 'Terms of use', `
<p>These terms are between you and ${who()} for the ${esc(config.agentName)} WhatsApp service. By tapping "I agree" you accept them and our <a href="/privacy">privacy policy</a>.</p>
<h2>What we are</h2>
<p>We connect households with independent workers, shops, brokers and house owners. We are not their employer, agent or contractor,
and we do not set or collect their charges for work. Agree the price and the work with them directly. "${BADGE}" means their ID was checked; it is not a guarantee of their work or conduct.</p>
<h2>Who can use it</h2><p>People aged ${MIN_AGE} or over, with their own WhatsApp number. Members must give true details and their own ID.</p>
<h2>Customers</h2><ul><li>Free, always.</li><li>Be honest in ratings and reports; false reports can be removed.</li>
<li>Never pay a member an "advance" through the chat: report it.</li></ul>
<h2>Members</h2><ul><li>Answer only requests you can really take; tapping "Available" for an item you do not have costs score points.</li>
<li>Your score comes from ratings, reliability and reports. Serious or repeated problems lead to warnings, strikes and a pause; you can appeal, and a person reviews it.</li>
<li>Paid plans: see <a href="/pricing">Pricing</a>. Nothing is charged without ${NOTICE_DAYS} days' notice.</li></ul>
<h2>Not allowed</h2><p>Fake IDs or listings, harassment, asking for advance money, contacting people for anything other than the matched request, or using the service for anything illegal.</p>
<h2>Our responsibility</h2><p>We try to keep the service running and honest but cannot promise it is always available, or that a worker, shop or house will be found.
Liability limits and the courts that decide disputes: ${missing('lawyer to set')}.</p>
<h2>Ending</h2><p>You can stop any time and send DELETE MY DATA. We may pause or remove members who break these terms, with a way to appeal.</p>
<h2>Changes</h2><p>Important changes are sent in the chat first; price changes always come with ${NOTICE_DAYS} days' notice.</p>
<h2>Contact</h2><p>See <a href="/contact">Contact</a>.</p>`);

const refunds = () => layout('/refunds', 'Cancellation & refunds', `
<p><b>Customers never pay</b>, so there is nothing to cancel or refund. This page is for members.</p>
<h2>Monthly plans</h2><ul><li>Each payment covers ${MEMBERSHIP_DAYS} days. Plans do not renew by themselves: to cancel, simply do not pay again.</li>
<li>Days already paid for are not refunded when you stop early. ${DEFAULT}</li></ul>
<h2>Wallet</h2><ul><li>The balance never expires.</li>
<li>Unused balance is refunded on request: send <b>GRIEVANCE</b> on WhatsApp <b>before</b> sending DELETE MY DATA (deleting closes the wallet). ${DEFAULT}</li></ul>
<h2>House owner listing fee</h2><ul><li>${rs(LISTING_FEE)} per listing, live for ${LISTING_DAYS} days. Once live it is not refunded. If you paid and the listing never went live, it is refunded in full. ${DEFAULT}</li></ul>
<h2>Wrong or double payments</h2><p>Refunded in full.</p>
<h2>How refunds are paid</h2><p>To the same card, UPI or account you paid from, within 7 working days of approval. ${DEFAULT}</p>
<h2>Ask for a refund</h2><p>Send <b>GRIEVANCE</b> on WhatsApp or write to ${grievance()}.</p>`);

const shipping = () => layout('/shipping', 'Shipping & delivery', `
<p>${esc(config.agentName)} is a service delivered on WhatsApp. <b>Nothing physical is shipped.</b></p>
<ul><li>A monthly plan, wallet top-up or listing fee takes effect as soon as the payment company confirms the payment, usually within minutes, and the agent confirms it in the chat.</li>
<li>If it has not appeared within 24 hours, send <b>GRIEVANCE</b> on WhatsApp.</li></ul>`);

const contact = () => layout('/contact', 'Contact', `
<table><tr><th>Business name</th><td>${who()}</td></tr>
<tr><th>Address</th><td>${val(config.company.address, 'COMPANY_ADDRESS')}</td></tr>
<tr><th>Email</th><td>${config.company.email ? `<a href="mailto:${esc(config.company.email)}">${esc(config.company.email)}</a>` : missing('CONTACT_EMAIL')}</td></tr>
<tr><th>Phone</th><td>${val(config.company.phone, 'CONTACT_PHONE')}</td></tr>
<tr><th>WhatsApp agent</th><td>${whatsapp()}</td></tr>
<tr><th>Grievance officer</th><td>${grievance()}</td></tr></table>
<p>Complaints about your data, a member, or a payment: send <b>GRIEVANCE</b> on WhatsApp, or write to the grievance officer.</p>`);

// Tamil policy and terms (linked from the Tamil consent notice). PLACEHOLDER: no lawyer-reviewed Tamil text exists
// yet, so this page says so and points to the English pages instead of carrying an unchecked translation.
const privacyTa = () => layout('/privacy/ta', 'தனியுரிமைக் கொள்கை மற்றும் விதிமுறைகள்', `
<p class="missing"><b>தமிழ் பதிப்பு தயாராகிக்கொண்டிருக்கிறது.</b> The Tamil version of the privacy policy and terms is not ready yet (placeholder).</p>
<p>முழு தனியுரிமைக் கொள்கையும் விதிமுறைகளும் இப்போது ஆங்கிலத்தில் மட்டுமே உள்ளன:</p>
<ul><li><a href="/privacy">Privacy policy (English)</a></li><li><a href="/terms">Terms of use (English)</a></li></ul>
<p>கேள்விகள் அல்லது புகார்கள்: WhatsApp-இல் <b>GRIEVANCE</b> அனுப்பவும், அல்லது குறைதீர்ப்பு அதிகாரி: ${grievance()}.</p>`, 'ta');

const PAGES: Record<string, () => string> = { '/': home, '/pricing': pricing, '/privacy': privacy, '/privacy/ta': privacyTa, '/terms': terms, '/refunds': refunds, '/shipping': shipping, '/contact': contact };

export function websiteRouter(): Router {
  const r = express.Router();
  for (const [path, render] of Object.entries(PAGES)) {
    r.get(path, (_req, res) => {
      res.set({
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      });
      res.type('html').send(render());
    });
  }
  return r;
}
