// Switching a category on (PDF p2, p7, p8): a person announces it (needs BILLING_ENABLED=true); every
// member of that role gets a notice WITH their own earnings figures (the report comes before the price);
// 30 days later a person may start charging (it never starts by itself), and each member is charged only
// 30 days after THEIR notice arrived.
// A daily job sends notices to members who joined later, and the daily digest to free-tier shops.
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { t, type Lang, type TextKey } from '../i18n.js';
import { cancelJobs, enqueue, registerJobHandler } from '../jobs/queue.js';
import { send } from '../messaging/outbox.js';
import { templateMessage } from '../messaging/templates.js';
import { monthOf, monthStats } from '../reports/monthly.js';
import { categories, entitlement, monthlyPrice, type BillingRow } from './billing.js';
import { FREE, LISTING_FEE, NOTICE_DAYS, WALLET, type BillRole } from './rules.js';

const DAY = 86400_000;
const IST = 5.5 * 3600_000;
const dateText = (d: Date, lang: Lang) => new Date(d).toLocaleDateString(lang === 'ta' ? 'ta-IN' : 'en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });

/** The notice for one member: price, wallet option, what stays free, and their own last-30-day figures. */
async function sendNotice(memberId: number, role: BillRole, chargingFrom: Date): Promise<string> {
  const db = await getDb();
  const c = (await db.query<{ phone: string; lang: Lang }>('select m.phone, k.lang from members m join contacts k on k.phone = m.phone where m.id = $1', [memberId])).rows[0];
  if (!c) return 'failed';
  const L = (k: TextKey, v: Record<string, string | number> = {}) => t(c.lang, k, v);
  const [s] = await monthStats(db, [memberId], monthOf(clock.now()));
  const price = role === 'owner' ? LISTING_FEE : (await monthlyPrice(db, memberId)).price;
  const status = await send(c.phone, templateMessage('billing_notice', c.lang, [
    dateText(chargingFrom, c.lang),
    L(`bn_${role}` as TextKey, { price: `₹${price}`, wallet: role === 'owner' ? 0 : WALLET[role as 'worker' | 'shop' | 'broker'] }),
    role === 'owner' ? '—' : L('bn_figures', { won: s?.won ?? 0, leads: s?.leads ?? 0, amount: `₹${Math.round(s?.estimated ?? 0).toLocaleString('en-IN')}` }),
    L(`bn_free_${role}` as TextKey, { jobs: FREE.workerJobsPerWeek, refs: FREE.shopReferralsPerWeek, listings: FREE.brokerListings }),
  ]));
  await db.query(
    `insert into billing_notices (member_id, role, delivery, delivered_at, created_at) values ($1, $2, $3, $4, $5)
     on conflict (member_id, role) do update set delivery = excluded.delivery, delivered_at = coalesce(billing_notices.delivered_at, excluded.delivered_at)`,
    [memberId, role, status, status === 'sent' ? clock.now() : null, clock.now()]);
  return status;
}

/** A person announces charging for a role: notices go out now; a person may start charging in 30 days. */
export async function announce(role: BillRole, admin: string): Promise<{ notices: number; delivered: number; chargingFrom: Date }> {
  if (!config.billingEnabled) throw new Error('Billing is switched off in .env (BILLING_ENABLED=false). Nothing can be announced.');
  const db = await getDb();
  const now = clock.now();
  const from = new Date(now.getTime() + NOTICE_DAYS * DAY);
  const row = (await db.query("update billing_categories set status = 'announced', announced_at = $2, charging_from = $3, changed_by = $4, updated_at = $2 where role = $1 and status = 'off' returning role",
    [role, now, from, admin])).rows[0];
  if (!row) throw new Error('This category is already announced or on');
  await audit({ actor: admin, action: 'billing.announced', reason: role, data: { chargingFrom: from.toISOString() } });
  const ids = (await db.query<{ id: number }>("select id from members where role = $1 and status = 'verified'", [role])).rows.map((r) => Number(r.id));
  let delivered = 0;
  for (const id of ids) if ((await sendNotice(id, role, from)) === 'sent') delivered++;
  return { notices: ids.length, delivered, chargingFrom: from };
}

export async function switchOff(role: BillRole, admin: string): Promise<void> {
  const db = await getDb();
  await db.query("update billing_categories set status = 'off', charging_from = null, changed_by = $2, updated_at = $3 where role = $1", [role, admin, clock.now()]);
  await cancelJobs(`billing:${role}:on`);
  await audit({ actor: admin, action: 'billing.switched_off', reason: role });
}

/** The announced date has arrived, so a person may start charging. */
export const canStart = (c?: BillingRow): boolean =>
  !!c && c.status === 'announced' && !!c.charging_from && new Date(c.charging_from) <= clock.now();

/** A person starts charging, once the 30 days are over (each member still has their own 30 days). */
export async function startCharging(role: BillRole, admin: string): Promise<void> {
  if (!config.billingEnabled) throw new Error('Billing is switched off in .env (BILLING_ENABLED=false). Charging cannot start.');
  const db = await getDb();
  const r = (await db.query("update billing_categories set status = 'on', changed_by = $3, updated_at = $2 where role = $1 and status = 'announced' and charging_from <= $2 returning role",
    [role, clock.now(), admin])).rows[0];
  if (!r) {
    const c = (await categories(db)).get(role);
    throw new Error(c?.status === 'on' ? 'Charging has already started for this category'
      : c?.status === 'announced' && c.charging_from ? `The ${NOTICE_DAYS} days' notice is not over. Charging can start from ${dateText(c.charging_from, 'en')}.`
      : 'Announce charging for this category first');
  }
  await audit({ actor: admin, action: 'billing.switched_on', reason: role });
}

// Older announcements queued this job to start charging by itself. Now only a person starts it.
registerJobHandler('billing.switch_on', async () => {});

// ---------------------------------------------------------------- daily: late notices + shop digest
const JOB = 'billing.daily';
function next8am(t: Date): Date {
  const local = t.getTime() + IST;
  let run = Math.floor(local / DAY) * DAY + 8 * 3600_000;
  if (run <= local) run += DAY;
  return new Date(run - IST);
}
export async function ensureBillingDailyScheduled(after = clock.now()): Promise<void> {
  const db = await getDb();
  if (!(await db.query("select 1 from jobs where key = $1 and status = 'pending'", [JOB])).rows.length) await enqueue({ type: JOB, key: JOB, runAt: next8am(after) });
}

registerJobHandler(JOB, async (_p, job) => {
  await ensureBillingDailyScheduled(new Date(job.run_at));
  if (!config.billingEnabled) return;
  const db = await getDb();
  for (const [role, c] of await categories(db)) {
    if (c.status === 'off' || !c.charging_from) continue;
    // Members verified after the announcement get their own notice (their 30 days start then).
    const late = (await db.query<{ id: number }>(
      `select m.id from members m where m.role = $1 and m.status = 'verified'
         and not exists (select 1 from billing_notices n where n.member_id = m.id and n.role = $1 and n.delivered_at is not null)`, [role])).rows;
    for (const m of late) await sendNotice(Number(m.id), role, new Date(Math.max(new Date(c.charging_from).getTime(), clock.now().getTime() + NOTICE_DAYS * DAY)));
  }
  // Free-tier shops: a daily digest of the demand they missed (PDF p8 "daily digest of missed demand").
  const shops = (await db.query<{ id: number; phone: string; lang: Lang; category_id: number }>(
    "select m.id, m.phone, k.lang, m.category_id from members m join contacts k on k.phone = m.phone where m.role = 'shop' and m.status = 'verified'")).rows;
  const since = new Date(clock.now().getTime() - DAY);
  for (const s of shops) {
    if ((await entitlement(db, Number(s.id))) !== 'free_tier' && (await entitlement(db, Number(s.id))) !== 'blocked') continue;
    const missed = Number((await db.query<{ n: number }>(
      `select count(*)::int as n from requests q, members m where m.id = $1 and q.module = 'shop' and q.category_id = $2 and q.created_at > $3
         and st_dwithin(q.location, m.location, 5000) and not exists (select 1 from alerts a where a.request_id = q.id and a.member_id = m.id)`,
      [s.id, s.category_id, since])).rows[0].n);
    if (missed > 0) await send(s.phone, templateMessage('shop_digest', s.lang, [String(missed)]));
  }
});
