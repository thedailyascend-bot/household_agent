// Property (PDF p2, p8): verified owners and brokers list; seekers search and choose a house on its
// private page (links.ts). Only listers who are referable RIGHT NOW appear (referableSql at query time).
// Seekers see the area only (no pin, no number) until they choose; then they get the lister's contact.
// The seeker's own name and number are never given to owners or brokers: the lister is only told that
// someone chose the house. Every choice is logged by ref.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { config, filesDir, uploadsDir } from '../config.js';
import { getDb, type Tx } from '../db/index.js';
import { t, type Lang, type TextKey } from '../i18n.js';
import { cancelJobs, enqueue, registerJobHandler } from '../jobs/queue.js';
import { send } from '../messaging/outbox.js';
import { templateMessage } from '../messaging/templates.js';
import { referableSql } from '../members/members.js';
import { registerDeletionHook } from '../privacy/delete.js';
import { profilePhotoFiles } from '../members/profilePhoto.js';
import { BADGE, MATCH_RADIUS_KM } from '../privacy/policy.js';
import { renderSheet } from './sheet.js';
import { brokerPrivileges, release } from '../billing/billing.js';
import { WALLET } from '../billing/rules.js';
import { scoresFor } from '../safety/score.js';

export const LISTING_DAYS = 60;
export const ENQUIRIES_PER_DAY = 5;
export const LEAD_BROKERS = 3;
/** A search keeps this many matches; seekers see them 3 at a time ("More options"). */
export const SEARCH_MAX = 30;
export type Purpose = 'rent' | 'sale';
export type PType = 'house' | 'flat' | 'plot' | 'commercial';

// ---- what billing decides (Phase 8): one function each. Billing off: every broker gets everything. ----
/** Broker listings are shown first (PDF p8: priority placement; free tier: no priority). */
export async function hasPriority(db: Tx, m: { id: number; role: string }): Promise<boolean> {
  return m.role === 'broker' && (await brokerPrivileges(db, Number(m.id))).priority;
}
/** Pushed leads: 'full' (contact included), 'teaser' (wallet: unlock for ₹25), or 'none' (free tier, PDF p8). */
export async function leadMode(db: Tx, m: { id: number }): Promise<'full' | 'teaser' | 'none'> {
  return (await brokerPrivileges(db, Number(m.id))).leads;
}
/** How many active listings a member may have (PDF p8: free broker tier 3). */
export async function listingLimit(db: Tx, m: { id: number; role: string }): Promise<number> {
  return m.role === 'broker' ? (await brokerPrivileges(db, Number(m.id))).listingLimit : Infinity;
}

export interface Listing {
  id: number; ref: string; property_id: string; member_id: number; purpose: Purpose; ptype: PType; bhk: number | null;
  price: number; size_sqft: number | null; description: string | null; area: string | null; status: 'active' | 'expired' | 'closed';
  published_at: Date; expires_at: Date; closed_at: Date | null;
}

// ---- formatting ----
export function formatPrice(rupees: number, purpose: Purpose, lang: Lang): string {
  const n = Number(rupees);
  const amount = n >= 1e7 ? `₹${+(n / 1e7).toFixed(2)} crore` : n >= 1e5 ? `₹${+(n / 1e5).toFixed(2)} lakh` : `₹${n.toLocaleString('en-IN')}`;
  return purpose === 'rent' ? `${amount} ${t(lang, 'per_month')}` : amount;
}

/** "15000", "15,000", "15k", "45 lakh", "45L", "1.2 crore", "1.2cr" -> rupees. */
export function parsePrice(text: string): number | undefined {
  const s = text.toLowerCase().replace(/[₹,\s]|rs\.?|rupees?/g, '');
  const m = /^(\d+(?:\.\d+)?)(k|thousand|l|lakh|lakhs|lac|lacs|cr|crore|crores)?$/.exec(s);
  if (!m) return undefined;
  const mult = { k: 1e3, thousand: 1e3, l: 1e5, lakh: 1e5, lakhs: 1e5, lac: 1e5, lacs: 1e5, cr: 1e7, crore: 1e7, crores: 1e7 }[m[2] ?? ''] ?? 1;
  const v = Math.round(Number(m[1]) * mult);
  return v > 0 && v < 1e11 ? v : undefined;
}

const UNITS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, eighteen: 18 };
const TENS: Record<string, number> = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
const AROUND = /\b(?:around|about|approx(?:imately)?|up ?to|under|below|max(?:imum)?|less than|within|between|from|to|and|or|rs|rupees?|inr|per month|a month|monthly|month|pm|only|negotiable|nego|sir|madam|my|our|budget|rent|price|is|its|i|we|can|pay|ok|okay|near|the|not|no|more|than)\b|[₹\/.,\-–+~]/g;
/** An amount as people say it when we ask for one: "around 15k", "15 to 20k" (the most they can pay), "fifteen thousand".
 *  A small number alone is thousands for rent and lakhs for a sale: nobody means a rent of 15 rupees. */
export function readAmount(text: string, purpose?: Purpose): number | undefined {
  const s = text.toLowerCase().replace(/\s*(?:ஆயிரம்|\baayiram\b|\bayiram\b)/g, 'k').replace(/\s*(?:லட்சம்|லட்சத்)/g, ' lakh').replace(/\s*கோடி/g, ' crore').replace(new RegExp(`\\b(${Object.keys(TENS).join('|')})[ -]?(${Object.keys(UNITS).slice(0, 9).join('|')})?\\b`, 'g'), (_m, a, b) => String(TENS[a]! + (UNITS[b] ?? 0)))
    .replace(new RegExp(`\\b(${Object.keys(UNITS).join('|')})\\b`, 'g'), (w) => String(UNITS[w]));
  const AMOUNT = /(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|lakhs?|lacs?|l|crores?|cr)?(?![\p{L}\d])/gu;
  const all = [...s.matchAll(AMOUNT)];
  if (!all.length || all.length > 2 || s.replace(AMOUNT, ' ').replace(AROUND, ' ').trim()) return undefined;
  const last = all.at(-1)!, n = Number(last[1]!.replace(/,/g, ''));
  if (!last[2] && n < 1000 && purpose) {
    if (purpose === 'rent' ? n < 2 : n < 10) return undefined; // "1" says nothing: asked again
    if (purpose === 'sale') return n * 1e5;
    if (n < 100) return n * 1000;
  }
  return parsePrice(`${n}${last[2] ?? ''}`);
}

/** "900 sqft approx", "about 900", "2 grounds", "5 cents": square feet. */
export function readSize(text: string): number | undefined {
  const m = /^(?:\W|\b(?:about|around|approx(?:imately)?|nearly|it is|its|size|is)\b)*(\d[\d,]*(?:\.\d+)?)\s*(sq\.?\s*(?:ft|feet|foot)\.?|square\s*(?:ft|feet|foot)|sqft|sft|feet|ft|சதுர அடி|grounds?|cents?|acres?)?(?:\W|\b(?:about|approx(?:imately)?|only|sir|madam|super|built|builtup|up|area|carpet)\b)*$/i.exec(text.trim());
  if (!m) return undefined;
  const unit = (m[2] ?? '').toLowerCase(), n = Math.round(Number(m[1]!.replace(/,/g, '')) * (unit.startsWith('ground') ? 2400 : unit.startsWith('cent') ? 435.6 : unit.startsWith('acre') ? 43560 : 1));
  return n > 0 && n <= 1e7 ? n : undefined;
}

export function titleOf(l: Pick<Listing, 'purpose' | 'ptype' | 'bhk'>, lang: Lang): string {
  const kind = t(lang, `type_${l.ptype}` as TextKey);
  return `${l.bhk ? `${l.bhk === 4 ? '4+' : l.bhk} BHK ` : ''}${kind} · ${t(lang, l.purpose === 'rent' ? 'for_rent' : 'for_sale')}`;
}

const areaCode = () => (config.launchArea.replace(/[^A-Za-z]/g, '').slice(0, 3) || 'HH').toUpperCase();
const dateText = (d: Date) => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

// ---- who may list ----
/** The phone's referable owner or broker membership (broker preferred), or undefined. */
export async function listerFor(phone: string): Promise<{ id: number; ref: string; role: string } | undefined> {
  const db = await getDb();
  return (await db.query<any>(
    `select m.id, m.ref, m.role from members m where m.phone = $1 and m.role in ('owner', 'broker') and ${referableSql('m')}
     order by (m.role = 'broker') desc limit 1`, [phone])).rows[0];
}

// ---- going live ----
type LiveHook = (listingId: number) => Promise<void>;
const liveHooks: LiveHook[] = [];
/** Called when a listing goes live (published, or paid for): property alerts use it. */
export function onListingLive(h: LiveHook): void { liveHooks.push(h); }
export async function listingLive(listingId: number): Promise<void> {
  for (const h of liveHooks) await h(listingId).catch((e) => console.error('Listing live hook failed:', (e as Error).message));
}

// ---- publish ----
export interface NewListing {
  memberId: number; purpose: Purpose; ptype: PType; bhk?: number; price: number; sizeSqft?: number; description?: string;
  lat: number; lng: number; area: string; photos: string[]; listerPhone: string;
  /** Owner billing on (PDF p8: ₹99 per listing): the listing waits for the payment, then goes live for 60 days. */
  awaitPayment?: boolean;
}

export async function publish(n: NewListing): Promise<Listing> {
  const db = await getDb();
  const now = clock.now();
  const expires = new Date(now.getTime() + LISTING_DAYS * 86400_000);
  mkdirSync(filesDir(), { recursive: true });
  const listing = await db.transaction(async (tx) => {
    const seq = Number((await tx.query<{ n: number }>("select nextval('property_seq')::int as n")).rows[0].n);
    const l = (await tx.query<Listing>(
      `insert into listings (ref, property_id, member_id, purpose, ptype, bhk, price, size_sqft, description, location, area, status, published_at, expires_at, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, st_setsrid(st_makepoint($10, $11), 4326)::geography, $12, $15, $13, $14, $13, $13) returning *`,
      [`l_${randomUUID().slice(0, 12)}`, `${areaCode()}-${seq}`, n.memberId, n.purpose, n.ptype, n.bhk ?? null, n.price, n.sizeSqft ?? null,
        n.description || null, n.lng, n.lat, n.area, now, expires, n.awaitPayment ? 'awaiting_payment' : 'active'])).rows[0];
    for (const p of n.photos.slice(0, 3)) {
      const name = path.basename(p);
      await tx.query("insert into listing_files (listing_id, kind, file, created_at) values ($1, 'photo', $2, $3)", [l.id, name, now]);
      // The chat record no longer points at the chat copy (it moves to the listing's own folder).
      await tx.query(`update messages set body = jsonb_build_object('kind', 'image', 'private', true, 'purpose', 'listing')
                      where phone = $1 and kind = 'image' and body->>'file' = $2`, [n.listerPhone, name]);
    }
    if (!n.awaitPayment) await enqueue({ type: 'listing.expire', key: `listing:${l.ref}:expire`, runAt: expires, payload: { listingId: l.id } }, tx);
    const m = (await tx.query<{ ref: string }>('select ref from members where id = $1', [n.memberId])).rows[0];
    await audit({ actor: m?.ref ?? 'member', action: 'listing.published', subjectRef: l.ref, data: { propertyId: l.property_id, purpose: n.purpose, ptype: n.ptype } }, tx);
    return l;
  });
  for (const p of n.photos.slice(0, 3)) {
    const from = path.join(uploadsDir(), path.basename(p));
    if (existsSync(from)) renameSync(from, path.join(filesDir(), path.basename(p)));
  }
  if (listing.status === 'active') await listingLive(Number(listing.id));
  return listing;
}

/** (Re)builds the PDF sheet. Returns the file name, or undefined if it could not be made. */
export async function buildSheet(listingId: number, lang: Lang = 'en'): Promise<string | undefined> {
  const db = await getDb();
  const l = (await db.query<Listing & { role: string }>(
    'select l.*, m.role from listings l join members m on m.id = l.member_id where l.id = $1', [listingId])).rows[0];
  if (!l) return undefined;
  const photo = (await db.query<{ file: string }>("select file from listing_files where listing_id = $1 and kind = 'photo' order by id limit 1", [l.id])).rows[0];
  try {
    const file = await renderSheet({
      propertyId: l.property_id, title: titleOf(l, 'en'), price: formatPrice(l.price, l.purpose, 'en'),
      size: l.size_sqft ? `${Number(l.size_sqft).toLocaleString('en-IN')} sq ft` : undefined, area: l.area ?? '-',
      description: l.description ?? undefined, listedBy: `${BADGE} ${l.role === 'broker' ? 'broker' : 'owner'}`,
      validUntil: dateText(l.expires_at), photoFile: photo?.file,
    });
    await db.query("delete from listing_files where listing_id = $1 and kind = 'sheet'", [l.id]);
    await db.query("insert into listing_files (listing_id, kind, file, created_at) values ($1, 'sheet', $2, $3)", [l.id, file, clock.now()]);
    return file;
  } catch (e: any) {
    console.error(`Sheet for ${l.property_id} failed: ${e.message}`);
    return undefined;
  }
}

// ---- lookups ----
export async function byPropertyId(pid: string): Promise<(Listing & { lister_phone: string; role: string; referable: boolean }) | undefined> {
  const db = await getDb();
  return (await db.query<any>(
    `select l.*, m.phone as lister_phone, m.role, (${referableSql('m')}) as referable
     from listings l join members m on m.id = l.member_id where upper(l.property_id) = upper($1)`, [pid])).rows[0];
}

export async function filesOf(listingId: number, kind: 'photo' | 'sheet'): Promise<string[]> {
  const db = await getDb();
  return (await db.query<{ file: string }>('select file from listing_files where listing_id = $1 and kind = $2 order by id', [listingId, kind])).rows.map((r) => r.file);
}

const unlink = (files: string[]) => files.forEach((f) => { try { rmSync(path.join(filesDir(), path.basename(f)), { force: true }); } catch { /* ignore */ } });

// ---- edit ----
/** A change to a listing from "Edit" in My listings: one thing at a time. */
export interface ListingEdit {
  price?: number; bhk?: number; size?: number | null; description?: string | null;
  place?: { lat: number; lng: number; area: string }; photos?: string[];
}
/** Saves the change (not for a closed listing). New photos replace the old ones. False if not possible. */
export async function editListing(listingId: number, e: ListingEdit, actor: string, listerPhone: string): Promise<boolean> {
  const db = await getDb();
  const now = clock.now();
  let old: string[] = [];
  const ok = await db.transaction(async (tx) => {
    const l = (await tx.query<{ ref: string }>("select ref from listings where id = $1 and status <> 'closed'", [listingId])).rows[0];
    if (!l) return false;
    const sets: string[] = [];
    const vals: unknown[] = [listingId, now];
    const put = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
    if (e.price !== undefined) put('price', e.price);
    if (e.bhk !== undefined) put('bhk', e.bhk);
    if (e.size !== undefined) put('size_sqft', e.size);
    if (e.description !== undefined) put('description', e.description || null);
    if (e.place) {
      put('area', e.place.area);
      vals.push(e.place.lng, e.place.lat);
      sets.push(`location = st_setsrid(st_makepoint($${vals.length - 1}, $${vals.length}), 4326)::geography`);
    }
    if (sets.length) await tx.query(`update listings set ${sets.join(', ')}, updated_at = $2 where id = $1`, vals);
    if (e.photos?.length) {
      old = (await tx.query<{ file: string }>("delete from listing_files where listing_id = $1 and kind = 'photo' returning file", [listingId])).rows.map((r) => r.file);
      for (const p of e.photos.slice(0, 3)) {
        const name = path.basename(p);
        await tx.query("insert into listing_files (listing_id, kind, file, created_at) values ($1, 'photo', $2, $3)", [listingId, name, now]);
        await tx.query(`update messages set body = jsonb_build_object('kind', 'image', 'private', true, 'purpose', 'listing')
                        where phone = $1 and kind = 'image' and body->>'file' = $2`, [listerPhone, name]);
      }
    }
    await audit({ actor, action: 'listing.edited', subjectRef: l.ref, data: { fields: Object.keys(e) } }, tx);
    return true;
  });
  if (!ok) return false;
  if (e.photos?.length) {
    mkdirSync(filesDir(), { recursive: true });
    for (const p of e.photos.slice(0, 3)) {
      const from = path.join(uploadsDir(), path.basename(p));
      if (existsSync(from)) renameSync(from, path.join(filesDir(), path.basename(p)));
    }
    unlink(old.filter((f) => !e.photos!.some((p) => path.basename(p) === f)));
  }
  return true;
}

// ---- close / renew / expire ----
export async function closeListing(listingId: number, actor: string): Promise<boolean> {
  const db = await getDb();
  let files: string[] = [];
  const ok = await db.transaction(async (tx) => {
    const l = (await tx.query<Listing>("update listings set status = 'closed', closed_at = $2, updated_at = $2 where id = $1 and status <> 'closed' returning *", [listingId, clock.now()])).rows[0];
    if (!l) return false;
    await cancelJobs(`listing:${l.ref}:expire`, tx);
    // The photos go now, unless someone chose it recently: their page shows it for 7 days after choosing
    // (the daily sweep removes closed listings with their photos after 30 days).
    const chosen = (await tx.query("select 1 from property_links where listing_id = $1 and chosen_at > $2 limit 1",
      [l.id, new Date(clock.now().getTime() - 7 * 86400_000)])).rows.length;
    if (!chosen) files = (await tx.query<{ file: string }>('delete from listing_files where listing_id = $1 returning file', [l.id])).rows.map((r) => r.file);
    await audit({ actor, action: 'listing.closed', subjectRef: l.ref, data: { propertyId: l.property_id } }, tx);
    return true;
  });
  unlink(files);
  return ok;
}

export async function renewListing(listingId: number, actor: string): Promise<Date | undefined> {
  const db = await getDb();
  const until = new Date(clock.now().getTime() + LISTING_DAYS * 86400_000);
  return db.transaction(async (tx) => {
    const l = (await tx.query<Listing>(
      "update listings set status = 'active', expires_at = $2, updated_at = $3 where id = $1 and status in ('active', 'expired') returning *",
      [listingId, until, clock.now()])).rows[0];
    if (!l) return undefined;
    await cancelJobs(`listing:${l.ref}:expire`, tx);
    await enqueue({ type: 'listing.expire', key: `listing:${l.ref}:expire`, runAt: until, payload: { listingId: l.id } }, tx);
    await audit({ actor, action: 'listing.renewed', subjectRef: l.ref, data: { propertyId: l.property_id } }, tx);
    return until;
  });
}

registerJobHandler('listing.expire', async (p) => {
  const db = await getDb();
  const l = (await db.query<any>(
    `update listings l set status = 'expired', updated_at = $2 from members m
     where l.id = $1 and l.status = 'active' and l.expires_at <= $2 and m.id = l.member_id
     returning l.ref, l.property_id, m.phone, (select lang from contacts where phone = m.phone) as lang`, [p.listingId, clock.now()])).rows[0];
  if (!l) return; // renewed, closed or deleted meanwhile
  await audit({ actor: 'system', action: 'listing.expired', subjectRef: l.ref, data: { propertyId: l.property_id } });
  await send(l.phone, templateMessage('listing_expired', l.lang ?? 'en', [l.property_id]));
});

// ---- search ----
export interface Search { purpose: Purpose; ptype?: PType; bhk?: number; budget?: number; lat: number; lng: number; area: string; radiusKm?: number }
/** The whole service area ("around Chennai", "anywhere"). */
export const CITY_RADIUS_KM = 40;

export async function searchListings(s: Search, seekerPhone: string): Promise<Array<Listing & { distance_m: number; role: string }>> {
  const db = await getDb();
  const rows = (await db.query<any>(
    `select l.*, m.role, round(st_distance(l.location, st_setsrid(st_makepoint($1, $2), 4326)::geography))::int as distance_m
     from listings l join members m on m.id = l.member_id
     where l.status = 'active' and ${referableSql('m')} and l.purpose = $3
       and ($4::text is null or l.ptype = $4) and ($5::int is null or (case when $5 >= 4 then l.bhk >= 4 else l.bhk = $5 end))
       and ($6::bigint is null or l.price <= $6) and m.phone <> $7
       and st_dwithin(l.location, st_setsrid(st_makepoint($1, $2), 4326)::geography, $8)`,
    [s.lng, s.lat, s.purpose, s.ptype ?? null, s.bhk ?? null, s.budget ?? null, seekerPhone, (s.radiusKm ?? MATCH_RADIUS_KM) * 1000])).rows;
  // Priority placement first, then nearest, then newest.
  const prio = new Map<number, boolean>();
  for (const r of rows) prio.set(Number(r.id), await hasPriority(db, { id: r.member_id, role: r.role }));
  return rows.sort((a, b) => Number(prio.get(Number(b.id))) - Number(prio.get(Number(a.id))) || a.distance_m - b.distance_m
    || new Date(b.published_at).getTime() - new Date(a.published_at).getTime()).slice(0, SEARCH_MAX);
}

/** How a close option differs from what was asked (empty for an exact match). */
export type Diff = { k: 'bhk'; bhk: number } | { k: 'price'; over: number } | { k: 'ptype'; ptype: PType } | { k: 'far' };
export type SearchOption = Listing & { distance_m: number; role: string; diff: Diff[] };

export const NEAR_RADIUS_KM = 8;  // a close option may be a little further away than an exact match (MATCH_RADIUS_KM)
export const OVER_BUDGET = 0.25;  // and up to 25% above the budget
const MAX_DIFFS = 2;              // and differ in at most 2 ways
const ROOM_TYPES: PType[] = ['house', 'flat'];

/** Exact matches first; then close options (no AI, plain rules): one bedroom more or fewer, up to 25% over budget,
 *  a house for a flat (or the other way), up to 8 km away. Fewest differences first, then nearest. Rent and sale never mix. */
export async function searchWithAlternatives(s: Search, seekerPhone: string): Promise<SearchOption[]> {
  const exact = await searchListings(s, seekerPhone);
  const seen = new Set(exact.map((l) => Number(l.id)));
  const types = !s.ptype ? null : ROOM_TYPES.includes(s.ptype) ? ROOM_TYPES : [s.ptype];
  const db = await getDb();
  const rows = (await db.query<any>(
    `select l.*, m.role, round(st_distance(l.location, st_setsrid(st_makepoint($1, $2), 4326)::geography))::int as distance_m
     from listings l join members m on m.id = l.member_id
     where l.status = 'active' and ${referableSql('m')} and l.purpose = $3 and m.phone <> $4
       and st_dwithin(l.location, st_setsrid(st_makepoint($1, $2), 4326)::geography, $5)
       and ($6::text[] is null or l.ptype = any($6)) and ($7::bigint is null or l.price <= $7)`,
    [s.lng, s.lat, s.purpose, seekerPhone, Math.max(NEAR_RADIUS_KM, s.radiusKm ?? 0) * 1000, types, s.budget ? Math.round(s.budget * (1 + OVER_BUDGET)) : null])).rows;
  const near: SearchOption[] = [];
  for (const r of rows) {
    if (seen.has(Number(r.id))) continue;
    const diff: Diff[] = [];
    if (s.bhk) {
      const bhk = r.bhk == null ? null : Number(r.bhk);
      const fits = bhk != null && (s.bhk >= 4 ? bhk >= 4 : bhk === s.bhk);
      if (!fits) {
        if (bhk == null || Math.abs(Math.min(bhk, 4) - Math.min(s.bhk, 4)) > 1) continue;
        diff.push({ k: 'bhk', bhk });
      }
    }
    if (s.ptype && r.ptype !== s.ptype) diff.push({ k: 'ptype', ptype: r.ptype });
    if (s.budget && Number(r.price) > s.budget) diff.push({ k: 'price', over: Number(r.price) - s.budget });
    if (r.distance_m > (s.radiusKm ?? MATCH_RADIUS_KM) * 1000) diff.push({ k: 'far' });
    if (diff.length && diff.length <= MAX_DIFFS) near.push({ ...r, diff });
  }
  near.sort((a, b) => a.diff.length - b.diff.length || a.distance_m - b.distance_m);
  if (exact.length || near.length) return [...exact.map((l) => ({ ...l, diff: [] as Diff[] })), ...near].slice(0, SEARCH_MAX);
  return widerOptions(s, seekerPhone, types);
}

/** Ambattur, Ambattur Estate, Mogappair, Padi, Korattur and Avadi are one neighbourhood: a last resort reaches this far. */
export const WIDE_RADIUS_KM = 15;
const WIDE_SHOWN = 2;
/** Nothing exact or close: rather than "no listing", the 1 or 2 most like what they asked for in the neighbourhood
 *  (same rent or sale, a house for a flat at most), however they differ; each line says how. */
async function widerOptions(s: Search, seekerPhone: string, types: PType[] | null): Promise<SearchOption[]> {
  const db = await getDb();
  const rows = (await db.query<any>(
    `select l.*, m.role, round(st_distance(l.location, st_setsrid(st_makepoint($1, $2), 4326)::geography))::int as distance_m
     from listings l join members m on m.id = l.member_id
     where l.status = 'active' and ${referableSql('m')} and l.purpose = $3 and m.phone <> $4
       and st_dwithin(l.location, st_setsrid(st_makepoint($1, $2), 4326)::geography, $5)
       and ($6::text[] is null or l.ptype = any($6))`,
    [s.lng, s.lat, s.purpose, seekerPhone, Math.max(WIDE_RADIUS_KM, s.radiusKm ?? 0) * 1000, types])).rows;
  const scored = rows.map((r) => {
    const diff: Diff[] = [];
    let cost = 0;
    const bhk = r.bhk == null ? null : Number(r.bhk);
    if (s.bhk && bhk != null && !(s.bhk >= 4 ? bhk >= 4 : bhk === s.bhk)) { diff.push({ k: 'bhk', bhk }); cost += Math.abs(Math.min(bhk, 4) - Math.min(s.bhk, 4)); }
    if (s.ptype && r.ptype !== s.ptype) { diff.push({ k: 'ptype', ptype: r.ptype }); cost += 1; }
    if (s.budget && Number(r.price) > s.budget) { diff.push({ k: 'price', over: Number(r.price) - s.budget }); cost += 4 * (Number(r.price) - s.budget) / s.budget; }
    if (r.distance_m > (s.radiusKm ?? MATCH_RADIUS_KM) * 1000) { diff.push({ k: 'far' }); cost += r.distance_m / 10_000; }
    return { ...r, diff, cost } as SearchOption & { cost: number };
  });
  scored.sort((a, b) => a.cost - b.cost || a.distance_m - b.distance_m);
  return scored.slice(0, WIDE_SHOWN).map(({ cost: _c, ...l }) => (l.diff.length ? l : { ...l, diff: [{ k: 'far' } as Diff] }));
}

export async function logNoListing(s: Search): Promise<void> {
  const db = await getDb();
  await db.query(
    `insert into demand_log (module, category_id, area, grid_lat, grid_lng, reason, rounds, created_at, details)
     values ('property', null, $1, round($2::numeric, 2), round($3::numeric, 2), 'no_listing', 0, $4, $5)`,
    [s.area, s.lat, s.lng, clock.now(), JSON.stringify({ purpose: s.purpose, ptype: s.ptype ?? null, bhk: s.bhk ?? null, budget: s.budget ?? null,
      summary: `${s.purpose}${s.ptype ? ' ' + s.ptype : ''}${s.bhk ? ' ' + s.bhk + 'BHK' : ''}` })]);
}

/** Verified brokers near a search who take pushed leads (the count is stated before the seeker opts in).
 *  The best-scored brokers within the radius go first (nearer first on a tie); new brokers start at the average. */
export async function brokersNear(s: Search, seekerPhone: string, tx?: Tx): Promise<Array<{ id: number; phone: string; ref: string; role: string; mode: 'full' | 'teaser' }>> {
  const db = tx ?? (await getDb());
  const rows = (await db.query<any>(
    `select m.id, m.phone, m.ref, m.role from members m
     where m.role = 'broker' and ${referableSql('m')} and m.phone <> $3 and m.location is not null
       and st_dwithin(m.location, st_setsrid(st_makepoint($1, $2), 4326)::geography, $4)
     order by st_distance(m.location, st_setsrid(st_makepoint($1, $2), 4326)::geography), m.id limit 50`,
    [s.lng, s.lat, seekerPhone, MATCH_RADIUS_KM * 1000])).rows;
  const score = await scoresFor(db, rows.map((r: any) => Number(r.id)));
  const at = new Map(rows.map((r: any, i: number) => [Number(r.id), i]));
  rows.sort((a: any, b: any) => (score.get(Number(b.id))?.total ?? 0) - (score.get(Number(a.id))?.total ?? 0) || at.get(Number(a.id))! - at.get(Number(b.id))!);
  const out: Array<{ id: number; phone: string; ref: string; role: string; mode: 'full' | 'teaser' }> = [];
  for (const r of rows) {
    const mode = await leadMode(db, r);
    if (mode !== 'none') out.push({ ...r, id: Number(r.id), mode });
    if (out.length >= LEAD_BROKERS) break;
  }
  return out;
}

// ---- enquiry ----
export type EnquiryResult =
  | { kind: 'limit' } | { kind: 'gone' } | { kind: 'own' }
  | { kind: 'ok'; delivered: boolean; repeat: boolean; lister: { name: string; phone: string; role: string; contactRef: string };
      listing: { id: number; propertyId: string; purpose: Purpose; ptype: PType; bhk: number | null; price: number } };

export async function enquire(listingId: number, seekerPhone: string): Promise<EnquiryResult> {
  const db = await getDb();
  const now = clock.now();
  const l = (await db.query<any>(
    `select l.id, l.ref, l.property_id, l.purpose, l.ptype, l.bhk, l.price, m.phone, m.role, coalesce(m.business_name, m.full_name) as name, k.ref as contact_ref, k.lang
     from listings l join members m on m.id = l.member_id join contacts k on k.phone = m.phone
     where l.id = $1 and l.status = 'active' and ${referableSql('m')}`, [listingId])).rows[0];
  if (!l) return { kind: 'gone' };
  if (l.phone === seekerPhone) return { kind: 'own' };
  const phoneText = (p: string) => '+' + p.replace(/^(\d{2})(\d{5})(\d+)$/, '$1 $2 $3');
  const lister = { name: l.name, phone: phoneText(l.phone), role: l.role, contactRef: l.contact_ref };
  const listing = { id: Number(l.id), propertyId: l.property_id, purpose: l.purpose, ptype: l.ptype, bhk: l.bhk, price: Number(l.price) };
  // One choice per person per listing: choosing again just shows the contact again; the lister is not told twice.
  const before = (await db.query<{ delivery: string }>('select delivery from enquiries where listing_id = $1 and seeker_phone = $2 limit 1', [l.id, seekerPhone])).rows[0];
  if (before) return { kind: 'ok', delivered: before.delivery === 'sent', repeat: true, listing, lister };
  const today = (await db.query<{ n: number }>('select count(*)::int as n from enquiries where seeker_phone = $1 and created_at > $2',
    [seekerPhone, new Date(now.getTime() - 86400_000)])).rows[0].n;
  if (Number(today) >= ENQUIRIES_PER_DAY) return { kind: 'limit' };
  const seeker = (await db.query<any>('select ref from contacts where phone = $1', [seekerPhone])).rows[0];
  // The lister is told THAT someone chose it, never who: no name, no number.
  const status = await send(l.phone, templateMessage('listing_chosen', l.lang, [l.property_id, titleOf(l, l.lang)], ['prop:mine']));
  await db.query('insert into enquiries (listing_id, seeker_phone, delivery, created_at) values ($1, $2, $3, $4)', [l.id, seekerPhone, status, now]);
  await audit({ actor: seeker?.ref ?? 'seeker', action: 'listing.chosen', subjectRef: l.ref, data: { propertyId: l.property_id, delivery: status } });
  return { kind: 'ok', delivered: status === 'sent', repeat: false, listing, lister };
}

// ---- broker lead ----
/** The customer is asked how it went this long after brokers get their lead. */
export const LEAD_FOLLOWUP_MS = 24 * 3600_000;

/** "for rent · flat · 2 BHK" in the reader's language. */
export function leadWhat(l: { purpose: string; ptype?: string | null; bhk?: number | null }, lang: Lang): string {
  return `${t(lang, l.purpose === 'rent' ? 'for_rent' : 'for_sale')}${l.ptype ? ' · ' + t(lang, `type_${l.ptype}` as TextKey) : ''}${l.bhk ? ` · ${l.bhk === 4 ? '4+' : l.bhk} BHK` : ''}`;
}

export async function pushLead(s: Search, seekerPhone: string): Promise<{ asked: number; delivered: number }> {
  const db = await getDb();
  const seeker = (await db.query<any>('select ref, display_name from contacts where phone = $1', [seekerPhone])).rows[0];
  const brokers = await brokersNear(s, seekerPhone);
  if (!brokers.length) return { asked: 0, delivered: 0 };
  const lead = (await db.query<{ id: number; ref: string }>(
    `insert into leads (ref, seeker_phone, purpose, ptype, bhk, budget, area, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id, ref`,
    [`ld_${randomUUID().slice(0, 12)}`, seekerPhone, s.purpose, s.ptype ?? null, s.bhk ?? null, s.budget ?? null, s.area, clock.now()])).rows[0];
  const phoneText = '+' + seekerPhone.replace(/^(\d{2})(\d{5})(\d+)$/, '$1 $2 $3');
  let delivered = 0;
  for (const b of brokers) {
    const lang: Lang = (await db.query<any>('select lang from contacts where phone = $1', [b.phone])).rows[0]?.lang ?? 'en';
    const what = leadWhat(s, lang);
    const budget = s.budget ? formatPrice(s.budget, s.purpose, lang) : '-';
    // A wallet broker first gets a teaser (no contact); the contact is released, and charged, when they unlock it.
    const status = b.mode === 'teaser'
      ? await send(b.phone, templateMessage('lead_teaser', lang, [what, s.area, budget, String(WALLET.broker)], [`lead:unlock:${lead.id}`]))
      : await send(b.phone, templateMessage('broker_lead', lang, [what, s.area, budget, seeker?.display_name || t(lang, 'customer'), phoneText]), { aboutRef: seeker?.ref });
    await db.query('insert into lead_recipients (lead_id, member_id, delivery, unlocked_at) values ($1, $2, $3, $4)',
      [lead.id, b.id, status, b.mode === 'full' ? clock.now() : null]);
    if (b.mode === 'full') await db.transaction((tx) => release(tx, b.id, `lead:${lead.id}`).then(() => undefined));
    if (status === 'sent') delivered++;
  }
  await audit({ actor: seeker?.ref ?? 'seeker', action: 'lead.pushed', subjectRef: lead.ref, data: { brokers: brokers.map((b) => b.ref), delivered } });
  // 24 hours later: "Did you find a place?" (only if a broker actually got it).
  if (delivered) await enqueue({ type: 'lead.followup', key: `lead:${lead.ref}:followup`, delayMs: LEAD_FOLLOWUP_MS, payload: { leadId: lead.id } });
  return { asked: brokers.length, delivered };
}

// ---- deletion and retention ----
registerDeletionHook(async (person) => {
  if (!person.memberIds.length) return;
  const db = await getDb();
  // Their listings go with their membership (database cascade); the files and timers must go too.
  const ls = (await db.query<{ id: number; ref: string }>('select id, ref from listings where member_id = any($1::bigint[])', [person.memberIds])).rows;
  for (const l of ls) await cancelJobs(`listing:${l.ref}:expire`);
  const files = (await db.query<{ file: string }>('select f.file from listing_files f join listings l on l.id = f.listing_id where l.member_id = any($1::bigint[])', [person.memberIds])).rows.map((r) => r.file);
  unlink(files);
});

/** Called by the daily retention sweep: closed/expired listings after 30 days, and stray files. */
export async function sweepListings(now: Date, days: number): Promise<{ listings: number; strayFiles: number }> {
  const db = await getDb();
  const old = (await db.query<{ id: number; ref: string }>(
    // Ended listings, and listings whose one-time fee was never paid, after `days` (with their photos).
    "select id, ref from listings where status in ('closed', 'expired', 'awaiting_payment') and updated_at < $1", [new Date(now.getTime() - days * 86400_000)])).rows;
  for (const l of old) {
    const files = (await db.query<{ file: string }>('delete from listing_files where listing_id = $1 returning file', [l.id])).rows.map((r) => r.file);
    await db.query('delete from listings where id = $1', [l.id]);
    unlink(files);
  }
  // Expired house links are kept a while (an old link says "expired" rather than "not found"), then removed.
  await db.query('delete from property_links where expires_at < $1', [new Date(now.getTime() - days * 86400_000)]);
  let stray = 0;
  if (existsSync(filesDir())) {
    // request photos older than 30 days go (the request itself stays, without it)
    await db.query('update requests set photo = null where photo is not null and created_at < $1', [new Date(now.getTime() - 30 * 86400_000)]);
    const known = new Set([...(await db.query<{ file: string }>('select file from listing_files')).rows.map((r) => r.file), ...(await profilePhotoFiles()),
      ...(await db.query<{ photo: string }>('select photo from requests where photo is not null')).rows.map((r) => r.photo)]);
    for (const f of readdirSync(filesDir())) {
      const full = path.join(filesDir(), f);
      if (!known.has(f) && Date.now() - statSync(full).mtimeMs > 3600_000) { rmSync(full, { force: true }); stray++; }
    }
  }
  return { listings: old.length, strayFiles: stray };
}
