// "Notify me": when nobody was free, the person can ask to be told. Their need waits here for 3 days; when a
// member of that kind is approved, or comes back on duty, near the place, it is asked again by itself and the
// person is told. Nothing is kept after it is done or expired except the row's end state (no message text).
import { doesSql } from '../members/members.js';
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { t, type Lang } from '../i18n.js';
import { send } from '../messaging/outbox.js';
import { MATCH_RADIUS_KM } from '../privacy/policy.js';
import { REQUESTS_PER_DAY, requestsToday } from '../ops/flood.js';
import { createRequest, openRequestOf } from './engine.js';
import { lastRequest, registerAction, reqVars } from '../conversation/actions.js';

export const WAIT_DAYS = 3;
const NOTIFY = /\b(notify me|tell me when|let me know|inform me|message me when|alert me)\b|sollunga|solunga|தெரிவி/;

registerAction({
  name: 'notify_me',
  about: 'When nobody was free for their last request: ask again by itself as soon as someone of that kind is free nearby, and tell them (up to 3 days).',
  rule: (t) => NOTIFY.test(t),
  order: 30,
  plan: async (ctx) => {
    const r = await lastRequest(ctx.phone);
    if (!r || r.status !== 'unanswered' || (await openRequestOf(ctx.phone))) return null;
    const db = await getDb();
    const waiting = (await db.query("select 1 from waitlist where seeker_phone = $1 and category_id = $2 and done_at is null and expires_at > $3",
      [ctx.phone, r.category_id, clock.now()])).rows.length;
    return waiting ? null : { arg: String(r.id), question: ctx.t('wl_q', reqVars(ctx, r)) };
  },
  run: async (ctx, arg) => {
    const r = await lastRequest(ctx.phone);
    if (!r || String(r.id) !== arg) return;
    const db = await getDb();
    const now = clock.now();
    await db.query(
      `insert into waitlist (seeker_phone, module, category_id, description, urgency, location, location_name, created_at, expires_at)
       values ($1, $2, $3, $4, $5, st_setsrid(st_makepoint($6, $7), 4326)::geography, $8, $9, $10)`,
      [ctx.phone, r.module, r.category_id, r.description, r.urgency, Number(r.lng), Number(r.lat), r.location_name, now, new Date(now.getTime() + WAIT_DAYS * 86400_000)]);
    await ctx.reply(ctx.t('wl_saved', { ...reqVars(ctx, r), days: WAIT_DAYS }));
  },
});

/**
 * A member became free (approved, or back on duty): anyone waiting for that kind of help nearby is asked
 * again now. Returns how many requests were started.
 */
export async function waitlistFor(memberId: number, categoryId?: number): Promise<number> {
  const db = await getDb();
  const now = clock.now();
  const waiting = (await db.query<any>(
    `select w.*, st_y(w.location::geometry) as lat, st_x(w.location::geometry) as lng, k.lang
     from waitlist w join members m on m.id = $1 join contacts k on k.phone = w.seeker_phone
     where w.done_at is null and w.expires_at > $2 and ${doesSql('m', 'w.category_id')} and ($4::int is null or w.category_id = $4) and m.status = 'verified'
       and m.location is not null and st_dwithin(m.location, w.location, $3) and m.phone <> w.seeker_phone
     order by w.id`, [memberId, now, MATCH_RADIUS_KM * 1000, categoryId ?? null])).rows;
  let started = 0;
  for (const w of waiting) {
    const claimed = (await db.query("update waitlist set done_at = $2, done_reason = 'asked_again' where id = $1 and done_at is null returning id", [w.id, now])).rows.length;
    if (!claimed) continue;
    if ((await openRequestOf(w.seeker_phone)) || (await requestsToday(w.seeker_phone)) >= REQUESTS_PER_DAY) {
      await db.query("update waitlist set done_reason = 'skipped_busy' where id = $1", [w.id]);
      continue;
    }
    const cat = (await db.query<{ name_en: string; name_ta: string }>('select name_en, name_ta from categories where id = $1', [w.category_id])).rows[0]!;
    const lang = (w.lang ?? 'en') as Lang;
    await send(w.seeker_phone, { kind: 'text', text: t(lang, 'wl_found', { category: lang === 'ta' ? cat.name_ta : cat.name_en, area: w.location_name ?? '' }) });
    await createRequest({ module: w.module, seekerPhone: w.seeker_phone, categoryId: Number(w.category_id), description: w.description ?? '',
      urgency: w.urgency, lat: Number(w.lat), lng: Number(w.lng), locationName: w.location_name ?? undefined });
    started++;
  }
  return started;
}
