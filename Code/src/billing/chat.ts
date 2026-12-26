// Members' billing commands and the engine hooks. With billing off, members are told it is all free.
//   PLAN    -> what they pay (if anything), and buttons: monthly / wallet top-up / stay free
//   TOPUP   -> a ₹200 wallet top-up link;  BALANCE -> wallet balance
//   lead:unlock:<id> -> a wallet broker unlocks a lead's contact (₹25)
import { clock } from '../clock.js';
import { config } from '../config.js';
import { norm, registerChoice, registerCommand, type Ctx } from '../conversation/router.js';
import { getDb } from '../db/index.js';
import type { TextKey } from '../i18n.js';
import { send } from '../messaging/outbox.js';
import { templateMessage } from '../messaging/templates.js';
import { buildSheet } from '../property/listings.js';
import { setEligibility, setReleaseHooks } from '../services/engine.js';
import { t } from '../i18n.js';
import { balance, categories, charging, entitlement, monthlyPrice, release, walletSpendThisMonth } from './billing.js';
import { createPayment, setOnPaid } from './payments.js';
import { FREE, WALLET, type BillRole } from './rules.js';

const rupees = (n: number) => `₹${n.toLocaleString('en-IN')}`;

async function memberOf(phone: string): Promise<{ id: number; ref: string; role: BillRole } | undefined> {
  const db = await getDb();
  return (await db.query<any>("select id, ref, role from members where phone = $1 and status in ('verified', 'suspended') and role in ('worker', 'shop', 'broker') order by id limit 1", [phone])).rows[0];
}

registerCommand((text) => ['plan', 'my plan', 'billing', 'திட்டம்'].includes(norm(text)), async (ctx) => {
  const m = await memberOf(ctx.phone);
  if (!m) return ctx.reply(ctx.t('bill_not_member'));
  const db = await getDb();
  const cat = (await categories(db)).get(m.role);
  if (!config.billingEnabled || !cat || cat.status === 'off') return ctx.reply(ctx.t('bill_free_now'));
  const price = await monthlyPrice(db, m.id);
  const mode = await entitlement(db, m.id);
  const bal = await balance(db, m.ref);
  await ctx.reply({ kind: 'buttons', text: ctx.t('bill_plan', {
    status: ctx.t(`bill_mode_${mode}` as TextKey), price: rupees(price.price), early: price.early ? ctx.t('bill_early') : '',
    wallet: rupees(WALLET[m.role as 'worker' | 'shop' | 'broker']), balance: rupees(bal),
    free: ctx.t(`bn_free_${m.role}` as TextKey, { jobs: FREE.workerJobsPerWeek, refs: FREE.shopReferralsPerWeek, listings: FREE.brokerListings }),
  }), buttons: [
    { id: 'bill:monthly', title: ctx.t('btn_monthly', { price: rupees(price.price) }) },
    { id: 'bill:topup', title: ctx.t('btn_topup') },
    { id: 'bill:free', title: ctx.t('btn_stay_free') },
  ] });
});

async function payLink(ctx: Ctx, kind: 'monthly' | 'topup'): Promise<void> {
  const m = await memberOf(ctx.phone);
  if (!m) return ctx.reply(ctx.t('bill_not_member'));
  const db = await getDb();
  const amount = kind === 'monthly' ? (await monthlyPrice(db, m.id)).price : WALLET.minTopUp;
  const p = await createPayment(m.id, kind === 'monthly' ? 'membership' : 'topup', amount);
  await ctx.reply(ctx.t('bill_link', { what: ctx.t(kind === 'monthly' ? 'bill_what_monthly' : 'bill_what_topup'), amount: rupees(amount), url: p.url }));
}
registerChoice('bill:', async (ctx, id) => {
  if (id === 'bill:monthly') return payLink(ctx, 'monthly');
  if (id === 'bill:topup') return payLink(ctx, 'topup');
  return ctx.reply(ctx.t('bill_stay_free'));
});
registerCommand((text) => ['topup', 'top up', 'recharge'].includes(norm(text)), (ctx) => payLink(ctx, 'topup'));
registerCommand((text) => ['balance', 'wallet', 'இருப்பு'].includes(norm(text)), async (ctx) => {
  const m = await memberOf(ctx.phone);
  if (!m) return ctx.reply(ctx.t('bill_not_member'));
  const db = await getDb();
  return ctx.reply(ctx.t('bill_balance', { balance: rupees(await balance(db, m.ref)) }));
});

// A wallet broker unlocks a lead's contact: ₹25 is charged once, then the contact is released.
registerChoice('lead:unlock:', async (ctx, id) => {
  const leadId = Number(id.split(':')[2]);
  const m = await memberOf(ctx.phone);
  if (!m || m.role !== 'broker' || !Number.isInteger(leadId)) return;
  const db = await getDb();
  const out = await db.transaction(async (tx) => {
    const rec = (await tx.query<any>(
      `select l.id, l.seeker_phone, k.display_name, k.ref as seeker_ref from lead_recipients r join leads l on l.id = r.lead_id
       left join contacts k on k.phone = l.seeker_phone where r.lead_id = $1 and r.member_id = $2`, [leadId, m.id])).rows[0];
    if (!rec || !rec.seeker_phone) return { kind: 'gone' as const };
    const r = await release(tx, m.id, `lead:${leadId}`, { strict: true });
    if (r.mode === 'blocked') return { kind: 'no_funds' as const };
    await tx.query('update lead_recipients set unlocked_at = coalesce(unlocked_at, $3) where lead_id = $1 and member_id = $2', [leadId, m.id, clock.now()]);
    return { kind: 'ok' as const, rec, r };
  });
  if (out.kind === 'gone') return ctx.reply(ctx.t('lead_gone'));
  if (out.kind === 'no_funds') return ctx.reply(ctx.t('bill_low_now'));
  const phone = '+' + String(out.rec.seeker_phone).replace(/^(\d{2})(\d{5})(\d+)$/, '$1 $2 $3');
  await send(ctx.phone, { kind: 'text', text: ctx.t('lead_unlocked', { name: out.rec.display_name || ctx.t('customer'), phone, amount: out.r.amount ? rupees(out.r.amount) : rupees(0) }) },
    { aboutRef: out.rec.seeker_ref });
});

// ---------------------------------------------------------------- engine hooks
setEligibility(async (tx, r, round, ids) => {
  const out = new Map<number, { exclude?: boolean; first?: boolean; later?: boolean }>();
  const role: BillRole = r.module === 'shop' ? 'shop' : 'worker';
  if (!(await charging(tx, role))) return out; // billing off for this role: nobody changes
  for (const id of ids) {
    const mode = await entitlement(tx, id);
    if (mode === 'blocked') out.set(id, { exclude: true });
    else if (mode === 'free_tier' && role === 'worker' && round < FREE.workerFirstRound) out.set(id, { exclude: true, later: true }); // see rules.ts: owner to confirm
    else if (mode === 'monthly' || mode === 'wallet') out.set(id, { first: role === 'shop' }); // paid shops are shown before free ones
  }
  return out;
});

setReleaseHooks(
  async (tx, r, memberId) => release(tx, memberId, `req:${r.id}`),
  async (_r, memberId, info: any) => {
    if (!info || info.mode !== 'wallet') return;
    const db = await getDb();
    const m = (await db.query<any>('select m.ref, m.role, m.phone, k.lang from members m join contacts k on k.phone = m.phone where m.id = $1', [memberId])).rows[0];
    if (!m) return;
    // Low balance (PDF p8: alert at ₹50).
    if (info.balance != null && info.balance < WALLET.lowBalance && info.balance + info.amount >= WALLET.lowBalance) {
      await send(m.phone, templateMessage('wallet_low', m.lang, [String(info.balance)]));
    }
    // The upgrade happens by itself (PDF p8): wallet spend this month passes the monthly price -> offer once.
    const monthStart = new Date(Date.UTC(new Date(clock.now().getTime() + 5.5 * 3600_000).getUTCFullYear(), new Date(clock.now().getTime() + 5.5 * 3600_000).getUTCMonth(), 1) - 5.5 * 3600_000);
    const spent = await walletSpendThisMonth(db, m.ref, monthStart);
    const price = (await monthlyPrice(db, memberId)).price;
    if (spent > price && spent - info.amount <= price) await send(m.phone, templateMessage('plan_offer', m.lang, [String(spent), String(price)]), { unasked: true });
  },
);

// Payment credited: tell the member; a paid listing gets its sheet.
setOnPaid(async (p) => {
  if (!p.memberId) return;
  const db = await getDb();
  const m = (await db.query<any>('select m.phone, m.ref, k.lang from members m join contacts k on k.phone = m.phone where m.id = $1', [p.memberId])).rows[0];
  if (!m) return;
  const lang = m.lang;
  if (p.purpose === 'topup') await send(m.phone, { kind: 'text', text: t(lang, 'bill_topup_done', { amount: rupees(p.amount), balance: rupees(await balance(db, m.ref)) }) });
  if (p.purpose === 'membership') await send(m.phone, { kind: 'text', text: t(lang, 'bill_monthly_done', { amount: rupees(p.amount) }) });
  if (p.purpose === 'listing' && p.listingId) {
    await (await import('../property/listings.js')).listingLive(p.listingId);
    const l = (await db.query<any>('select property_id, expires_at from listings where id = $1', [p.listingId])).rows[0];
    await send(m.phone, { kind: 'text', text: t(lang, 'l_published', { pid: l.property_id, date: new Date(l.expires_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) }) });
    const file = await buildSheet(p.listingId, lang);
    if (file) await send(m.phone, { kind: 'document', file, filename: `${l.property_id}.pdf`, caption: t(lang, 'l_sheet', { pid: l.property_id }) });
  }
});
