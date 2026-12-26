// Property alerts: a seeker whose search found no exact match can ask to be told when one is listed. The
// search is kept for 30 days; when a matching listing goes live nearby, they get a private link to it (at most
// 10 alerts per search). STOP HOUSE ALERTS ends them. Also: close or renew one's own listing in words.
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { t, type Lang } from '../i18n.js';
import { send } from '../messaging/outbox.js';
import { MATCH_RADIUS_KM } from '../privacy/policy.js';
import { norm, registerCommand, runCommand, type Ctx } from '../conversation/router.js';
import { PROBE, registerAction } from '../conversation/actions.js';
import { listingAction, myListings } from '../flows/property.js';
import { makeLink } from './links.js';
import { formatPrice, onListingLive, titleOf } from './listings.js';
import { referableSql } from '../members/members.js';

export const ALERT_DAYS = 30, MAX_SENT = 10;
const ROOMS = ['house', 'flat'];

interface Wanted { purpose: string; ptype?: string; bhk?: number; budget?: number; lat: number; lng: number; area: string }
/** The search the person is looking at (property flow), if any. */
function currentSearch(ctx: Ctx): Wanted | undefined {
  const d = ctx.state.data as any;
  return ctx.state.flow === 'property' && d?.purpose && d.lat != null && d.area ? d : undefined;
}

registerAction({
  name: 'property_alert',
  about: 'While looking at house search results: tell them by message when a house matching this search is listed nearby (up to 30 days).',
  rule: (x) => /\b(notify me|tell me when|let me know|inform me|alert me)\b/.test(x),
  order: 29,
  plan: async (ctx) => (currentSearch(ctx) ? { arg: '' } : null),
  run: async (ctx) => {
    const s = currentSearch(ctx);
    if (!s) return;
    const db = await getDb();
    const now = clock.now();
    // one alert per kind of search: a new one replaces the old
    await db.query('update property_alerts set stopped_at = $2 where seeker_phone = $1 and purpose = $3 and stopped_at is null', [ctx.phone, now, s.purpose]);
    await db.query(
      `insert into property_alerts (seeker_phone, purpose, ptype, bhk, budget, location, area, created_at, expires_at)
       values ($1, $2, $3, $4, $5, st_setsrid(st_makepoint($6, $7), 4326)::geography, $8, $9, $10)`,
      [ctx.phone, s.purpose, s.ptype ?? null, s.bhk ?? null, s.budget ?? null, s.lng, s.lat, s.area, now, new Date(now.getTime() + ALERT_DAYS * 86400_000)]);
    await ctx.reply(ctx.t('pa_saved', { area: s.area, days: ALERT_DAYS }));
  },
});

async function stopAlerts(ctx: Ctx): Promise<void> {
  const db = await getDb();
  const n = (await db.query('update property_alerts set stopped_at = $2 where seeker_phone = $1 and stopped_at is null and expires_at > $2 returning id', [ctx.phone, clock.now()])).rows.length;
  await ctx.reply(ctx.t(n ? 'pa_stopped' : 'pa_none'));
}
registerCommand((x) => ['stop house alerts', 'stop property alerts', 'stop house alert'].includes(norm(x)), stopAlerts);
registerAction({
  name: 'stop_property_alerts',
  about: 'Stop the messages about newly listed houses.',
  rule: (x) => /\bstop\b.*\b(house|property|home|flat|rent)\b.*\balerts?\b/.test(x),
  plan: async (ctx) => {
    const db = await getDb();
    return (await db.query('select 1 from property_alerts where seeker_phone = $1 and stopped_at is null and expires_at > $2', [ctx.phone, clock.now()])).rows.length
      ? { arg: '', question: ctx.t('pa_stop_q') } : null;
  },
  run: (ctx) => stopAlerts(ctx),
});

// A listing went live: everyone waiting for one like it nearby gets a private link.
onListingLive(async (listingId) => {
  const db = await getDb();
  const now = clock.now();
  const l = (await db.query<any>(
    `select l.*, m.phone as lister_phone from listings l join members m on m.id = l.member_id where l.id = $1 and l.status = 'active' and ${referableSql('m')}`, [listingId])).rows[0];
  if (!l) return;
  const alerts = (await db.query<any>(
    `select a.id, a.seeker_phone, a.ptype, k.lang, round(st_distance(a.location, l.location))::int as distance_m
     from property_alerts a join contacts k on k.phone = a.seeker_phone join listings l on l.id = $1
     where a.stopped_at is null and a.expires_at > $2 and a.sent < $3 and a.purpose = l.purpose and a.seeker_phone <> $4
       and (a.bhk is null or (case when a.bhk >= 4 then l.bhk >= 4 else l.bhk = a.bhk end))
       and (a.budget is null or l.price <= a.budget)
       and st_dwithin(a.location, l.location, $5)`,
    [listingId, now, MAX_SENT, l.lister_phone, MATCH_RADIUS_KM * 1000])).rows;
  for (const a of alerts) {
    // a house for a flat (and the other way) counts; a shop or land only for the same
    if (a.ptype && a.ptype !== l.ptype && !(ROOMS.includes(a.ptype) && ROOMS.includes(l.ptype))) continue;
    const hit = (await db.query('insert into property_alert_hits (alert_id, listing_id, created_at) values ($1, $2, $3) on conflict do nothing returning 1', [a.id, listingId, now])).rows.length;
    if (!hit) continue;
    await db.query('update property_alerts set sent = sent + 1 where id = $1', [a.id]);
    const lang = (a.lang ?? 'en') as Lang;
    const url = await makeLink(listingId, a.seeker_phone, a.distance_m);
    await send(a.seeker_phone, { kind: 'text', text: t(lang, 'pa_found', {
      title: titleOf(l, lang), price: formatPrice(l.price, l.purpose, lang), area: l.area ?? '', url }) }, { unasked: true });
  }
});

// ---- close or renew one of their own listings, in words ("close my listing AMB-1042", "renew my house")
const PID = /\b([a-z]{2,4}-\d{2,6})\b/i;
for (const act of ['close', 'renew'] as const) registerAction({
  name: `${act}_listing`,
  needs: 'text',
  about: act === 'close'
    ? 'Close (take down) one of the properties they listed. Value: its Property ID (like AMB-1042), if they said.'
    : 'Renew one of the properties they listed for another 60 days. Value: its Property ID, if they said.',
  rule: (x) => (act === 'close'
    ? /\b(close|remove|take down|delete)\b.*\b(listing|property|house|flat|ad)\b|\b(rented out|sold out|already rented|already sold)\b/
    : /\b(renew|extend|repost|re-?list)\b.*\b(listing|property|house|flat|ad)\b/).test(x),
  order: 45,
  plan: async (ctx, value) => {
    const mine = (await myListings(ctx.phone)).filter((l) => act === 'close' || l.status !== 'awaiting_payment');
    if (!mine.length) return null;
    if (value === PROBE) return { arg: '' };
    const pid = value.match(PID)?.[1]?.toUpperCase();
    const l = pid ? mine.find((x) => x.property_id.toUpperCase() === pid) : mine.length === 1 ? mine[0] : undefined;
    if (!l) return pid ? null : { arg: '' }; // several and none named: show the list to pick from
    return { arg: l.property_id, question: ctx.t(act === 'close' ? 'ml_close_confirm' : 'pl_renew_q', { pid: l.property_id }) };
  },
  run: async (ctx, arg) => {
    if (!arg) return void (await runCommand(ctx, 'my listings'));
    await listingAction(ctx, act, arg);
  },
});
