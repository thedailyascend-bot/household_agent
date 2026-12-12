// Billing (PDF p7, p8): built, switched OFF. Announcing a category sends every member a notice with
// their own figures; charging can start 30 days later, and each member is charged only 30 days after
// THEIR notice and only once they have earned 10x the fee. Customers are never charged.
import { api, el, fmtTime, table, tag, toast, ask, ago, detailPopup } from '../app.js';

const ROLE = { worker: 'Service workers', shop: 'Shops', broker: 'Property brokers', owner: 'House owners (per listing)' };
const MODE = { grace: ['free for now', ''], monthly: ['monthly', 'real'], wallet: ['wallet', 'real'], free_tier: ['free tier', 'pending'], blocked: ['free tier used up', 'failed'] };
const rupees = (n) => `₹${Number(n ?? 0).toLocaleString('en-IN')}`;
let root;

async function draw() {
  const d = await api('/admin/api/billing');
  const R = d.rules;
  const cats = d.categories.map((c) => el('tr', {},
    el('td', {}, el('b', {}, ROLE[c.role])),
    el('td', {}, tag(c.status ?? 'off', c.status === 'on' ? 'failed' : c.status === 'announced' ? 'pending' : '')),
    el('td', {}, c.charging_from ? `from ${fmtTime(c.charging_from)}` : '–'),
    el('td', {}, c.status === 'off'
      ? el('button', { onclick: async () => {
        const word = await ask({ title: `Announce charging for ${ROLE[c.role].toLowerCase()}s?`,
          body: `Every ${ROLE[c.role].toLowerCase()} member gets a WhatsApp notice now, and charging may start in ${R.NOTICE_DAYS} days. Messages cannot be taken back.`,
          typed: `ANNOUNCE ${c.role.toUpperCase()}`, ok: 'Send notices', danger: true });
        if (!word) return;
        const r = await api(`/admin/api/billing/${c.role}/announce`, { confirm: word });
        toast(`Notices: ${r.delivered} of ${r.notices} delivered. Charging can start ${fmtTime(r.chargingFrom)}.`, r.delivered === r.notices ? 'ok' : 'bad');
        draw();
      } }, 'Announce…')
      : el('button', { onclick: async () => { if (!await ask({ title: `Switch off charging for ${ROLE[c.role].toLowerCase()}s?`, body: 'Nobody in this category is charged from now on.', ok: 'Switch off' })) return; await api(`/admin/api/billing/${c.role}/off`, {}); draw(); } }, 'Switch off'))));
  root.replaceChildren(
    el('div', { class: 'card' },
      el('h2', {}, 'Master switch ', d.masterSwitch ? tag('ON · test payments only', 'failed') : tag('OFF (BILLING_ENABLED=false): nothing is ever charged', 'real')),
      el('p', { class: 'muted small' }, 'Payments use a TEST checkout until Razorpay test keys are set up; no real money moves. Customers are never charged.'),
      el('table', {}, el('tbody', {}, cats))),
    el('div', { class: 'card' },
      el('h2', {}, 'Rules (values marked * are our defaults, still to confirm)'),
      el('div', { class: 'kv small' },
        el('div', {}, 'Monthly'), el('div', {}, `worker ${rupees(R.MONTHLY.worker)} · broker ${rupees(R.MONTHLY.broker)} · shop ${rupees(R.MONTHLY.shop)} intro (→ ${rupees(R.SHOP_PRICE_AFTER_INTRO)} later)`),
        el('div', {}, 'House owner'), el('div', {}, `${rupees(R.LISTING_FEE)} once per listing, live 60 days`),
        el('div', {}, 'Wallet'), el('div', {}, `job ${rupees(R.WALLET.worker)} · referral ${rupees(R.WALLET.shop)} · lead ${rupees(R.WALLET.broker)} · top-up from ${rupees(R.WALLET.minTopUp)} · low-balance alert at ${rupees(R.WALLET.lowBalance)}`),
        el('div', {}, 'Free tier'), el('div', {}, `workers ${R.FREE.workerJobsPerWeek} jobs/week, asked from round ${R.FREE.workerFirstRound}* (PDF says "10-minute delay": owner to confirm) · shops ${R.FREE.shopReferralsPerWeek} referrals/week + daily digest · brokers ${R.FREE.brokerListings} listings, no lead push`),
        el('div', {}, 'Who pays'), el('div', {}, `only after earning ${R.TEN_X}x the fee (per member, estimated, last 30 days)* · ${R.NOTICE_DAYS} days after THEIR notice`),
        el('div', {}, 'Churn protection'), el('div', {}, `price locked ${R.PRICE_LOCK_MONTHS} months · early members ${R.EARLY_DISCOUNT_PCT}% off for good*`))),
    el('div', { class: 'card' },
      el('h2', {}, 'Members'),
      el('p', { class: 'small' }, `Paid in: ${rupees(d.money.paid_in)} (${d.money.payments} payments) · charged from wallets: ${rupees(d.money.wallet_charged)}`),
      table([
        { label: 'Member', key: 'name' }, { label: 'Role', key: 'role' },
        { label: 'Now', render: (m) => tag(...MODE[m.mode]) }, { label: 'Wallet', render: (m) => rupees(m.balance) },
      ], d.members)),
    el('div', { class: 'card' },
      el('h2', {}, 'Payments'),
      el('p', { class: 'muted small' }, 'Every payment link sent to a member. Click one to see its timeline: order created, failed tries, signature checked, paid.'),
      table([
        { label: 'Member', render: (p) => el('div', { class: 'who-t' }, el('b', {}, p.member ?? p.member_ref), el('small', {}, PURPOSE[p.purpose] ?? p.purpose)) },
        { label: 'Amount', num: true, render: (p) => el('b', {}, rupees(p.amount)) },
        { label: 'Status', render: (p) => payStatus(p) },
        { label: 'Method', render: (p) => el('div', {}, p.method ? `${METHOD[p.method] ?? p.method}${p.method_detail ? ` · ${p.method_detail}` : ''}` : el('span', { class: 'muted' }, '–'), el('div', { class: 'muted small' }, p.provider === 'razorpay' ? 'Razorpay test mode' : 'Simulated checkout')) },
        { label: 'When', render: (p) => el('span', { title: fmtTime(p.paid_at ?? p.created_at) }, ago(p.paid_at ?? p.created_at)) },
      ], d.payments, { onClick: (p) => openPayment(p, d.payments) })),
  );
}

const PURPOSE = { topup: 'Wallet top-up', membership: 'Monthly membership', listing: 'Property listing' };
const METHOD = { upi: 'UPI', card: 'Card', netbanking: 'Netbanking', wallet: 'Wallet' };
const EVENT = { 'link.created': 'Razorpay payment link created', 'webhook.received': 'Razorpay sent a webhook', 'link.expired': 'Link expired', 'link.cancelled': 'Link cancelled', 'order.created': 'Payment link created', 'payment.failed': 'Payment failed', 'payment.authorized': 'Payment approved by the bank', 'payment.captured': 'Confirmed: money captured', 'order.paid': 'Credited to the member' };
function payStatus(p) {
  if (p.status === 'paid') return tag('Paid', 'real st');
  if (p.attempts && p.last_error) return el('span', {}, tag(`Failed ×${p.attempts}`, 'failed st'), el('div', { class: 'muted small' }, p.last_error));
  return tag(p.status === 'created' ? 'Waiting for payment' : p.status, 'pending st');
}
function openPayment(p, rows) {
  detailPopup({ rows, index: rows.indexOf(p), kind: 'Payment', fill: async (box, row) => {
    const d = await api(`/admin/api/billing/payments/${row.ref}`);
    const x = d.payment;
    box.replaceChildren(
      el('div', { class: 'card' },
        el('h2', {}, `${rupees(x.amount)} · ${PURPOSE[x.purpose] ?? x.purpose} `, payStatus(x)),
        el('div', { class: 'kv small' },
          el('div', {}, 'Member'), el('div', {}, `${x.member ?? '(deleted)'}${x.role ? ` · ${x.role}` : ''}`),
          el('div', {}, 'Method'), el('div', {}, x.method ? `${METHOD[x.method]} · ${x.method_detail ?? ''}` : 'Not paid yet'),
          el('div', {}, 'Tries'), el('div', {}, String(x.attempts ?? 0)),
          el('div', {}, 'Provider'), el('div', {}, x.provider === 'razorpay' ? 'Razorpay (test mode)' : 'Simulated checkout'),
          el('div', {}, x.provider === 'razorpay' ? 'Payment link' : 'Order ID'), el('div', {}, el('code', {}, x.provider_link_id ?? x.order_id ?? '–')),
          el('div', {}, 'Payment ID'), el('div', {}, el('code', {}, x.provider_payment_id ?? '–')),
          el('div', {}, 'Our reference'), el('div', {}, el('code', {}, x.ref)),
          el('div', {}, 'Checkout'), el('div', {}, el('a', { href: x.checkout_url ?? `/pay/test/${x.ref}`, target: '_blank' }, x.checkout_url ? 'Open on Razorpay ↗' : 'Open the test checkout ↗')))),
      el('div', { class: 'card' }, el('h2', {}, 'Timeline'),
        d.events.length ? el('ol', { class: 'timeline' }, d.events.map((e) => el('li', { class: e.event.replace('.', '-') },
          el('b', {}, EVENT[e.event] ?? e.event), el('small', {}, fmtTime(e.created_at), e.data?.error_description ? ` · ${e.data.error_description}` : '', e.data?.detail ? ` · ${e.data.detail}` : ''))))
          : el('p', { class: 'muted' }, 'No events yet.')),
      el('p', { class: 'muted small' }, 'Test mode: this follows Razorpay\'s checkout flow (order → payment → signature check → captured) without real money.'));
  } });
}

export async function render(el_, tools) {
  root = el_;
  tools.append(el('button', { onclick: draw }, 'Refresh'));
  await draw();
}
export const onLive = () => root?.isConnected && draw();
