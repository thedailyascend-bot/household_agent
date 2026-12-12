// Razorpay Payment Links, TEST MODE ONLY. Checked against Razorpay's docs (Dec 2026):
//   create  POST https://api.razorpay.com/v1/payment_links   (HTTP Basic key_id:key_secret; amount in paise)
//   fetch   GET  https://api.razorpay.com/v1/payment_links/:id   -> status created|partially_paid|paid|expired|cancelled,
//           payments[] (captured payments: payment_id, method, amount)
//   webhook payment_link.paid; header X-Razorpay-Signature = HMAC-SHA256(raw body, webhook secret), hex
// A payment is credited only after OUR server fetches the link from Razorpay and sees it paid (the redirect
// alone is never trusted; its signature format is not spelled out in the docs we read).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';

const API = 'https://api.razorpay.com/v1/payment_links';

/** True only with a TEST key id and a secret. Live keys never switch this on. */
export function razorpayOn(): boolean {
  return config.razorpay.keyId.startsWith('rzp_test_') && !!config.razorpay.keySecret;
}

const auth = () => `Basic ${Buffer.from(`${config.razorpay.keyId}:${config.razorpay.keySecret}`).toString('base64')}`;

export interface Link {
  id: string; short_url: string; status: 'created' | 'partially_paid' | 'paid' | 'expired' | 'cancelled';
  amount: number; amount_paid: number; reference_id?: string;
  payments: { payment_id: string; method: string; amount: number; status: string; created_at: number }[] | null;
}

async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
  const r = await fetch(url, { ...init, headers: { Authorization: auth(), 'Content-Type': 'application/json', ...(init.headers ?? {}) }, signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({})) as any;
  if (!r.ok) throw new Error(j?.error?.description || `Razorpay error ${r.status}`);
  return j as T;
}

/** A Standard Payment Link. No customer details are sent: the member gets the link on WhatsApp from us. */
export function createLink(p: { ref: string; amount: number; description: string; notes: Record<string, string>; callbackUrl: string }): Promise<Link> {
  if (!razorpayOn()) throw new Error('Razorpay test keys are not set');
  return call<Link>(API, {
    method: 'POST',
    body: JSON.stringify({
      amount: p.amount * 100, currency: 'INR', accept_partial: false,
      description: p.description.slice(0, 2048), reference_id: p.ref.slice(0, 40),
      notify: { sms: false, email: false }, reminder_enable: false,
      notes: p.notes, callback_url: p.callbackUrl, callback_method: 'get',
    }),
  });
}

export function fetchLink(id: string): Promise<Link> {
  if (!/^plink_\w+$/.test(id)) throw new Error('Not a payment link id');
  return call<Link>(`${API}/${id}`);
}

/** Webhook check: HMAC-SHA256 of the raw body with the webhook secret, compared in constant time. */
export function webhookSignatureOk(rawBody: Buffer, signature: string | undefined): boolean {
  const secret = config.razorpay.webhookSecret;
  if (!secret || !signature) return false;
  const want = Buffer.from(createHmac('sha256', secret).update(rawBody).digest('hex'));
  const got = Buffer.from(signature);
  return want.length === got.length && timingSafeEqual(want, got);
}
