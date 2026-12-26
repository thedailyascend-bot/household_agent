// "Which area?" for worker, item and property requests: says what is being looked for, and offers the
// area of the person's last request as one tap (they can still share a pin or type another area).
import { getDb } from '../db/index.js';
import type { Ctx } from './router.js';

export interface Area { lat: number; lng: number; area: string }

/** The area of this person's most recent request, if any. */
export async function lastAreaOf(phone: string): Promise<Area | undefined> {
  const db = await getDb();
  const r = (await db.query<{ area: string; lat: number; lng: number }>(
    `select location_name as area, st_y(location::geometry) as lat, st_x(location::geometry) as lng
     from requests where seeker_phone = $1 and location_name is not null order by id desc limit 1`, [phone])).rows[0];
  return r ? { area: r.area, lat: Number(r.lat), lng: Number(r.lng) } : undefined;
}

/** Asks for the area. lastId: the button id that means "my last area". */
export async function askWhere(ctx: Ctx, what: string, lastId: string): Promise<void> {
  const text = ctx.said ? ctx.t('ask_where_short') : ctx.t('ask_where_for', { what });
  const last = await lastAreaOf(ctx.phone);
  if (!last) return ctx.reply({ kind: 'location_request', text });
  const title = `📍 ${last.area}`;
  await ctx.reply({ kind: 'buttons', text: `${text}\n${ctx.t('where_last_hint')}`, buttons: [{ id: lastId, title: [...title].length > 20 ? [...title].slice(0, 19).join('') + '…' : title }] });
}
