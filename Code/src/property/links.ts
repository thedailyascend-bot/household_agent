// Private house links. A property search sends each seeker short links instead of photos and details in
// the chat; the page (website/house.ts) shows the photos and details, and has "Choose this house".
// - The token is 24 random characters, made for ONE seeker and ONE listing: not the Property ID, so other
//   houses' pages cannot be guessed, and a link forwarded to someone else still chooses for its own seeker.
// - Links expire after LINK_DAYS and stop at once when the listing ends or its lister is no longer verified,
//   except a house the seeker chose: its page (photos, details, contact) stays KEEP_CHOSEN_DAYS after choosing.
// - Choosing shows the seeker the lister's contact (on the page and in their chat) and only tells the lister
//   that someone chose it. At most ENQUIRIES_PER_DAY choices a day per seeker (no harvesting of numbers).
import { randomBytes } from 'node:crypto';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { t, type Lang } from '../i18n.js';
import { referableSql } from '../members/members.js';
import { send } from '../messaging/outbox.js';
import { BADGE } from '../privacy/policy.js';
import { enquire, filesOf, formatPrice, titleOf, type PType, type Purpose } from './listings.js';

export const LINK_DAYS = 7;
export const KEEP_CHOSEN_DAYS = 7;
const TOKEN = /^[A-Za-z0-9_-]{24}$/;

// The public address of the house pages: PUBLIC_SITE_URL in production; locally the webhook port the
// server actually listens on (set at start-up), so a link opens on this computer.
let localBase = '';
export function setLocalLinkBase(url: string): void { localBase = url.replace(/\/+$/, ''); }
/** The public site address (house and profile pages). */
export const siteBase = () => config.siteUrl || localBase;
export const linkUrl = (token: string) => `${siteBase()}/h/${token}`;

/** A link for this seeker to this listing (the same one again while it is valid). */
export async function makeLink(listingId: number, seekerPhone: string, distanceM: number | null): Promise<string> {
  const db = await getDb();
  const now = clock.now();
  const old = (await db.query<{ token: string }>(
    'select token from property_links where listing_id = $1 and seeker_phone = $2 and expires_at > $3 order by created_at desc limit 1',
    [listingId, seekerPhone, now])).rows[0];
  if (old) {
    if (distanceM !== null) await db.query('update property_links set distance_m = $2 where token = $1', [old.token, distanceM]);
    return linkUrl(old.token);
  }
  const token = randomBytes(18).toString('base64url'); // 24 characters, 144 random bits
  await db.query(
    'insert into property_links (token, listing_id, seeker_phone, distance_m, created_at, expires_at) values ($1, $2, $3, $4, $5, $6)',
    [token, listingId, seekerPhone, distanceM, now, new Date(now.getTime() + LINK_DAYS * 86400_000)]);
  return linkUrl(token);
}

export interface HousePage {
  token: string; lang: Lang; seekerPhone: string; distanceM: number | null; chosen: boolean;
  /** The listing has ended since it was chosen; the page stays for the seeker until KEEP_CHOSEN_DAYS after choosing. */
  ended: boolean;
  listing: { id: number; propertyId: string; purpose: Purpose; ptype: PType; bhk: number | null; price: number;
    sizeSqft: number | null; area: string | null; description: string | null; role: string; photos: number };
}
export type LinkState = { kind: 'missing' } | { kind: 'expired'; lang: Lang } | { kind: 'gone'; lang: Lang; propertyId: string } | { kind: 'ok'; page: HousePage };

/** Looks a link up for its page. Unknown and malformed tokens are 'missing' (the page answers 404). */
export async function openLink(token: string, opts: { markOpened?: boolean } = {}): Promise<LinkState> {
  if (!TOKEN.test(token)) return { kind: 'missing' };
  const db = await getDb();
  const r = (await db.query<any>(
    `select k.token, k.seeker_phone, k.distance_m, k.expires_at, k.chosen_at, c.lang,
            l.id, l.property_id, l.purpose, l.ptype, l.bhk, l.price, l.size_sqft, l.area, l.description, l.status, m.role,
            (l.status = 'active' and ${referableSql('m')}) as live, ${referableSql('m')} as referable
     from property_links k join contacts c on c.phone = k.seeker_phone
       join listings l on l.id = k.listing_id join members m on m.id = l.member_id
     where k.token = $1`, [token])).rows[0];
  if (!r) return { kind: 'missing' };
  const lang: Lang = r.lang === 'ta' ? 'ta' : 'en';
  const now = clock.now().getTime();
  // Kept only while the lister is still verified (a suspended lister's pages stop at once, chosen or not).
  const kept = !!r.chosen_at && r.referable && now < new Date(r.chosen_at).getTime() + KEEP_CHOSEN_DAYS * 86400_000;
  if (new Date(r.expires_at).getTime() <= now && !kept) return { kind: 'expired', lang };
  if (!r.live && !kept) return { kind: 'gone', lang, propertyId: r.property_id };
  if (opts.markOpened) await db.query('update property_links set opened_at = coalesce(opened_at, $2) where token = $1', [token, clock.now()]);
  return { kind: 'ok', page: {
    token, lang, seekerPhone: r.seeker_phone, distanceM: r.distance_m === null ? null : Number(r.distance_m), chosen: !!r.chosen_at, ended: !r.live,
    listing: { id: Number(r.id), propertyId: r.property_id, purpose: r.purpose, ptype: r.ptype, bhk: r.bhk, price: Number(r.price),
      sizeSqft: r.size_sqft === null ? null : Number(r.size_sqft), area: r.area, description: r.description, role: r.role,
      photos: (await filesOf(Number(r.id), 'photo')).length },
  } };
}

/** The n-th photo of a link's listing, while the link is valid. */
export async function linkPhoto(token: string, n: number): Promise<string | undefined> {
  const s = await openLink(token);
  if (s.kind !== 'ok') return undefined;
  return (await filesOf(s.page.listing.id, 'photo'))[n];
}

export type ChooseResult =
  | { kind: 'missing' | 'expired' | 'gone' | 'limit' | 'own' }
  | { kind: 'ok'; lister: { name: string; phone: string; role: string }; delivered: boolean };

/** "Choose this house": the seeker gets the lister's contact (page + chat); the lister is told only that someone chose it. */
export async function chooseByLink(token: string): Promise<ChooseResult> {
  const s = await openLink(token);
  if (s.kind !== 'ok') return { kind: s.kind };
  const { page } = s;
  if (page.ended) return { kind: 'gone' }; // a page kept after choosing cannot choose again
  const r = await enquire(page.listing.id, page.seekerPhone);
  if (r.kind !== 'ok') return { kind: r.kind };
  const db = await getDb();
  await db.query('update property_links set chosen_at = coalesce(chosen_at, $2) where token = $1', [token, clock.now()]);
  if (!r.repeat) {
    const lang = page.lang;
    const vars = {
      pid: r.listing.propertyId, title: titleOf(r.listing, lang), price: formatPrice(r.listing.price, r.listing.purpose, lang),
      name: r.lister.name, by: t(lang, r.lister.role === 'broker' ? 'by_broker' : 'by_owner'), phone: r.lister.phone, badge: BADGE,
    };
    // Kept in their chat too; tagged with the lister's ref, so it leaves the chat if the lister deletes their data.
    await send(page.seekerPhone, { kind: 'text', text: t(lang, r.delivered ? 'p_chosen' : 'p_chosen_failed', vars) }, { aboutRef: r.lister.contactRef });
  }
  return { kind: 'ok', lister: { name: r.lister.name, phone: r.lister.phone, role: r.lister.role }, delivered: r.delivered };
}

/** The contact on a chosen house's page (also after the listing has ended, while the page is kept). */
export async function chosenContact(page: HousePage): Promise<{ name: string; phone: string; role: string; delivered: boolean } | undefined> {
  const db = await getDb();
  const r = (await db.query<any>(
    `select m.phone, m.role, coalesce(m.business_name, m.full_name) as name,
            (select e.delivery from enquiries e where e.listing_id = l.id and e.seeker_phone = $2 limit 1) as delivery
     from listings l join members m on m.id = l.member_id where l.id = $1`, [page.listing.id, page.seekerPhone])).rows[0];
  if (!r) return undefined;
  return { name: r.name, phone: '+' + String(r.phone).replace(/^(\d{2})(\d{5})(\d+)$/, '$1 $2 $3'), role: r.role, delivered: r.delivery === 'sent' };
}
