// "Which area?" for worker, item and property requests: says what is being looked for. Their area is never assumed:
// when an earlier chat shows one, they are asked "Is it Padi again?" first, and it counts only after a yes (they can
// also say no, type another area or share a pin).
import { getDb } from '../db/index.js';
import type { Ctx } from './router.js';
import { findPlace } from '../services/places.js';
import { NO, registerTypedTap, YES } from './typedTap.js';

export interface Area { lat: number; lng: number; area: string }

/** The area of this person's most recent request or house search, if any. */
export async function lastAreaOf(phone: string): Promise<Area | undefined> {
  const db = await getDb();
  const r = (await db.query<{ area: string; lat: number; lng: number; at: Date }>(
    `select location_name as area, st_y(location::geometry) as lat, st_x(location::geometry) as lng, created_at as at
     from requests where seeker_phone = $1 and location_name is not null order by id desc limit 1`, [phone])).rows[0];
  const s = (await db.query<{ s: any }>('select last_property_search as s from contacts where phone = $1', [phone])).rows[0]?.s;
  const near = s?.area && (!r || new Date(s.at) > new Date(r.at)) ? findPlace(String(s.area)) : undefined; // not "Chennai"
  if (near && near.name === s.area) return { area: near.name, lat: Number(s.lat), lng: Number(s.lng) };
  return r ? { area: r.area, lat: Number(r.lat), lng: Number(r.lng) } : undefined;
}

/** Asks for the area. lastId: the button id that means "my last area". */
export async function askWhere(ctx: Ctx, what: string, lastId: string): Promise<void> {
  const text = ctx.said ? ctx.t('ask_where_short') : ctx.t('ask_where_for', { what });
  const last = await lastAreaOf(ctx.phone);
  if (!last) return ctx.reply({ kind: 'location_request', text });
  const title = ctx.t('btn_same_area', { area: last.area }), again = ctx.t('where_last_hint', { area: last.area });
  await ctx.reply({ kind: 'buttons', text: ctx.said ? again : `${text.split('\n')[0]}\n${again}`, buttons: [
    { id: lastId, title: [...title].length > 20 ? [...title].slice(0, 19).join('') + '…' : title }, { id: lastId.replace(/last$/, 'other'), title: ctx.t('btn_other_area') }] });
}
/** "Another area": which one. */
export const askOtherArea = (ctx: Ctx): Promise<void> => ctx.reply({ kind: 'location_request', text: ctx.t('ask_where_short') });

/** An area the AI took from earlier messages, though it belongs to a request already made: asked, not taken. */
export async function fromBefore(ctx: Ctx, area: string): Promise<boolean> {
  return !findPlace(ctx.text) && !/\b(same|again|there|adhe)\b|அதே/i.test(ctx.text) && (await lastAreaOf(ctx.phone))?.area === area;
}

/** "yes", "same place" to "Is it Padi again?". */
const SAME = /^\W*(yes|ya|yeah|yep|aama+|same( (place|area|one))?|yes,? same.*|there( only| itself)?|as before|adhe( idam)?|ஆம்|ஆமா|ஆமாம்|அதே( இடம்| பகுதி)?)\W*$/i;
registerTypedTap(async (ctx) => {
  const id = ctx.state.flow === 'service' && ctx.state.step === 'where' ? 'svc:where:last' : ctx.state.flow === 'property' && ctx.state.step === 's_where' ? 'prop:where:last' : '';
  const x = ctx.text.trim(), no = NO.test(x);
  if (!id || !(no || SAME.test(x) || YES.test(x)) || !(await lastAreaOf(ctx.phone))) return null;
  return { id: no ? id.replace(/last$/, 'other') : id, title: ctx.text.slice(0, 20) };
});
