// Switch-on numbers (PDF p7): "Charging begins on a number, not on a date." Advisory only — this never
// switches anything on; a person does that on the Billing page.
//
// Definitions (ours where the PDF is silent; shown on the page):
//  - month   = the last 30 days on the app clock (rolling)
//  - jobs    = matched service jobs minus reported no-shows ("completed" needs the follow-up answer,
//              which many customers never give; confirmed completions are shown alongside)
//  - broker "answered within 5 minutes" = enquiries delivered to the lister (they are instant); for
//    services and shops it is the share of requests with a first "Available" within 5 minutes
//  - simulated phones are counted separately and shown; the status uses all traffic
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';

/** PDF p7 "Suggested criteria — charge a category only when all three are met" (+ the fourth rule). */
export const CRITERIA = {
  worker: { volume: 400, members: 150, perMember: 4, fee: 149, volumeLabel: 'jobs completed', perMemberLabel: 'jobs per worker (≈ ₹1,800 earned)' },
  broker: { volume: 1200, members: 120, perMember: 20, fee: 199, volumeLabel: 'enquiries', perMemberLabel: 'leads/enquiries per broker (1 closing ≈ ₹12,000)' },
  shop: { volume: 500, members: 120, perMember: 12, fee: 99, volumeLabel: 'referrals', perMemberLabel: 'customers per shop (≈ ₹1,000 margin)' },
} as const;
export const ANSWERED_SHARE = 0.6;      // PDF p7: at least 60% of requests answered within 5 minutes
export const ANSWER_MINUTES = 5;
/** PDF p7 "The traffic ladder": interactions = property enquiries + service jobs + shop referrals. */
export const LADDER = { prepare: 800, switchOn: 2000 } as const;
/** PDF p7 break-even: ₹2,300 a month (WhatsApp ₹1,500 + AI ₹300 + gateway ₹500), about 19 members. */
export const BREAK_EVEN = { monthlyCost: 2300, members: 19 } as const;

export type Rung = 'not_yet' | 'prepare' | 'switch_on';
export const rungOf = (interactions: number): Rung =>
  interactions >= LADDER.switchOn ? 'switch_on' : interactions >= LADDER.prepare ? 'prepare' : 'not_yet';

export interface CategoryNumbers { volume: number; members: number; answered: number; asked: number; confirmed?: number; simVolume: number }

/** Pure: all four conditions for one category. */
export function evaluate(role: keyof typeof CRITERIA, n: CategoryNumbers) {
  const c = CRITERIA[role];
  const perMember = n.members ? n.volume / n.members : 0;
  const share = n.asked ? n.answered / n.asked : 0;
  const checks = [
    { label: `${c.volume}+ ${c.volumeLabel} a month`, actual: n.volume, ok: n.volume >= c.volume },
    { label: `${c.members}+ verified members`, actual: n.members, ok: n.members >= c.members },
    { label: `${c.perMember}+ ${c.perMemberLabel}`, actual: +perMember.toFixed(1), ok: perMember >= c.perMember },
    { label: `${Math.round(ANSWERED_SHARE * 100)}%+ answered within ${ANSWER_MINUTES} minutes`, actual: `${Math.round(share * 100)}% of ${n.asked}`, ok: n.asked > 0 && share >= ANSWERED_SHARE },
  ];
  return { role, fee: c.fee, checks, ready: checks.every((x) => x.ok), ...n };
}

export async function switchOnNumbers() {
  const db = await getDb();
  const now = clock.now();
  const since = new Date(now.getTime() - 30 * 86400_000);
  const five = `interval '${ANSWER_MINUTES} minutes'`;
  const one = async (sql: string) => (await db.query<any>(sql, [since])).rows[0];
  const svc = await one(
    `select count(*) filter (where q.status = 'assigned' and q.outcome is distinct from 'no_show')::int as volume,
            count(*) filter (where q.outcome = 'completed')::int as confirmed,
            count(*) filter (where q.status = 'assigned' and q.outcome is distinct from 'no_show' and k.channel = 'sim')::int as sim,
            count(*) filter (where q.first_response_at - q.created_at <= ${five})::int as answered,
            count(*) filter (where q.status <> 'cancelled')::int as asked
     from requests q left join contacts k on k.phone = q.seeker_phone where q.module = 'service' and q.created_at >= $1`);
  const shop = await one(
    `select count(*) filter (where q.status = 'assigned')::int as volume,
            count(*) filter (where q.stock_feedback = 'had_it')::int as confirmed,
            count(*) filter (where q.status = 'assigned' and k.channel = 'sim')::int as sim,
            count(*) filter (where q.first_response_at - q.created_at <= ${five})::int as answered,
            count(*) filter (where q.status <> 'cancelled')::int as asked
     from requests q left join contacts k on k.phone = q.seeker_phone where q.module = 'shop' and q.created_at >= $1`);
  const prop = await one(
    `select count(*)::int as volume, count(*) filter (where e.delivery = 'sent')::int as answered,
            count(*) filter (where k.channel = 'sim')::int as sim,
            (select count(*)::int from lead_recipients r join leads l on l.id = r.lead_id where l.created_at >= $1 and r.delivery = 'sent') as leads
     from enquiries e left join contacts k on k.phone = e.seeker_phone where e.created_at >= $1`);
  const members = (await db.query<{ role: string; n: number }>("select role, count(*)::int as n from members where status = 'verified' group by role")).rows;
  const count = (role: string) => Number(members.find((m) => m.role === role)?.n ?? 0);

  const categories = [
    evaluate('worker', { volume: svc.volume, members: count('worker'), answered: svc.answered, asked: svc.asked, confirmed: svc.confirmed, simVolume: svc.sim }),
    // Brokers' value per member counts enquiries on all listings plus leads pushed to brokers.
    evaluate('broker', { volume: prop.volume + prop.leads, members: count('broker'), answered: prop.answered, asked: prop.volume, simVolume: prop.sim }),
    evaluate('shop', { volume: shop.volume, members: count('shop'), answered: shop.answered, asked: shop.asked, confirmed: shop.confirmed, simVolume: shop.sim }),
  ];
  const interactions = prop.volume + svc.volume + shop.volume;
  const simInteractions = prop.sim + svc.sim + shop.sim;
  const paying = Number((await db.query<{ n: number }>(
    `select count(distinct member_ref)::int as n from (
       select m.ref as member_ref from memberships s join members m on m.id = s.member_id where s.paid_until > $1
       union select member_ref from releases where mode = 'wallet' and created_at >= $2) x`, [now, since])).rows[0].n);
  return {
    window: { from: since, to: now, definition: 'last 30 days (app clock)' },
    categories,
    traffic: { interactions, simulated: simInteractions, real: interactions - simInteractions, rung: rungOf(interactions), ladder: LADDER },
    breakEven: { ...BREAK_EVEN, payingNow: paying },
  };
}
