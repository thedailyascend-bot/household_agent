// A first message that already says everything ("I want a plumber in Ambattur", "2 BHK for rent in Padi under 15k")
// gets its result at once: how many verified people, shops or houses there are near that area. Shown with the
// privacy notice, before "I agree", so it is only a count: no names or numbers, nobody is asked, nothing is saved.
// The same words are replayed after "I agree" (privacy/consent.ts) and start the real search.
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { t, type Lang, type TextKey } from '../i18n.js';
import { doesSql, referableSql } from '../members/members.js';
import { MATCH_RADIUS_KM } from '../privacy/policy.js';
import { formatPrice, searchListings } from '../property/listings.js';
import { readPropertyText } from '../property/readText.js';
import type { Place } from '../services/places.js';
import { keywordUnderstander, type Module } from '../services/understand.js';

/** Someone offering work or looking for a job, not asking for a worker. */
const NOT_A_CUSTOMER = /\b(i am an?|i'?m an?|join|register|jobs?|vacancy|salary)\b|சேர|வேலை தேடு/i;

async function countNear(module: Module, slug: string, place: Place, phone: string): Promise<{ n: number; name_en: string; name_ta: string } | undefined> {
  const db = await getDb();
  const r = (await db.query<{ n: number; name_en: string; name_ta: string }>(
    `select c.name_en, c.name_ta, (select count(*)::int from members m where ${referableSql('m')} and m.role = $3 and ${doesSql('m', 'c.id')}
        and m.phone <> $4 and (m.off_until is null or m.off_until <= $5)
        and st_dwithin(m.location, st_setsrid(st_makepoint($6, $7), 4326)::geography, $8)) as n
     from categories c where c.slug = $1 and c.module = $2`,
    [slug, module, module === 'shop' ? 'shop' : 'worker', phone, clock.now(), place.lng, place.lat, MATCH_RADIUS_KM * 1000])).rows[0];
  return r && { ...r, n: Number(r.n) };
}

/** The result line for a complete first message, or undefined when something is missing or unclear. No AI. */
export async function firstLook(text: string, lang: Lang, phone: string): Promise<string | undefined> {
  if (NOT_A_CUSTOMER.test(text)) return undefined;
  const p = readPropertyText(text);
  if (p) {
    if ((p.want !== 'rent' && p.want !== 'buy') || !p.place) return undefined;
    const purpose = p.want === 'rent' ? 'rent' : 'sale';
    const found = await searchListings({ purpose, ptype: p.ptype, bhk: p.bhk, budget: p.budget, lat: p.place.lat, lng: p.place.lng, area: p.place.name }, phone);
    if (!found.length) return t(lang, 'first_none_property', { area: p.place.name });
    return t(lang, 'first_found_property', { n: found.length, area: p.place.name, price: formatPrice(Math.min(...found.map((l) => Number(l.price))), purpose, lang) });
  }
  const u = await keywordUnderstander.understand(text);
  if (!u || 'ambiguous' in u || 'property' in u || !u.place) return undefined;
  const c = await countNear(u.module, u.categorySlug, u.place, phone);
  if (!c) return undefined;
  const key = `first_${c.n ? 'found' : 'none'}_${u.module}` as TextKey;
  return t(lang, key, { n: c.n, area: u.place.name, category: lang === 'ta' ? c.name_ta : c.name_en });
}
