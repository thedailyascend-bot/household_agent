// "How far is he?", "any landmark?", "is there a hospital near that house?": answered at once by plain rules from
// what is on their screen, so the answer is always the real one (AI on or off). A worker or shop is placed by area
// and that area's landmark only; their own street is shared only after a match. The same facts, without names, go
// to the AI with the message (placeFacts), so it can use them in its own words.
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import type { Lang } from '../i18n.js';
import { MATCH_RADIUS_KM } from '../privacy/policy.js';
import { formatPrice, titleOf } from '../property/listings.js';
import { named } from '../safety/matches.js';
import { looksLikeQuestion } from '../services/ai.js';
import { metres, nearbyOf, nearestOf, nearLine, roughly, sideOf, spotAsked, spotName } from '../services/nearby.js';
import { registerSureText, setPlaceFacts, type Ctx } from './router.js';

export const distText = (m: number, lang: Lang = 'en'): string => (m < 1000 ? `${Math.max(50, Math.round(m / 50) * 50)} ${lang === 'ta' ? 'மீ' : 'm'}` : `${(m / 1000).toFixed(1)} ${lang === 'ta' ? 'கி.மீ.' : 'km'}`);

interface Person { name: string; m: number; lat: number; lng: number }
interface House { id: number; purpose: 'rent' | 'sale'; ptype: any; bhk: number | null; price: number; lat: number; lng: number; m: number | null }

/** Those free for their open request, in the order shown; else the one arranged in the last 3 days. */
async function peopleOf(phone: string): Promise<{ free: Person[]; matched?: Person; searching?: string }> {
  const db = await getDb();
  const cols = `coalesce(m.business_name, m.full_name) as name, a.distance_m as m, st_y(m.location::geometry) as lat, st_x(m.location::geometry) as lng`;
  const num = (r: any): Person => ({ name: r.name, m: Number(r.m), lat: Number(r.lat), lng: Number(r.lng) });
  const open = (await db.query<{ id: number; area: string | null }>(
    "select id, location_name as area from requests where seeker_phone = $1 and status in ('searching', 'offered') order by id desc limit 1", [phone])).rows[0];
  if (open) {
    const free = (await db.query<any>(`select ${cols} from alerts a join members m on m.id = a.member_id
      where a.request_id = $1 and a.response = 'available' and m.location is not null order by a.responded_at, a.id limit 5`, [open.id])).rows.map(num);
    return { free, searching: open.area ?? '' };
  }
  const one = (await db.query<any>(`select ${cols} from requests r join alerts a on a.id = r.assigned_alert_id join members m on m.id = r.assigned_member_id
    where r.seeker_phone = $1 and r.status = 'assigned' and r.outcome is null and r.assigned_at > $2 and m.location is not null order by r.id desc limit 1`,
    [phone, new Date(clock.now().getTime() - 3 * 86400_000)])).rows[0];
  return { free: [], matched: one ? num(one) : undefined };
}

/** The houses last sent to them as links (2 days), numbered as in that message. */
async function housesOf(phone: string): Promise<House[]> {
  const db = await getDb();
  const s = (await db.query<{ s: any }>('select last_property_search as s from contacts where phone = $1', [phone])).rows[0]?.s;
  const ids: number[] = Array.isArray(s?.links) ? s.links.map(Number) : [];
  if (!ids.length || clock.now().getTime() - new Date(s.at).getTime() > 2 * 86400_000) return [];
  const rows = (await db.query<any>(`select id, purpose, ptype, bhk, price, st_y(location::geometry) as lat, st_x(location::geometry) as lng
    from listings where id = any($1) and status = 'active'`, [ids])).rows;
  return ids.map((id) => rows.find((r) => Number(r.id) === id)).filter(Boolean).map((r: any) => ({ id: Number(r.id), purpose: r.purpose, ptype: r.ptype,
    bhk: r.bhk, price: Number(r.price), lat: Number(r.lat), lng: Number(r.lng), m: s.lat != null ? metres(s.lat, s.lng, Number(r.lat), Number(r.lng)) : null }));
}

/** What is on their screen, for the AI: no names, only areas and rounded distances. '' when nothing is. */
export async function placeFacts(phone: string): Promise<string> {
  const side = (p: Person) => { const s = sideOf(p.lat, p.lng, 'en'); return `${distText(p.m)} away${s ? `, ${s.area} side (landmark: ${s.mark})` : ''}`; };
  const { free, matched } = await peopleOf(phone);
  if (free.length) return `Free for them now, in the order shown: ${free.slice(0, 3).map((p, i) => `${i + 1}) ${side(p)}`).join('; ')}`;
  if (matched) return `The one arranged comes from ${side(matched)}`;
  const houses = await housesOf(phone);
  return houses.length ? `Houses shown (straight-line distances): ${houses.slice(0, 3).map((h, i) => `${i + 1}) ${nearLine(nearbyOf(h.lat, h.lng, 3), 'en')}`).join('; ')}` : '';
}

setPlaceFacts(placeFacts);

const FAR = /\bhow (far|close|near)\b|\b(which|who)\b.{0,15}\b(nearest|closest|near(er)? (to )?me)\b|\bdistance\b|\bhow (many|much) (km|kms|kilo ?met\w*)\b|\b(e?vv?[ae]l+[ao]v?u?|yevlo|evlo|evalo) (dh?oo?ram|thoo?ram|km)\b|\bdh?ooram\b|தூரம்|எத்தனை கி/i;
const LANDMARK = /\bland ?marks?\b|\b(which|what) (area|side|place|locality)\b.{0,20}\b(he|she|they|worker|shop|from|is it|house)\b|\bwhere\b.{0,25}\bfrom\b|\benga(irundhu| irundhu| irunthu)\b|எங்கிருந்து|எந்த பகுதி/i;
const AROUND = /\bnear(by| ?by|est)?\b|\bclose (by|to)\b|\baround (it|there|here|that|this|the)\b|\bwalkable\b|\b(benefits?|facilit\w+|advantages?|good area|what('?s| is) (there|special))\b|\bpakkath\w*|அருகில்|பக்கத்தில்|வசதி/i;
const NEW_SEARCH = /\b(need|want|looking|search|find|show|cheaper|other|another|more|venum|vendum|book|call|cancel)\b|வேண்டும்|வேணும்/i;
const PEOPLE = /\b(workers?|plumbers?|electricians?|carpenters?|painters?|mechanics?|shops?|persons?|people|guys?|he|she|they|him|her)\b|வேலையா|கடை|அவர்/i;
const HOUSES = /\b(house|home|flat|property|plot|place|room|veedu|it)\b|வீடு|வீட்/i;
const which = (text: string): number | undefined => {
  const m = /\b(?:(first|1st)|(second|2nd)|(third|3rd)|(?:number|no\.?|option|house)\s*([1-3]))\b/i.exec(text);
  return !m ? undefined : m[1] ? 0 : m[2] ? 1 : m[3] ? 2 : Number(m[4]) - 1;
};

async function aboutPeople(ctx: Ctx, list: Person[], key: 'far_free_end' | 'far_match_end'): Promise<void> {
  const words = ctx.text.toLowerCase().match(/[\p{L}\p{M}\p{N}']+/gu) ?? [];
  const own = list.filter((p) => words.some((w) => w.length > 2 && named(w, p.name)));
  const n = which(ctx.text);
  const say = own.length ? own : n !== undefined && list[n] ? [list[n]!] : [...list].sort((a, b) => a.m - b.m);
  const lines = say.map((p) => {
    const s = sideOf(p.lat, p.lng, ctx.lang);
    return ctx.t(s ? 'far_person' : 'far_person_plain', { name: p.name, distance: distText(p.m, ctx.lang), area: s?.area ?? '', mark: s?.mark ?? '' });
  });
  await ctx.reply(`${lines.join('\n')}\n\n${ctx.t(key)}`);
}

async function aboutHouses(ctx: Ctx, all: House[]): Promise<boolean> {
  const n = which(ctx.text), list = n !== undefined && all[n] ? [all[n]!] : all;
  const asked = spotAsked(ctx.text);
  const lines = list.map((h) => {
    const head = `${all.indexOf(h) + 1}. ${titleOf(h as any, ctx.lang)} · ${formatPrice(h.price, h.purpose, ctx.lang)}`;
    if (asked) {
      const near = asked.spot ? { spot: asked.spot, m: metres(h.lat, h.lng, asked.spot.lat, asked.spot.lng) } : nearestOf(h.lat, h.lng, asked.kinds!);
      if (near) return `${head}\n${ctx.t('far_spot', { spot: spotName(near.spot, ctx.lang), distance: roughly(near.m, ctx.lang) })}`;
    }
    return [head, h.m !== null ? ctx.t('far_house', { distance: distText(h.m, ctx.lang) }) : '', ctx.t('near_line', { list: nearLine(nearbyOf(h.lat, h.lng, 5), ctx.lang) })].filter(Boolean).join('\n');
  });
  await ctx.reply(`${lines.join('\n\n')}\n\n${ctx.t('far_house_end')}`);
  return true;
}

/** A worker or shop asks how far the work is: the job waiting for their answer, else the one they have. */
async function aboutJob(ctx: Ctx): Promise<boolean> {
  const a = (await (await getDb()).query<any>(`select a.id, a.distance_m as m, q.location_name as area, c.name_en, c.name_ta, a.response is null and q.status in ('searching', 'offered') as waiting
    from alerts a join members m on m.id = a.member_id join requests q on q.id = a.request_id join categories c on c.id = q.category_id
    where m.phone = $1 and a.delivery = 'sent' and ((q.status in ('searching', 'offered') and coalesce(a.response, 'available') = 'available') or (q.assigned_alert_id = a.id and q.outcome is null and q.assigned_at > $2))
    order by waiting desc, a.id desc limit 1`, [ctx.phone, new Date(clock.now().getTime() - 3 * 86400_000)])).rows[0];
  if (!a?.area || a.m == null) return false;
  const text = ctx.t('far_job', { category: ctx.lang === 'ta' ? a.name_ta : a.name_en, area: a.area, distance: distText(Number(a.m), ctx.lang) });
  await ctx.reply(!a.waiting ? text : { kind: 'buttons', text: `${text}\n${ctx.t('far_job_ask')}`,
    buttons: [{ id: `job:avail:${a.id}`, title: ctx.t('wn_yes') }, { id: `job:no:${a.id}`, title: ctx.t('wn_no') }] });
  return true;
}

registerSureText(async (ctx) => {
  const s = ctx.text, far = FAR.test(s), mark = LANDMARK.test(s), around = AROUND.test(s) || !!spotAsked(s);
  if ((!far && !mark && !(around && (looksLikeQuestion(s) || /^\W*any\b/i.test(s)))) || s.length > 160) return false;
  if (!far && NEW_SEARCH.test(s)) return false;
  const { free, matched, searching } = await peopleOf(ctx.phone);
  const houses = await housesOf(ctx.phone);
  const people = free.length || matched;
  // on a house search, or words about a house, or a hospital / station: the houses; else the people
  const forHouses = houses.length && (!people || (ctx.state.flow === 'property' && !PEOPLE.test(s)) || (!PEOPLE.test(s) && (HOUSES.test(s) || !!spotAsked(s))));
  if (forHouses) return aboutHouses(ctx, houses);
  if (!far && !mark) return false;
  if (free.length) { await aboutPeople(ctx, free, 'far_free_end'); return true; }
  if (matched) { await aboutPeople(ctx, [matched], 'far_match_end'); return true; }
  if (searching !== undefined) { await ctx.reply(ctx.t(searching ? 'far_searching' : 'far_searching_plain', { km: MATCH_RADIUS_KM, area: searching })); return true; }
  if (far && (await aboutJob(ctx))) return true;
  if (far && PEOPLE.test(s)) { await ctx.reply(ctx.t('far_general', { km: MATCH_RADIUS_KM })); return true; }
  return false;
}, 9);
