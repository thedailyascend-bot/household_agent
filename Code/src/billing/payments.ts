// Payments. Today: a SIMULATED checkout on the local dashboard port that follows Razorpay's test-mode
// flow (order -> attempt -> payment id + signature -> server verifies -> captured), clearly labelled as a
// test and not styled as Razorpay. No real money and no real keys. The real Razorpay client plugs in at
// createPayment (create the order) and at the verify step, once test keys are checked against their docs.
// Payments are credited exactly once (provider payment id is unique), and only after the signature checks.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import express, { type Router } from 'express';
import { audit } from '../audit.js';
import { background } from '../background.js';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { enqueue } from '../jobs/queue.js';
import { LISTING_DAYS } from '../property/listings.js';
import { ledger, monthlyPrice, priceLockUntil } from './billing.js';
import { MEMBERSHIP_DAYS } from './rules.js';
import { createLink, fetchLink, razorpayOn, webhookSignatureOk } from './razorpay.js';

const DAY = 86400_000;
export type Purpose = 'topup' | 'membership' | 'listing';
type PaidHandler = (p: { purpose: Purpose; memberId: number | null; amount: number; listingId: number | null }) => Promise<void>;
let onPaid: PaidHandler = async () => {};
/** The chat side tells the member (and sends the listing sheet) once a payment is credited. */
export function setOnPaid(h: PaidHandler): void { onPaid = h; }

/** Refuses live keys: no real money may move in the demo. */
function assertTestMode(): void {
  if (config.razorpay.keyId && !config.razorpay.keyId.startsWith('rzp_test_')) throw new Error('Live payment keys are refused: only test mode is allowed in this build');
}

export async function createPayment(memberId: number, purpose: Purpose, amount: number, listingId?: number): Promise<{ ref: string; url: string }> {
  assertTestMode();
  if (!Number.isInteger(amount) || amount <= 0) throw new Error('Payment amount must be whole rupees');
  const db = await getDb();
  const m = (await db.query<{ ref: string }>('select ref from members where id = $1', [memberId])).rows[0];
  if (!m) throw new Error('Payments are for members only (customers are never charged)');
  const ref = `pay_${randomUUID().slice(0, 12)}`;
  // Razorpay test keys set: a real Payment Link (rzp.io/...). If Razorpay refuses (e.g. the test-mode limit),
  // the member still gets the simulated checkout and the reason is kept in the payment's timeline.
  let linkError = '';
  if (razorpayOn()) {
    try {
      const link = await createLink({ ref, amount, description: `${WHAT[purpose]} · ${config.agentName}`, notes: { member_ref: m.ref, purpose },
        callbackUrl: `http://localhost:${config.port}/pay/rzp/return` });
      const row = (await db.query<{ id: number }>(
        `insert into payments (ref, member_id, member_ref, purpose, amount, listing_id, provider, provider_link_id, checkout_url, created_at)
         values ($1, $2, $3, $4, $5, $6, 'razorpay', $7, $8, $9) returning id`,
        [ref, memberId, m.ref, purpose, amount, listingId ?? null, link.id, link.short_url, clock.now()])).rows[0];
      await event(Number(row.id), 'link.created', { payment_link_id: link.id, short_url: link.short_url, amount: amount * 100, currency: 'INR' });
      await audit({ actor: m.ref, action: 'payment.created', subjectRef: ref, data: { purpose, amount, provider: 'razorpay' } });
      return { ref, url: link.short_url };
    } catch (e) {
      linkError = (e as Error).message;
      console.warn(`Razorpay link not created for ${ref}: ${linkError}. Using the simulated checkout.`);
    }
  }
  const orderId = `order_${rid()}`; // Razorpay-shaped order id
  const row = (await db.query<{ id: number }>(
    `insert into payments (ref, member_id, member_ref, purpose, amount, listing_id, provider, order_id, created_at) values ($1, $2, $3, $4, $5, $6, 'test', $7, $8) returning id`,
    [ref, memberId, m.ref, purpose, amount, listingId ?? null, orderId, clock.now()])).rows[0];
  await event(Number(row.id), 'order.created', { order_id: orderId, amount: amount * 100, currency: 'INR', ...(linkError ? { razorpay_error: linkError } : {}) });
  await audit({ actor: m.ref, action: 'payment.created', subjectRef: ref, data: { purpose, amount } });
  return { ref, url: `http://localhost:${config.port}/pay/test/${ref}` };
}

/** Credits a payment once. Safe to call again with the same provider payment id. */
export async function markPaid(ref: string, providerPaymentId: string): Promise<boolean> {
  const db = await getDb();
  const now = clock.now();
  const p = await db.transaction(async (tx) => {
    const pay = (await tx.query<any>(
      `update payments set status = 'paid', paid_at = $3, provider_payment_id = $2 where ref = $1 and status = 'created'
       and not exists (select 1 from payments x where x.provider_payment_id = $2) returning *`, [ref, providerPaymentId, now])).rows[0];
    if (!pay) return null;
    const m = pay.member_id ? (await tx.query<{ id: number; ref: string }>('select id, ref from members where id = $1', [pay.member_id])).rows[0] : undefined;
    if (pay.purpose === 'topup' && m) await ledger(tx, m, 'topup', Number(pay.amount), null, Number(pay.id));
    if (pay.purpose === 'membership' && m) {
      const price = await monthlyPrice(tx, m.id);
      await tx.query(
        `insert into memberships (member_id, price, price_locked_until, early_member, paid_until, updated_at) values ($1, $2, $3, $4, $5, $6)
         on conflict (member_id) do update set paid_until = greatest(coalesce(memberships.paid_until, $6), $6) + interval '${MEMBERSHIP_DAYS} days', updated_at = $6`,
        [m.id, price.price, price.locked ? null : priceLockUntil(), price.early, new Date(now.getTime() + MEMBERSHIP_DAYS * DAY), now]);
    }
    if (pay.purpose === 'listing' && pay.listing_id) {
      const expires = new Date(now.getTime() + LISTING_DAYS * DAY);
      const l = (await tx.query<{ ref: string }>(
        `update listings set status = 'active', published_at = $2, expires_at = $3, updated_at = $2 where id = $1 and status = 'awaiting_payment' returning ref`,
        [pay.listing_id, now, expires])).rows[0];
      if (l) await enqueue({ type: 'listing.expire', key: `listing:${l.ref}:expire`, runAt: expires, payload: { listingId: Number(pay.listing_id) } }, tx);
    }
    await audit({ actor: 'system', action: 'payment.paid', subjectRef: pay.ref, data: { purpose: pay.purpose, amount: Number(pay.amount) } }, tx);
    return pay;
  });
  if (!p) return false;
  await onPaid({ purpose: p.purpose, memberId: p.member_id ? Number(p.member_id) : null, amount: Number(p.amount), listingId: p.listing_id ? Number(p.listing_id) : null });
  return true;
}

// ---------------------------------------------------------------- simulated checkout
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
/** 14 random letters/digits, the length Razorpay uses after "order_" / "pay_". */
function rid(): string { return [...randomBytes(14)].map((b) => ALNUM[b % ALNUM.length]).join(''); }
const SIM_SECRET = () => config.razorpay.keySecret || 'sim_test_secret_local_only';
/** Razorpay's checkout signature: HMAC-SHA256 of "order_id|payment_id" with the key secret. */
const sign = (orderId: string, paymentId: string) => createHmac('sha256', SIM_SECRET()).update(`${orderId}|${paymentId}`).digest('hex');
function verify(orderId: string, paymentId: string, signature: string): boolean {
  const want = Buffer.from(sign(orderId, paymentId)), got = Buffer.from(signature);
  return want.length === got.length && timingSafeEqual(want, got);
}
async function event(paymentId: number, name: string, data: Record<string, unknown> = {}): Promise<void> {
  const db = await getDb();
  await db.query('insert into payment_events (payment_id, event, data, created_at) values ($1, $2, $3, $4)', [paymentId, name, JSON.stringify(data), clock.now()]);
}

const METHODS = ['upi', 'card', 'netbanking', 'wallet'] as const;
type Method = (typeof METHODS)[number];
/** Masks what the payer typed: never store a full card number. */
function mask(method: Method, detail: string): string {
  const d = String(detail ?? '').trim().slice(0, 60);
  if (method === 'card') { const n = d.replace(/\D/g, ''); return n.length >= 4 ? `•••• ${n.slice(-4)}` : 'card'; }
  return d || method;
}

/** One attempt from the checkout page. Failure keeps the payment open so they can retry. */
export async function attempt(ref: string, method: Method, detail: string, outcome: 'success' | 'failure', reason?: string):
  Promise<{ ok: true; paymentId: string; orderId: string; signature: string } | { ok: false; error: string }> {
  assertTestMode();
  if (!METHODS.includes(method)) return { ok: false, error: 'Unknown payment method.' };
  const db = await getDb();
  const p = (await db.query<any>('select id, order_id, amount, status from payments where ref = $1', [ref])).rows[0];
  if (!p) return { ok: false, error: 'No such payment.' };
  if (p.status !== 'created') return { ok: false, error: `This payment is already ${p.status}.` };
  const shown = mask(method, detail);
  await db.query('update payments set attempts = attempts + 1, method = $2, method_detail = $3 where id = $1', [p.id, method, shown]);
  if (outcome === 'failure') {
    const error = reason || 'The bank declined the payment.';
    await db.query('update payments set last_error = $2 where id = $1', [p.id, error]);
    await event(Number(p.id), 'payment.failed', { method, detail: shown, error_description: error });
    return { ok: false, error };
  }
  // What Razorpay's checkout hands back on success, then the server-side check before crediting.
  const paymentId = `pay_${rid()}`;
  const signature = sign(p.order_id, paymentId);
  await event(Number(p.id), 'payment.authorized', { payment_id: paymentId, method, detail: shown, amount: Number(p.amount) * 100 });
  if (!verify(p.order_id, paymentId, signature)) return { ok: false, error: 'Signature check failed. Nothing was credited.' };
  await event(Number(p.id), 'payment.captured', { payment_id: paymentId, signature_verified: true });
  const credited = await markPaid(ref, paymentId);
  if (credited) await event(Number(p.id), 'order.paid', { order_id: p.order_id, payment_id: paymentId });
  return { ok: true, paymentId, orderId: p.order_id, signature };
}

// ---------------------------------------------------------------- Razorpay (test mode) confirmation
/**
 * Asks Razorpay whether a link is paid and credits it once. The only path that credits a Razorpay payment
 * (the browser redirect and the webhook both call this), so a forged redirect or webhook cannot credit anything.
 */
export async function syncRazorpay(ref: string, via: string): Promise<'paid' | 'pending' | 'closed' | 'unknown'> {
  const db = await getDb();
  const p = (await db.query<any>("select id, amount, status, provider_link_id from payments where ref = $1 and provider = 'razorpay'", [ref])).rows[0];
  if (!p) return 'unknown';
  if (p.status === 'paid') return 'paid';
  const link = await fetchLink(p.provider_link_id);
  if (link.status === 'paid' && link.amount_paid >= Number(p.amount) * 100) {
    const pay = (link.payments ?? []).find((x) => x.status === 'captured') ?? link.payments?.[0];
    if (!pay) return 'pending';
    await db.query('update payments set method = $2, method_detail = $3, attempts = attempts + 1 where id = $1', [p.id, pay.method, 'Razorpay test mode']);
    await event(Number(p.id), 'payment.captured', { payment_id: pay.payment_id, method: pay.method, confirmed_by: `Razorpay API (${via})` });
    if (await markPaid(ref, pay.payment_id)) await event(Number(p.id), 'order.paid', { payment_link_id: p.provider_link_id, payment_id: pay.payment_id });
    return 'paid';
  }
  if (link.status === 'expired' || link.status === 'cancelled') {
    await db.query("update payments set status = 'cancelled', last_error = $2 where id = $1 and status = 'created'", [p.id, `Link ${link.status}`]);
    await event(Number(p.id), `link.${link.status}`, {});
    return 'closed';
  }
  return 'pending';
}

/** Checks open Razorpay links every 30 s, so a payment made on a phone is credited even without a webhook. */
let poller: NodeJS.Timeout | undefined;
export function startRazorpayPoller(): void {
  if (poller || !razorpayOn()) return;
  poller = setInterval(() => { checkOpenRazorpayLinks().catch(() => { /* next tick */ }); }, 30_000);
  poller.unref();
}

/** One pass over open Razorpay links (the poller locally; /cron/tick on Vercel, where there are no timers). */
export async function checkOpenRazorpayLinks(): Promise<void> {
  if (!razorpayOn()) return;
  const db = await getDb();
  const open = (await db.query<{ ref: string }>(
    "select ref from payments where provider = 'razorpay' and status = 'created' and created_at > now() - interval '7 days' order by id desc limit 25")).rows;
  for (const r of open) await syncRazorpay(r.ref, 'status check').catch((e) => console.warn(`Razorpay check ${r.ref}: ${(e as Error).message}`));
}
export function stopRazorpayPoller(): void { if (poller) clearInterval(poller); poller = undefined; }

/** Razorpay's webhook (on the tunnelled webhook port). Signature first, then the API check credits it. */
export function razorpayWebhookRouter(): Router {
  const r = express.Router();
  r.post('/razorpay/webhook', express.raw({ type: '*/*', limit: '100kb' }), async (req, res) => {
    if (!webhookSignatureOk(req.body as Buffer, req.get('x-razorpay-signature'))) { res.sendStatus(400); return; }
    res.sendStatus(200); // acknowledge fast; Razorpay retries on errors
    const eventId = req.get('x-razorpay-event-id') ?? null;
    background((async () => {
      try {
        const body = JSON.parse((req.body as Buffer).toString('utf8'));
        const link = body?.payload?.payment_link?.entity;
        if (!link?.id || !String(body.event ?? '').startsWith('payment_link.')) return;
        const db = await getDb();
        const p = (await db.query<{ id: number; ref: string }>('select id, ref from payments where provider_link_id = $1', [link.id])).rows[0];
        if (!p) return;
        await event(Number(p.id), 'webhook.received', { event: body.event, event_id: eventId });
        await syncRazorpay(p.ref, 'webhook');
      } catch (e) { console.warn(`Razorpay webhook: ${(e as Error).message}`); }
    })(), 'Razorpay webhook');
  });
  return r;
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const WHAT: Record<Purpose, string> = { topup: 'Wallet top-up', membership: 'Monthly membership', listing: 'Property listing · 60 days' };

/** The simulated checkout: local port only (never tunnelled), credits only through a verified attempt. */
export function paymentsRouter(): Router {
  const r = express.Router();
  // After paying on Razorpay's page the payer's browser comes back here. We do not trust the query string:
  // the server asks Razorpay itself, then shows the result.
  r.get('/pay/rzp/return', async (req, res) => {
    const linkId = String(req.query.razorpay_payment_link_id ?? '');
    const db = await getDb();
    const p = (await db.query<any>('select ref, amount, purpose from payments where provider_link_id = $1', [linkId])).rows[0];
    if (!p) { res.status(404).send(resultPage(false, 'We could not find this payment.')); return; }
    try {
      const st = await syncRazorpay(p.ref, 'return to site');
      res.send(st === 'paid' ? resultPage(true, `₹${Number(p.amount).toLocaleString('en-IN')} paid. You can go back to WhatsApp now.`, String(req.query.razorpay_payment_id ?? ''))
        : resultPage(false, st === 'closed' ? 'This payment link has expired.' : 'Razorpay has not confirmed this payment yet. If you paid, it will show here within a minute.'));
    } catch (e) {
      res.status(502).send(resultPage(false, `Could not reach Razorpay: ${(e as Error).message}`));
    }
  });
  r.get('/pay/test/:ref', async (req, res) => {
    const db = await getDb();
    const rz = (await db.query<{ checkout_url: string }>("select checkout_url from payments where ref = $1 and provider = 'razorpay'", [req.params.ref])).rows[0];
    if (rz?.checkout_url) { res.redirect(rz.checkout_url); return; } // a real Razorpay link: open Razorpay's page
    const p = (await db.query<any>(
      `select p.ref, p.purpose, p.amount, p.status, p.order_id, p.provider_payment_id, p.method, p.method_detail, p.paid_at,
              coalesce(m.business_name, m.full_name) as payer, m.phone
       from payments p left join members m on m.id = p.member_id where p.ref = $1`, [req.params.ref])).rows[0];
    if (!p) { res.status(404).send(checkoutPage(null)); return; }
    res.send(checkoutPage({ ...p, what: WHAT[p.purpose as Purpose], merchant: config.agentName || 'Brand Name' }));
  });
  r.post('/pay/test/:ref/attempt', express.json({ limit: '4kb' }), async (req, res) => {
    try {
      const b = req.body ?? {};
      const out = await attempt(req.params.ref, b.method, String(b.detail ?? ''), b.outcome === 'success' ? 'success' : 'failure', b.reason ? String(b.reason).slice(0, 120) : undefined);
      res.status(out.ok ? 200 : 402).json(out);
    } catch (e: any) {
      res.status(400).json({ ok: false, error: e.message });
    }
  });
  return r;
}

function resultPage(ok: boolean, text: string, paymentId = ''): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${ok ? 'Payment successful' : 'Payment'}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f5f5f7;font:15px/22px -apple-system,"Segoe UI",system-ui,sans-serif;color:#1d1d1f}
.c{background:#fff;border-radius:18px;padding:36px 32px;max-width:420px;text-align:center;box-shadow:0 10px 40px rgba(0,0,0,.08)}
.i{width:60px;height:60px;border-radius:50%;margin:0 auto 14px;display:grid;place-items:center;color:#fff;font-size:30px;background:${ok ? '#30a14e' : '#ff9500'}}
h1{font-size:21px;margin:0 0 6px}p{color:#6e6e73;margin:0}code{display:block;margin-top:14px;font:12px ui-monospace,Consolas,monospace;color:#6e6e73}small{display:block;margin-top:16px;color:#86868b;font-size:12px}</style></head>
<body><div class="c"><div class="i">${ok ? '✓' : '!'}</div><h1>${ok ? 'Payment successful' : 'Not confirmed yet'}</h1><p>${esc(text)}</p>${paymentId ? `<code>${esc(paymentId)}</code>` : ''}<small>Razorpay test mode. No real money moves.</small></div></body></html>`;
}

function checkoutPage(p: any): string {
  const data = p ? JSON.stringify({ ref: p.ref, amount: Number(p.amount), status: p.status, order: p.order_id, paymentId: p.provider_payment_id, method: p.method, detail: p.method_detail })
    .replace(/</g, '\\u003c') : 'null';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Test checkout${p ? ` · ₹${p.amount}` : ''}</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:#1d1d1f;font:14px/20px -apple-system,"Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;color:#1d1d1f;-webkit-font-smoothing:antialiased}
.box{width:760px;max-width:100%;background:#fff;border-radius:18px;overflow:hidden;box-shadow:0 30px 80px rgba(0,0,0,.4);display:grid;grid-template-columns:260px 1fr;min-height:470px;animation:in .3s cubic-bezier(.2,.8,.2,1)}
@keyframes in{from{opacity:0;transform:translateY(12px) scale(.98)}}
.side{background:#f5f5f7;padding:22px 20px;display:flex;flex-direction:column;gap:14px;border-right:1px solid #e5e5ea}
.merchant{display:flex;align-items:center;gap:10px}.logo{width:36px;height:36px;border-radius:9px;border:1px dashed #b0b0b5;display:grid;place-items:center;font:600 9px/1 inherit;color:#6e6e73}
.merchant b{display:block;font-size:14px}.merchant small{color:#6e6e73;font-size:12px}
.amt{font:600 30px/36px -apple-system,"Segoe UI Variable Display","Segoe UI",sans-serif;letter-spacing:-.02em}
.what{color:#6e6e73;font-size:13px;margin-top:-10px}
.test{display:inline-flex;align-items:center;gap:6px;align-self:flex-start;font-size:11px;font-weight:700;letter-spacing:.06em;color:#9a5b00;background:#fff1d6;border-radius:6px;padding:3px 8px}
.kv{font-size:12px;color:#6e6e73;display:grid;gap:4px;margin-top:auto}.kv code{font:11.5px ui-monospace,Consolas,monospace;color:#3a3a3c}
.main{padding:22px 24px;display:flex;flex-direction:column;min-width:0}
h2{margin:0 0 14px;font-size:17px}
.methods{display:grid;gap:8px}
.m{display:flex;align-items:center;gap:12px;width:100%;text-align:left;padding:12px 14px;border:1px solid #e5e5ea;border-radius:12px;background:#fff;font:inherit;cursor:pointer;transition:border-color .15s,background .15s,transform .1s}
.m:hover{border-color:#0071e3;background:#f7faff}.m:active{transform:scale(.99)}.m b{display:block}.m small{color:#6e6e73;font-size:12px}
.ico{width:34px;height:34px;border-radius:9px;background:#f0f0f3;display:grid;place-items:center;font-size:16px;flex:none}
.back{border:0;background:none;color:#0066cc;font:inherit;cursor:pointer;padding:0;margin-bottom:10px;align-self:flex-start}
label{display:grid;gap:6px;font-size:13px;font-weight:500;margin-bottom:12px}
input,select{font:inherit;height:40px;border:1px solid #d2d2d7;border-radius:10px;padding:0 12px;width:100%;background:#fff}
input:focus,select:focus{outline:none;border-color:#0071e3;box-shadow:0 0 0 3px rgba(0,113,227,.15)}
.row{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.hint{font-size:12px;color:#6e6e73;background:#f5f5f7;border-radius:10px;padding:8px 10px;margin-bottom:12px}.hint code{font:12px ui-monospace,Consolas,monospace;color:#1d1d1f}
.pay{height:44px;border:0;border-radius:12px;background:#0071e3;color:#fff;font:600 15px/1 inherit;font-family:inherit;cursor:pointer;margin-top:auto;display:flex;align-items:center;justify-content:center;gap:8px;transition:background .15s}
.pay:hover{background:#0077ed}.pay:disabled{background:#9ec3ee;cursor:default}
.err{background:#fff0f0;color:#c4261d;border-radius:10px;padding:9px 12px;font-size:13px;margin-bottom:12px;animation:shake .35s}
@keyframes shake{25%{transform:translateX(-4px)}75%{transform:translateX(4px)}}
.bank{border:1px solid #e5e5ea;border-radius:14px;padding:18px;display:grid;gap:10px;text-align:center}
.bank .two{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.ok,.no{height:42px;border-radius:10px;border:0;font:600 14px/1 inherit;font-family:inherit;cursor:pointer}.ok{background:#30a14e;color:#fff}.no{background:#fff0f0;color:#c4261d}
.qr{width:150px;height:150px;margin:4px auto 8px;display:block;border-radius:8px;border:1px solid #e5e5ea;padding:8px}
.spin{width:18px;height:18px;border-radius:50%;border:2.5px solid rgba(255,255,255,.35);border-top-color:#fff;animation:r .7s linear infinite}@keyframes r{to{transform:rotate(360deg)}}
.wait{display:grid;place-items:center;gap:10px;margin:auto;text-align:center;color:#6e6e73}.wait .spin{width:34px;height:34px;border-color:#e5e5ea;border-top-color:#0071e3}
.done{margin:auto;text-align:center;display:grid;gap:8px;justify-items:center}
.tick{width:64px;height:64px;border-radius:50%;background:#30a14e;display:grid;place-items:center;animation:pop .45s cubic-bezier(.34,1.56,.64,1)}@keyframes pop{from{transform:scale(.3);opacity:0}}
.tick svg{width:32px;height:32px;fill:none;stroke:#fff;stroke-width:3;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:40;stroke-dashoffset:40;animation:d .4s .25s forwards}@keyframes d{to{stroke-dashoffset:0}}
.done h2{margin:6px 0 0;font-size:20px}.ids{font:12px ui-monospace,Consolas,monospace;color:#6e6e73;background:#f5f5f7;border-radius:10px;padding:8px 12px;text-align:left;line-height:18px}
.foot{font-size:11.5px;color:#86868b;margin-top:14px;text-align:center}
@media(max-width:700px){.box{grid-template-columns:1fr}.side{border-right:0;border-bottom:1px solid #e5e5ea}.kv{display:none}}
</style></head><body>
${p ? `<div class="box"><aside class="side">
  <div class="merchant"><span class="logo">Logo</span><span><b>${esc(p.merchant)}</b><small>${esc(p.payer ?? 'Member')}</small></span></div>
  <span class="test">● TEST MODE</span>
  <div class="amt">₹${Number(p.amount).toLocaleString('en-IN')}</div>
  <div class="what">${esc(p.what)}</div>
  <div class="kv"><span>Order</span><code>${esc(p.order_id ?? '–')}</code><span>Reference</span><code>${esc(p.ref)}</code></div>
</aside><main class="main" id="main"></main></div>` : '<div class="box" style="display:block;padding:40px;text-align:center"><h2>No such payment</h2><p>The link may be old or mistyped.</p></div>'}
<script>
const P = ${data};
const main = document.getElementById('main');
const h = (html) => { main.innerHTML = html; };
const foot = '<p class="foot">Simulated checkout that follows Razorpay test mode. No real money moves.</p>';
let lastError = '';
function home() {
  h(\`<h2>Choose how to pay</h2>\${lastError ? \`<div class="err">Payment failed: \${lastError} Try again or pick another way.</div>\` : ''}
  <div class="methods">
    <button class="m" data-m="upi"><span class="ico">⚡</span><span><b>UPI</b><small>Google Pay, PhonePe, Paytm or any UPI app</small></span></button>
    <button class="m" data-m="card"><span class="ico">💳</span><span><b>Card</b><small>Debit or credit card</small></span></button>
    <button class="m" data-m="netbanking"><span class="ico">🏦</span><span><b>Netbanking</b><small>All major banks</small></span></button>
    <button class="m" data-m="wallet"><span class="ico">👛</span><span><b>Wallet</b><small>Paytm, Amazon Pay, Mobikwik</small></span></button>
  </div>\${foot}\`);
  main.querySelectorAll('.m').forEach((b) => b.onclick = () => ({ upi, card, netbanking: () => bank('netbanking'), wallet: () => bank('wallet') })[b.dataset.m]());
}
function upi() {
  h(\`<button class="back">‹ All methods</button><h2>Pay with UPI</h2>
  <label>UPI ID<input id="vpa" placeholder="name@bank" autocomplete="off" value="success@razorpay"></label>
  <div class="hint">Test IDs: <code>success@razorpay</code> pays, <code>failure@razorpay</code> fails.</div>
  <svg class="qr" viewBox="0 0 21 21" aria-label="Sample QR">\${qr()}</svg>
  <button class="pay" id="go">Pay ₹\${P.amount.toLocaleString('en-IN')}</button>\${foot}\`);
  main.querySelector('.back').onclick = home;
  main.querySelector('#go').onclick = () => {
    const v = main.querySelector('#vpa').value.trim();
    if (!/^[\\w.\\-]{2,}@[a-z]{2,}$/i.test(v)) return showErr('Enter a UPI ID like name@bank.');
    waitApp(v, () => send('upi', v, v.toLowerCase() === 'failure@razorpay' ? 'failure' : 'success', 'The payment was declined in the UPI app.'));
  };
}
function card() {
  h(\`<button class="back">‹ All methods</button><h2>Pay by card</h2>
  <label>Card number<input id="cn" inputmode="numeric" placeholder="4111 1111 1111 1111" value="4111 1111 1111 1111"></label>
  <div class="row"><label>Expiry<input id="ex" placeholder="MM / YY" value="12 / 30"></label><label>CVV<input id="cv" inputmode="numeric" placeholder="123" value="123"></label></div>
  <label>Name on card<input id="nm" placeholder="Name" value="\${'${esc(String(p?.payer ?? ''))}'}"></label>
  <div class="hint">Any test number that passes the card check works; the next screen lets you choose success or failure, like Razorpay's test bank page.</div>
  <button class="pay" id="go">Pay ₹\${P.amount.toLocaleString('en-IN')}</button>\${foot}\`);
  main.querySelector('.back').onclick = home;
  main.querySelector('#go').onclick = () => {
    const n = main.querySelector('#cn').value.replace(/\\D/g, '');
    if (!luhn(n)) return showErr('That card number is not valid.');
    if (!/^\\s*(0[1-9]|1[0-2])\\s*\\/\\s*\\d{2}\\s*$/.test(main.querySelector('#ex').value)) return showErr('Enter the expiry as MM / YY.');
    if (!/^\\d{3,4}$/.test(main.querySelector('#cv').value)) return showErr('Enter the 3 or 4 digit CVV.');
    bank('card', n);
  };
}
function bank(method, detail) {
  const names = method === 'wallet' ? ['Paytm', 'Amazon Pay', 'Mobikwik'] : ['State Bank of India', 'HDFC Bank', 'ICICI Bank', 'Axis Bank', 'Indian Bank'];
  if (method !== 'card' && !detail) {
    h(\`<button class="back">‹ All methods</button><h2>\${method === 'wallet' ? 'Choose a wallet' : 'Choose your bank'}</h2>
    <label>\${method === 'wallet' ? 'Wallet' : 'Bank'}<select id="b">\${names.map((n) => \`<option>\${n}</option>\`).join('')}</select></label>
    <button class="pay" id="go">Continue</button>\${foot}\`);
    main.querySelector('.back').onclick = home;
    main.querySelector('#go').onclick = () => bank(method, main.querySelector('#b').value);
    return;
  }
  h(\`<button class="back">‹ Cancel</button><div class="bank"><b>Test \${method === 'card' ? 'bank' : method === 'wallet' ? 'wallet' : 'bank'} page</b>
    <span style="color:#6e6e73;font-size:13px">In test mode the payer chooses what the bank does.</span>
    <div class="two"><button class="ok" id="s">Success</button><button class="no" id="f">Failure</button></div></div>\${foot}\`);
  main.querySelector('.back').onclick = home;
  main.querySelector('#s').onclick = () => send(method, detail, 'success');
  main.querySelector('#f').onclick = () => send(method, detail, 'failure', method === 'card' ? 'The card was declined by the bank.' : 'The bank did not authorise the payment.');
}
function waitApp(v, then) {
  h(\`<div class="wait"><div class="spin"></div><b style="color:#1d1d1f">Approve the request in your UPI app</b><span>Sent to \${v.replace(/[<>&]/g, '')}</span></div>\${foot}\`);
  setTimeout(then, 1600);
}
async function send(method, detail, outcome, reason) {
  h('<div class="wait"><div class="spin"></div><span>Processing…</span></div>' + foot);
  const r = await fetch(location.pathname + '/attempt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, detail, outcome, reason }) });
  const j = await r.json().catch(() => ({ ok: false, error: 'Something went wrong.' }));
  if (r.status === 401) { location.href = '/login'; return; }
  if (!j.ok) { lastError = j.error; return home(); }
  success(j.paymentId, j.orderId, j.signature);
}
function success(pid, oid, sig) {
  h(\`<div class="done"><div class="tick"><svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg></div>
    <h2>Payment successful</h2><span style="color:#6e6e73">₹\${P.amount.toLocaleString('en-IN')} paid. You can go back to WhatsApp now.</span>
    <div class="ids">payment_id&nbsp; \${pid || '–'}<br>order_id&nbsp;&nbsp;&nbsp; \${oid || P.order || '–'}\${sig ? \`<br>signature&nbsp;&nbsp; \${sig.slice(0, 20)}… ✓ verified\` : ''}</div></div>\${foot}\`);
}
function showErr(t) { const e = main.querySelector('.err') || Object.assign(document.createElement('div'), { className: 'err' }); e.textContent = t; main.querySelector('h2').after(e); }
function luhn(n) { if (n.length < 12) return false; let s = 0; for (let i = 0; i < n.length; i++) { let d = +n[n.length - 1 - i]; if (i % 2) { d *= 2; if (d > 9) d -= 9; } s += d; } return s % 10 === 0; }
function qr() { let o = ''; for (let y = 0; y < 21; y++) for (let x = 0; x < 21; x++) { const f = (x < 7 && y < 7) || (x > 13 && y < 7) || (x < 7 && y > 13); const on = f ? (x % 6 === 0 || y % 6 === 0 || (x % 6 > 1 && x % 6 < 5 && y % 6 > 1 && y % 6 < 5) || x === 20 || y === 20) : ((x * 7 + y * 13 + x * y) % 3 === 0); if (on) o += \`<rect x="\${x}" y="\${y}" width="1" height="1"/>\`; } return o; }
if (P) { if (P.status === 'paid') success(P.paymentId, P.order); else if (P.status !== 'created') h('<div class="done"><h2>This payment is ' + P.status + '</h2></div>'); else home(); }
</script></body></html>`;
}
