// Property in chat (PDF p2, p8).
//  List (verified owner/broker): rent or sell -> type -> bedrooms -> price -> size -> pin -> photos -> one line -> publish
//    -> Property ID + PDF sheet with QR, live 60 days. CLOSE / RENEW / SHEET <ID>.
//  Search (anyone): type -> bedrooms -> budget -> area -> 3 private house links (More options: the next 3)
//    -> the page shows photos and details -> Choose -> the seeker gets the lister's contact; the lister is only
//    told that someone chose it (never the seeker's name or number). Seekers' details never go to brokers.
//  PROPERTY <ID> (from the QR) sends that listing's private link.
import { chooseRole } from './register.js';
import { norm, registerChoice, registerCommand, registerDirectText, registerFlow, registerSureText, route, setNeedStarter, skippable, type Ctx } from '../conversation/router.js';
import { getDb } from '../db/index.js';
import type { Lang, TextKey } from '../i18n.js';
import { send } from '../messaging/outbox.js';
import { ownerMustPay } from '../billing/billing.js';
import { clock } from '../clock.js';
import { createPayment } from '../billing/payments.js';
import { LISTING_FEE } from '../billing/rules.js';
import { BADGE } from '../privacy/policy.js';
import {
  CITY_RADIUS_KM, buildSheet, byPropertyId, closeListing, editListing, formatPrice, listerFor, listingLimit,
  logNoListing, parsePrice, publish, readAmount, readSize, renewListing, searchListings, searchWithAlternatives, titleOf, type Diff, type ListingEdit, type PType, type Purpose, type Search,
  type SearchOption,
} from '../property/listings.js';
import { makeLink } from '../property/links.js';
import { askOtherArea, askWhere, lastAreaOf } from '../conversation/askWhere.js';
import { nearbyOf, nearLine } from '../services/nearby.js';
import { LIMITS } from '../messaging/validate.js';
import { changesSomething, readPropertyText, readSearchChange, type PropertyRead, type PropertyWant } from '../property/readText.js';
import { offer, PROBE, registerAction } from '../conversation/actions.js';
import { areaOf, findPlace } from '../services/places.js';
import { oneLine } from '../services/understand.js';

const TYPES: PType[] = ['house', 'flat', 'plot', 'commercial'];
const hasRooms = (t?: string) => !t || t === 'house' || t === 'flat';
const cut = (s: string, n: number) => ([...s].length > n ? [...s].slice(0, n - 1).join('') + '…' : s);
const dist = (m: number) => (m < 1000 ? `${Math.max(50, Math.round(m / 50) * 50)} m` : `${(m / 1000).toFixed(1)} km`);
const dateText = (d: Date) => new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

interface Draft {
  mode?: 'list' | 'search'; memberId?: number; purpose?: Purpose; ptype?: PType; bhk?: number; price?: number; size?: number;
  budget?: number; lat?: number; lng?: number; area?: string; photos?: string[]; desc?: string; typeAny?: boolean;
  askedType?: boolean; bhkAsked?: boolean; budgetAsked?: boolean; // search: answered (an answer may be "any")
  radiusKm?: number; // search: further than usual ("around Chennai")
  shown?: number[]; // search: listing ids already sent as links ("More options" sends the next ones)
  editPid?: string; // editing this listing ("Edit" in My listings)
}
const D = (ctx: Ctx) => ({ ...(ctx.state.data as Draft) });

async function go(ctx: Ctx, step: string, d: Draft): Promise<void> {
  await ctx.setState('property', step, d);
  const t = ctx.t;
  switch (step) {
    case 'menu':
      if (await listerFor(ctx.phone)) // verified owners and brokers also manage their listings from here
        return ctx.reply({ kind: 'list', text: t('prop_menu'), buttonLabel: t('menu_button'), sections: [{ rows: [
          { id: 'prop:go:rent', title: t('prop_rent') }, { id: 'prop:go:sale', title: t('prop_buy') },
          { id: 'prop:go:list', title: t('prop_list') }, { id: 'prop:mine', title: t('btn_my_listings') },
        ] }] });
      return ctx.reply({ kind: 'buttons', text: t('prop_menu'), buttons: [
        { id: 'prop:go:rent', title: t('prop_rent') }, { id: 'prop:go:sale', title: t('prop_buy') }, { id: 'prop:go:list', title: t('prop_list') },
      ] });
    case 'l_purpose':
      return ctx.reply({ kind: 'buttons', text: t('l_ask_purpose'), buttons: [{ id: 'prop:lp:rent', title: t('btn_rent_out') }, { id: 'prop:lp:sale', title: t('btn_sell') }] });
    case 's_type': // asked in words first; the list only when their answer did not say it
      if (!d.askedType) { await ctx.setState('property', step, { ...d, askedType: true }); return ctx.reply(t(d.purpose === 'rent' ? 's_ask_type_rent' : 's_ask_type_buy')); }
      // falls through
    case 'l_type':
      return ctx.reply({ kind: 'list', text: t(step === 'l_type' ? 'l_ask_type' : 's_ask_type'), buttonLabel: t('menu_button'), sections: [{ rows: [
        ...(step === 's_type' ? [{ id: 'prop:t:any', title: t('type_any') }] : []),
        ...TYPES.map((x) => ({ id: `prop:t:${x}`, title: t(`type_${x}` as TextKey) })),
      ] }] });
    case 'l_bhk': case 's_bhk':
      return ctx.reply({ kind: 'buttons', text: t(step === 's_bhk' ? 's_ask_bhk' : 'l_ask_bhk'), buttons: [1, 2, 3].map((n) => ({ id: `prop:b:${n}`, title: `${n} BHK` })) });
    case 'l_price':
      return ctx.reply(t(d.purpose === 'rent' ? 'l_ask_price_rent' : 'l_ask_price_sale'));
    case 's_budget':
      return ctx.reply(t(d.purpose === 'rent' ? 's_ask_budget_rent' : 's_ask_budget_sale'));
    case 'l_size':
      return ctx.reply(skippable(ctx, t('l_ask_size')));
    case 'l_where':
      return ctx.reply({ kind: 'location_request', text: t('l_ask_where') });
    case 's_where':
      return askWhere(ctx, lookingFor(ctx, d), 'prop:where:last');
    case 'l_photos':
      return ctx.reply({ kind: 'buttons', text: t('l_ask_photos'), buttons: [{ id: 'prop:ph:done', title: t('btn_done') }, { id: 'prop:ph:skip', title: t('btn_skip') }] });
    case 'l_desc':
      return ctx.reply(skippable(ctx, t('l_ask_desc')));
    case 'l_confirm': {
      const summary = [
        `• ${titleOf({ purpose: d.purpose!, ptype: d.ptype!, bhk: d.bhk ?? null }, ctx.lang)}`,
        `• ${formatPrice(d.price!, d.purpose!, ctx.lang)}`,
        d.size ? `• ${d.size.toLocaleString('en-IN')} sq ft` : '',
        `• ${d.area}`, `• 📷 ${d.photos?.length ?? 0}`, d.desc ? `• ${d.desc}` : '',
      ].filter(Boolean).join('\n');
      return ctx.reply({ kind: 'buttons', text: t('l_confirm', { summary }), buttons: [{ id: 'prop:publish', title: t('btn_publish') }, { id: 'prop:restart', title: t('btn_restart') }] });
    }
  }
}

/** Someone with a house to list who has not joined: the two ways to join that fit, never the whole list of roles. */
const askLister = (ctx: Ctx) => ctx.reply({ kind: 'buttons', text: ctx.t('prop_not_member'), buttons: [
  { id: 'prop:join:owner', title: ctx.t('role_owner') }, { id: 'prop:join:broker', title: ctx.t('role_broker') }, { id: 'nav:menu', title: ctx.t('btn_menu') }] });
registerChoice('prop:join:', (ctx, id) => chooseRole(ctx, id.endsWith('broker') ? 'broker' : 'owner'));
// "i have own house, want to give it for rent, how": theirs to list, said outright
registerSureText(async (ctx) => {
  if (!/\b(my|our|own|i have|we have|en|enga)\b|என்|எங்க/i.test(ctx.text)) return false;
  const r = readPropertyText(ctx.text);
  return (r?.want === 'rent_out' || r?.want === 'sell') && startFromRead(ctx, r);
}, 14);

/** "rent out my 2bhk for 12000": the price they said, when it can be a rent or a sale price. Else it is asked. */
const askedPrice = (w: 'rent_out' | 'sell', n?: number) => (n && (w === 'rent_out' ? n >= 500 && n < 1_000_000 : n >= 100_000) ? n : undefined);
/** The price question, or the size when they already said the price (it is shown, and can be changed, before publishing). */
const priceNext = (d: Draft) => (d.price ? 'l_size' : 'l_price');
async function startListing(ctx: Ctx, known: Draft = {}): Promise<void> {
  const m = await listerFor(ctx.phone);
  if (!m) { await ctx.clearState(); return askLister(ctx); }
  const db = await getDb();
  const active = Number((await db.query<{ n: number }>("select count(*)::int as n from listings where member_id = $1 and status = 'active'", [m.id])).rows[0].n);
  if (active >= (await listingLimit(db, m))) { await ctx.clearState(); return ctx.reply(ctx.t('prop_limit')); }
  const d: Draft = { mode: 'list', memberId: Number(m.id), photos: [], ...known };
  // what they already said is kept: "rent out my 2 BHK flat" starts at the price
  if (!d.purpose) return go(ctx, 'l_purpose', d);
  if (!d.ptype) return go(ctx, 'l_type', d);
  if (hasRooms(d.ptype) && !d.bhk) return go(ctx, 'l_bhk', d);
  return go(ctx, priceNext(d), d);
}

/**
 * A typed property request ("need house for rent", "2bhk flat vaadagaiku Padi la 15k") goes straight to
 * what is missing. A search asks only for the area (anything not said means "any"); with the area in the
 * message the results come at once. No AI: the words are read here.
 */
export async function startFromText(ctx: Ctx, text: string, want?: PropertyWant): Promise<boolean> {
  const r: PropertyRead | null = readPropertyText(text) ?? (want ? { want, place: findPlace(text) } : null);
  if (!r) return false;
  return startFromRead(ctx, { ...r, want: want ?? r.want });
}

/** A house request already read (by the AI or the words): asks only what it did not say, else the results. */
export async function startFromRead(ctx: Ctx, r: PropertyRead): Promise<boolean> {
  const w = r.want;
  if (w === 'rent_out' || w === 'sell') {
    await startListing(ctx, { purpose: w === 'rent_out' ? 'rent' : 'sale', ptype: r.ptype, bhk: hasRooms(r.ptype) ? r.bhk : undefined, price: askedPrice(w, r.budget) });
    return true;
  }
  // a detail added to the search being set up ("2 bedrooms", "under 15k"): what was said before is kept
  const was = D(ctx);
  const old: Draft = ctx.state.flow === 'property' && was.mode === 'search' && was.purpose === (w === 'rent' ? 'rent' : 'sale') && (ctx.state.step !== 'results' || r.change) ? { ...was, shown: undefined, ...(r.place ? { radiusKm: undefined } : {}) } : {}; // also after the results: "padi", "2 bhk then"
  const ptype = r.ptype ?? old.ptype;
  const d: Draft = { ...old, mode: 'search', purpose: w === 'rent' ? 'rent' : 'sale', ptype, bhk: hasRooms(ptype) ? r.bhk ?? old.bhk : undefined, budget: r.budget ?? old.budget,
    ...(r.place ? { lat: r.place.lat, lng: r.place.lng, area: r.place.name } : {}) };
  // what the sentence did not say is asked, in the usual order; what it did say is never asked again
  await nextSearchStep(ctx, d);
  return true;
}

/** The first thing a search still needs (type, bedrooms, budget, area), else the results. */
async function nextSearchStep(ctx: Ctx, d: Draft): Promise<void> {
  if (!d.ptype && !d.typeAny) return go(ctx, 's_type', d);
  if (hasRooms(d.ptype) && d.bhk === undefined && !d.bhkAsked) return go(ctx, 's_bhk', d);
  if (d.budget === undefined && !d.budgetAsked) return go(ctx, 's_budget', d);
  if (d.lat === undefined || d.lng === undefined || !d.area) return go(ctx, 's_where', d);
  return showResults(ctx, d);
}

/** "a 2 BHK flat to rent, up to ₹15,000 / month" */
function lookingFor(ctx: Ctx, d: Draft): string {
  const kind = d.ptype ? ctx.t(`type_${d.ptype}` as TextKey) : ctx.t('prop_a_place');
  const rooms = d.bhk ? `${d.bhk === 4 ? '4+' : d.bhk} BHK ` : '';
  const budget = d.budget ? ctx.t('prop_up_to', { price: formatPrice(d.budget, d.purpose!, ctx.lang) }) : '';
  return ctx.t(d.purpose === 'rent' ? 'prop_what_rent' : 'prop_what_buy', { what: `${rooms}${kind}`, budget });
}

/** Where: a pin (area = nearest locality, never the pin's label) or a typed locality. */
function place(ctx: Ctx): { lat: number; lng: number; area: string } | undefined {
  if (ctx.inbound.kind === 'location') return { lat: ctx.inbound.lat, lng: ctx.inbound.lng, area: areaOf(ctx.inbound.lat, ctx.inbound.lng) ?? 'Chennai' }; // outside the areas we know: never called Ambattur
  const p = ctx.inbound.kind === 'text' ? findPlace(ctx.inbound.text) : undefined;
  return p ? { lat: p.lat, lng: p.lng, area: p.name } : undefined;
}

/** Typed answers to the short house questions: "flat", "2", "3 bedrooms", "4 or 5", "any". */
const ANY_WORD = /^\W*(any(thing| ?one| type| size)?|either|no preference|all|edhuvaanalum|ethuvanalum|edhuvum|எதுவும்|எதுவானாலும்)\b|^(எதுவும்|எதுவானாலும்)/i;
const readType = (s: string): string => (/\b(flat|apartment)s?\b|ஃப்ளாட்|அபார்ட்/i.test(s) ? 'flat' : /\b(plot|land|manai|ground)\b|மனை|நிலம்/i.test(s) ? 'plot'
  : /\b(shop|office|commercial|godown)\b|கடை|அலுவலக/i.test(s) ? 'commercial' : /\b(house|home|villa|individual|independent|veedu|vidu)\b|வீடு/i.test(s) ? 'house' : '');
const ROOM_WORDS: Record<string, string> = { one: '1', single: '1', two: '2', double: '2', three: '3', four: '4' };
/** "under 10000", "10000 குள்ள": the amount in a short answer. */
const payIn = (s: string): number | undefined => { const n = /\d[\d,.]*\s*(k|lakhs?|lacs?|crores?|cr|லட்சம்|கோடி)?(?![\d])/i.exec(s)?.[0]; return (n && parsePrice(n.trim())) || undefined; };
function readRooms(s: string): string {
  if (ANY_WORD.test(s)) return 'any';
  if (s.length > 40 || s.includes('?')) return '';
  const n = /(?<![\d,])([1-9])(?![\d,])/.exec(s)?.[1] ?? ROOM_WORDS[/\b(one|single|two|double|three|four)\b/i.exec(s)?.[1]?.toLowerCase() ?? ''] ?? '';
  return n ? String(Math.min(4, Number(n))) : '';
}
/** What a typed answer to "what kind of place?" says: null when it names nothing we can search for. */
function readSearch(d: Draft, text: string): PropertyRead | null {
  const want: PropertyWant = d.purpose === 'sale' ? 'buy' : 'rent';
  const r = readPropertyText(`${text} ${want === 'rent' ? 'for rent' : 'to buy'}`);
  const ptype = r?.ptype ?? ((readType(text) || undefined) as PType | undefined);
  const known = ptype || r?.bhk || r?.budget || r?.place;
  return known ? { ...(r ?? {}), want, ptype: ptype ?? (r?.bhk ? undefined : ptype) } as PropertyRead : null;
}

async function handle(ctx: Ctx): Promise<void> {
  const d = D(ctx);
  const id = ctx.inbound.kind === 'choice' ? ctx.inbound.id : '';
  const text = ctx.inbound.kind === 'text' ? ctx.inbound.text.trim() : '';
  const step = ctx.state.step ?? 'menu';

  switch (step) {
    case 'menu':
      if (id === 'prop:go:list') return startListing(ctx);
      if (id === 'prop:go:rent' || id === 'prop:go:sale') return go(ctx, 's_type', { mode: 'search', purpose: id.endsWith('rent') ? 'rent' : 'sale' });
      if (text && (await startFromText(ctx, text))) return; // "2bhk for rent in Padi" typed at the property menu
      return go(ctx, 'menu', d);

    // ---- listing ----
    case 'l_purpose':
      if (id !== 'prop:lp:rent' && id !== 'prop:lp:sale') return go(ctx, step, d);
      return go(ctx, 'l_type', { ...d, purpose: id.endsWith('rent') ? 'rent' : 'sale' });
    case 'l_type': {
      const x = (id ? id.replace('prop:t:', '') : readType(text)) as PType;
      if (!TYPES.includes(x)) return go(ctx, step, d);
      return go(ctx, hasRooms(x) ? 'l_bhk' : priceNext(d), { ...d, ptype: x });
    }
    case 'l_bhk': {
      const n = id ? Number(id.replace('prop:b:', '')) : Number(readRooms(text));
      if (![1, 2, 3, 4].includes(n)) return go(ctx, step, d);
      return go(ctx, priceNext(d), { ...d, bhk: n });
    }
    case 'l_price': {
      const p = readAmount(text, d.purpose);
      if (!p) { await ctx.reply(ctx.t('l_bad_price')); return; }
      return go(ctx, 'l_size', { ...d, price: p });
    }
    case 'l_size': {
      const n = text === '-' ? undefined : readSize(text);
      if (text !== '-' && !n) { await ctx.reply(skippable(ctx, ctx.t('l_bad_size'))); return; }
      return go(ctx, 'l_where', { ...d, size: n });
    }
    case 'l_where': {
      const p = place(ctx);
      if (!p) return go(ctx, step, d);
      return go(ctx, 'l_photos', { ...d, ...p });
    }
    case 'l_photos': {
      if (ctx.inbound.kind === 'image') {
        const photos = [...(d.photos ?? []), ctx.inbound.file].slice(0, 3);
        await ctx.setState('property', 'l_photos', { ...d, photos });
        if (photos.length >= 3) return go(ctx, 'l_desc', { ...d, photos });
        return ctx.reply(ctx.t('l_photo_ok', { n: photos.length }));
      }
      if (id === 'prop:ph:done' || id === 'prop:ph:skip') return go(ctx, 'l_desc', { ...d, photos: id.endsWith('skip') ? [] : d.photos });
      return go(ctx, step, d);
    }
    case 'l_desc':
      if (!text) return go(ctx, step, d);
      return go(ctx, 'l_confirm', { ...d, desc: text === '-' ? '' : oneLine(text) });
    case 'l_confirm': {
      if (id === 'prop:restart') return startListing(ctx);
      if (id !== 'prop:publish') return go(ctx, step, d);
      const m = await listerFor(ctx.phone);
      if (!m || Number(m.id) !== d.memberId) { await ctx.clearState(); return askLister(ctx); }
      await ctx.clearState();
      // House owners pay ₹99 per listing once owner billing is on (PDF p8); brokers are covered by their plan.
      const db = await getDb();
      const ownerPays = m.role === 'owner' && (await ownerMustPay(db, Number(m.id)));
      const l = await publish({ memberId: d.memberId!, purpose: d.purpose!, ptype: d.ptype!, bhk: d.bhk, price: d.price!, sizeSqft: d.size,
        description: d.desc, lat: d.lat!, lng: d.lng!, area: d.area!, photos: d.photos ?? [], listerPhone: ctx.phone, awaitPayment: ownerPays });
      if (ownerPays) {
        const p = await createPayment(Number(m.id), 'listing', LISTING_FEE, Number(l.id));
        return ctx.reply(ctx.t('l_pay', { pid: l.property_id, amount: `₹${LISTING_FEE}`, url: p.url }));
      }
      await ctx.reply({ kind: 'buttons', text: ctx.t('l_published', { pid: l.property_id, date: dateText(l.expires_at) }),
        buttons: [{ id: 'prop:mine', title: ctx.t('btn_my_listings') }, { id: 'nav:menu', title: ctx.t('btn_menu') }] });
      return sendSheet(ctx, Number(l.id), l.property_id);
    }

    // ---- edit a listing (one thing at a time) ----
    case 'e_price': {
      const p = readAmount(text);
      if (!p) { await ctx.reply(ctx.t('l_bad_price')); return; }
      return saveEdit(ctx, d, { price: p });
    }
    case 'e_bhk': {
      const n = Number(id.replace('prop:b:', ''));
      if (![1, 2, 3, 4].includes(n)) return askEdit(ctx, d.editPid!, 'bhk');
      return saveEdit(ctx, d, { bhk: n });
    }
    case 'e_size': {
      if (id === 'prop:same') { await ctx.clearState(); return ctx.reply(ctx.t('ed_unchanged', { pid: d.editPid! })); }
      const n = text === '-' ? null : readSize(text) ?? 0;
      if (n === 0) return askEdit(ctx, d.editPid!, 'size');
      return saveEdit(ctx, d, { size: n });
    }
    case 'e_where': {
      const p = place(ctx);
      if (!p) return askEdit(ctx, d.editPid!, 'where');
      return saveEdit(ctx, d, { place: p });
    }
    case 'e_photos': {
      if (ctx.inbound.kind === 'image') {
        const photos = [...(d.photos ?? []), ctx.inbound.file].slice(0, 3);
        await ctx.setState('property', 'e_photos', { ...d, photos });
        if (photos.length >= 3) return saveEdit(ctx, d, { photos });
        return ctx.reply(ctx.t('l_photo_ok', { n: photos.length }));
      }
      if (id === 'prop:ph:done' && d.photos?.length) return saveEdit(ctx, d, { photos: d.photos });
      if (id === 'prop:ph:skip' || id === 'prop:ph:done') { await ctx.clearState(); return ctx.reply(ctx.t('ed_unchanged', { pid: d.editPid! })); }
      return askEdit(ctx, d.editPid!, 'photos');
    }
    case 'e_desc':
      if (id === 'prop:same') { await ctx.clearState(); return ctx.reply(ctx.t('ed_unchanged', { pid: d.editPid! })); }
      if (!text) return askEdit(ctx, d.editPid!, 'desc');
      return saveEdit(ctx, d, { description: text === '-' ? null : oneLine(text) });

    // ---- search ----
    case 's_type': {
      const said = text && ANY_WORD.test(text) ? null : text ? readSearch(d, text) : null;
      if (said) return void (await startFromRead(ctx, said)); // "2 bhk flat in Padi under 15000": everything at once
      const x = text ? (ANY_WORD.test(text) ? 'any' : '') : id.replace('prop:t:', '');
      if (x !== 'any' && !TYPES.includes(x as PType)) return go(ctx, step, d);
      const ptype = x === 'any' ? undefined : (x as PType);
      return nextSearchStep(ctx, { ...d, ptype, typeAny: !ptype, ...(hasRooms(ptype) ? {} : { bhk: undefined }) });
    }
    case 's_bhk': {
      const x = id ? id.replace('prop:b:', '') : readRooms(text);
      const pay = !x && text ? payIn(text) : undefined; // "under 10000" here is the rent: kept, and the bedrooms asked again
      if (pay && pay >= 1000) { await ctx.setState('property', step, { ...d, budget: pay, budgetAsked: true }); return go(ctx, step, { ...d, budget: pay, budgetAsked: true }); }
      if (x !== 'any' && ![1, 2, 3, 4].includes(Number(x))) return go(ctx, step, d);
      return nextSearchStep(ctx, { ...d, bhk: x === 'any' ? undefined : Number(x), bhkAsked: true });
    }
    case 's_budget': {
      const any = text === '-' || ANY_WORD.test(text) || /^(any|anything|no budget|no limit|not sure|(?:i )?(?:don'?t|do not) know|skip|edhuvaanalum|ethuvanalum|எதுவானாலும்)\b/i.test(text);
      const b = any ? undefined : readAmount(text, d.purpose);
      if (!any && !b) {
        // an area instead of a budget ("Korattur"): no budget, and that area
        const p = place(ctx);
        if (p && !/\d/.test(text)) return nextSearchStep(ctx, { ...d, budgetAsked: true, ...p });
        await ctx.reply(ctx.t('l_bad_price')); return;
      }
      return nextSearchStep(ctx, { ...d, budget: b, budgetAsked: true });
    }
    case 's_where': {
      if (id === 'prop:where:other') return askOtherArea(ctx);
      const p = id === 'prop:where:last' ? await lastAreaOf(ctx.phone) : place(ctx);
      if (!p) return go(ctx, step, d);
      return showResults(ctx, { ...d, ...p });
    }
    case 'results':
      // Looking at results and typing a new request ("2bhk for rent in Padi"): start that search at once.
      if (text && (await startFromText(ctx, text))) return;
      if (text && findPlace(text) && text.split(/\s+/).length <= 4 && (await offer(ctx, 'change_search', text))) return; // "padi"
      if (text && STILL_THERE.test(text) && d.shown?.length) {
        const live = Number((await (await getDb()).query<{ n: number }>("select count(*)::int as n from listings where id = any($1::bigint[]) and status = 'active'", [d.shown])).rows[0]!.n);
        if (live < d.shown.length) return showResults(ctx, { ...d, shown: undefined }); // one is gone: what there is now
        return ctx.reply(ctx.t('s_still', { n: live }));
      }
  }
  return go(ctx, 'menu', {});
}

/** "is the first one still available?" */
const STILL_THERE = /\b(available|vacant|still there|still free|not taken|irukk?(a|aa|u)?)\b|இருக்கா|காலியா/i;
const OPTIONS = 3; // houses per message; "More options" sends the next ones

/** A search's draft with its area, as a Search. */
const searchOf = (d: Draft): Search => ({ purpose: d.purpose!, ptype: d.ptype, bhk: d.bhk, budget: d.budget, lat: d.lat!, lng: d.lng!, area: d.area!, radiusKm: d.radiusKm });

/** First results of a search: up to 3 private house links (no photos or details in the chat).
 *  With no exact match, the closest options instead (each says how it differs); "no listing" only when nothing is close. */
async function showResults(ctx: Ctx, d: Draft): Promise<void> {
  const s = searchOf(d);
  const found = await searchWithAlternatives(s, ctx.phone);
  // kept, so a follow-up in words ("same around Chennai", "cheaper ones") changes it without questions
  const db = await getDb();
  await db.query('update contacts set last_property_search = $2 where phone = $1', [ctx.phone,
    JSON.stringify({ purpose: d.purpose, ptype: d.ptype, bhk: d.bhk, budget: d.budget, lat: d.lat, lng: d.lng, area: d.area, radiusKm: d.radiusKm, at: clock.now() })]);
  await ctx.setState('property', 'results', { ...d, shown: [] });
  if (!found.some((l) => !l.diff.length)) await logNoListing(s); // still noted as demand: nothing matched exactly
  if (!found.length) {
    return ctx.reply({ kind: 'buttons', text: ctx.t('s_none', { area: s.area }), buttons: [
      { id: 'act:yes:property_alert:', title: ctx.t('btn_notify_me') }, { id: 'prop:area', title: ctx.t('btn_change_area') }, { id: 'nav:menu', title: ctx.t('btn_menu') }] });
  }
  return sendOptions(ctx, { ...d, shown: [] }, found);
}

/** "Korattur railway station about 1 km, SKS Hospital about 2 km": one line for a house, '' if nothing is near. */
async function nearListing(id: number, lang: Lang): Promise<string> {
  const at = (await (await getDb()).query<{ lat: number; lng: number }>('select st_y(location::geometry) as lat, st_x(location::geometry) as lng from listings where id = $1', [id])).rows[0];
  return at ? nearLine(nearbyOf(Number(at.lat), Number(at.lng), 3), lang) : '';
}
/** The houses in the last message, in order, so "how far is the 2nd one?" is answered (conversation/howFar.ts). */
async function rememberLinks(phone: string, links: number[]): Promise<void> {
  await (await getDb()).query("update contacts set last_property_search = coalesce(last_property_search, '{}'::jsonb) || $2::jsonb where phone = $1", [phone, JSON.stringify({ links, at: clock.now() })]);
}

/** The next 3 not yet shown, nearest first (priority listings first), each as one line and a private link. */
async function sendOptions(ctx: Ctx, d: Draft, found: SearchOption[]): Promise<void> {
  const shown = new Set(d.shown ?? []);
  const next = found.filter((l) => !shown.has(Number(l.id))).slice(0, OPTIONS);
  if (!next.length) {
    return ctx.reply({ kind: 'buttons', text: ctx.t('s_no_more', { area: d.area! }), buttons: [
      { id: 'prop:area', title: ctx.t('btn_change_area') }, { id: 'nav:menu', title: ctx.t('btn_menu') }] });
  }
  const lines: string[] = [], around: string[] = [];
  for (const [i, l] of next.entries()) {
    const url = await makeLink(Number(l.id), ctx.phone, l.distance_m);
    const why = l.diff.length ? `\n(${l.diff.map((x) => diffText(ctx, d, l, x)).join('; ')})` : '';
    lines.push(`${i + 1}. ${titleOf(l, ctx.lang)} · ${formatPrice(l.price, l.purpose, ctx.lang)} · ${dist(l.distance_m)}${why}\n${url}`);
    around.push(await nearListing(Number(l.id), ctx.lang));
  }
  await rememberLinks(ctx.phone, next.map((l) => Number(l.id)));
  const nowShown = [...shown, ...next.map((l) => Number(l.id))];
  await ctx.setState('property', 'results', { ...d, shown: nowShown });
  const left = found.filter((l) => !nowShown.includes(Number(l.id))).length;
  const head = ctx.t(shown.size ? 's_links_more' : found[0]!.diff.length ? 's_close' : 's_links', { n: next.length, area: d.area! });
  // what is near each house goes with it, when it all fits one message; they can always ask
  const say = (l: string[]) => `${head}\n\n${l.join('\n\n')}\n\n${ctx.t('s_links_foot')}`;
  const full = say(lines.map((x, i) => (around[i] ? x.replace(/\n(?=[^\n]*$)/, `\n${ctx.t('near_line', { list: around[i]! })}\n`) : x)));
  await ctx.reply({ kind: 'buttons', text: [...full].length <= LIMITS.interactiveBody ? full : say(lines), buttons: [
    ...(left ? [{ id: 'prop:more', title: ctx.t('btn_more_options') }] : []),
    { id: 'prop:area', title: ctx.t('btn_change_area') },
    // only close options so far: they can be told when an exact match is listed
    found.some((l) => !l.diff.length) ? { id: 'nav:menu', title: ctx.t('btn_menu') } : { id: 'act:yes:property_alert:', title: ctx.t('btn_notify_me') },
  ] });
}

/** "1 BHK, you asked for 2 BHK", "₹2,000 / month above your budget", ... */
function diffText(ctx: Ctx, d: Draft, l: SearchOption, x: Diff): string {
  const type = (p: PType) => ctx.t(`type_${p}` as TextKey);
  switch (x.k) {
    case 'bhk': return ctx.t('d_bhk', { bhk: x.bhk >= 4 ? '4+' : String(x.bhk), want: d.bhk! >= 4 ? '4+' : String(d.bhk) });
    case 'ptype': return ctx.t('d_ptype', { type: type(x.ptype), want: type(d.ptype!) });
    case 'price': return ctx.t('d_price', { over: formatPrice(x.over, l.purpose, ctx.lang) });
    case 'far': return ctx.t('d_far', { area: l.area ?? '' });
  }
}

async function sendSheet(ctx: Ctx, listingId: number, pid: string): Promise<void> {
  const file = await buildSheet(listingId, ctx.lang);
  if (!file) { await ctx.reply(ctx.t('l_sheet_failed', { pid })); return; }
  await ctx.reply({ kind: 'document', file, filename: `${pid}.pdf`, caption: ctx.t('l_sheet', { pid }) });
}

/** One listing (PROPERTY <ID> from the QR, or an older button): its private link, never photos or the contact in chat. */
async function sendLink(ctx: Ctx, pid: string): Promise<void> {
  const l = await byPropertyId(pid);
  if (!l) return ctx.reply(ctx.t('p_not_found', { pid: pid.toUpperCase() }));
  if (l.status !== 'active' || !l.referable) return ctx.reply(ctx.t('p_unavailable', { pid: l.property_id }));
  const url = await makeLink(Number(l.id), ctx.phone, null);
  await ctx.reply(ctx.t('p_link', { pid: l.property_id, title: titleOf(l, ctx.lang), price: formatPrice(l.price, l.purpose, ctx.lang), url }));
}

// Steps that wait for typed words; at the others (menu, buttons, results) a typed request for a worker or a
// shop item leaves property for that flow.
// ---- "same house option around Chennai", "2bhk instead", "cheaper ones", "show in Padi": the last search, changed,
// with results at once (no questions). Plain words first; the guide's one capped call may also pick it.
const FOLLOW_UP = /\b((what|how) about|same|similar|like (this|that|these|those)|instead|also|too|other|another|more|around|any ?where|any area|chennai|cheaper|cheap|bigger|larger|smaller|under|below|within|less than|upto|up to|budget|show|change|try|in)\b|சென்னை/i;
const ABOUT_PLACES = /\b(house|houses|home|flat|flats|apartment|place|places|property|properties|plot|bhk|option|options|listing|listings|one|ones|veedu|rent|buy)\b|வீடு/i;
/** "3 bhk" alone, after a search: the same search with 3 bedrooms. */
const JUST_ROOMS = /^\W*(?:ok |or |any )?[1-9] ?(?:bhk|bed ?rooms?)(?: (?:please|pls|house|flat|sir|madam))*\W*$/i;
const SEARCH_KEPT_MS = 14 * 86400_000;
const JOBS = /\b(plumber|electrician|carpenter|painter|mechanic|technician|leak\w*|repair\w*|tap|pipe|fan|ac|switch|wiring|paint\w*|clean\w*|medicine|tablet|shop|hardware)\b/i;
async function lastSearchOf(phone: string): Promise<(Draft & { at: string }) | undefined> {
  const db = await getDb();
  const s = (await db.query<{ s: any }>('select last_property_search as s from contacts where phone = $1', [phone])).rows[0]?.s;
  return s && clock.now().getTime() - new Date(s.at).getTime() < SEARCH_KEPT_MS ? s : undefined;
}
registerAction({
  name: 'change_search',
  needs: 'text',
  about: 'Change their last house search and show results at once, e.g. "same house around Chennai", "2bhk instead", "cheaper ones", "show in Padi", "under 15k". Value: the change in a few words.',
  rule: (t) => (FOLLOW_UP.test(` ${t} `) || JUST_ROOMS.test(t)) && changesSomething(readSearchChange(t)),
  order: 22,
  plan: async (ctx, value) => {
    const last = await lastSearchOf(ctx.phone);
    if (!last) return null;
    if (value === PROBE) return { arg: '' };
    // only when it is about houses, or they are in the property chat; never a job or an item ("tap leaking in Padi")
    const words = value || ctx.text;
    if (!ABOUT_PLACES.test(words) && ctx.state.flow !== 'property') return null;
    if (JOBS.test(words)) return null;
    // a whole new request ("2bhk flat for rent in Padi") is started as new, not as a change
    if (readPropertyText(words) && !JUST_ROOMS.test(words) && !/\b(same|similar|instead|also|too|other|another|more|around|cheaper|bigger|smaller)\b/i.test(words)) return null;
    return { arg: 'last' };
  },
  run: async (ctx, _arg, value) => {
    const last = await lastSearchOf(ctx.phone);
    if (!last) return;
    const c = readSearchChange(value || ctx.text);
    const d: Draft = { mode: 'search', purpose: last.purpose, ptype: last.ptype, bhk: last.bhk, budget: last.budget,
      lat: last.lat, lng: last.lng, area: last.area, radiusKm: last.radiusKm, typeAny: !last.ptype, bhkAsked: true, budgetAsked: true };
    if (c.anywhere) { d.radiusKm = CITY_RADIUS_KM; d.area = 'Chennai'; }
    else if (c.place) { d.lat = c.place.lat; d.lng = c.place.lng; d.area = c.place.name; d.radiusKm = undefined; }
    // buying instead of renting (or the other way): a different search; only the area carries over
    if (c.purpose && c.purpose !== d.purpose) { d.purpose = c.purpose; d.budget = undefined; d.bhk = undefined; if (!c.ptype) { d.ptype = undefined; d.typeAny = true; } }
    if (c.ptype) { d.ptype = c.ptype; d.typeAny = false; if (!hasRooms(c.ptype)) d.bhk = undefined; }
    if (c.bhk) d.bhk = c.bhk;
    else if (c.bigger) d.bhk = Math.min(4, (d.bhk ?? 1) + 1);
    else if (c.smaller && d.bhk) d.bhk = Math.max(1, d.bhk - 1);
    if (c.anyBudget) d.budget = undefined;
    else if (c.budget) d.budget = c.budget;
    else if (c.cheaper && d.budget) d.budget = Math.round(d.budget * 0.8);
    return showResults(ctx, d);
  },
});

registerFlow('property', { start: (ctx) => go(ctx, 'menu', {}), handle, aiOnRetry: true,
  chat: {
    // listing or editing a place is data entry (null); searching is a conversation
    plain: (ctx) => {
      const step = ctx.state.step ?? '';
      if (step === 's_type') return !/[?？]/.test(ctx.text) && ctx.text.length < 90 && (ANY_WORD.test(ctx.text) || !!readSearch(D(ctx), ctx.text));
      if (step === 's_bhk') return !!readRooms(ctx.text) || (ctx.text.length < 40 && !/[?？]/.test(ctx.text) && (payIn(ctx.text) ?? 0) >= 1000);
      if (step === 'l_type') return readType(ctx.text) && ctx.text.split(/\s+/).length <= 3 ? true : null;
      if (step === 'l_bhk') return readRooms(ctx.text) ? true : null;
      if (step === 's_budget') return ctx.text === '-' || ANY_WORD.test(ctx.text) || !!readAmount(ctx.text, D(ctx).purpose);
      if (step === 's_where') return ctx.text.split(/\s+/).length <= 4 && !!findPlace(ctx.text);
      return null;
    },
    soFar: async (ctx) => {
      const d = D(ctx), step = ctx.state.step ?? '';
      if (d.mode !== 'search') return {};
      return { text: [`a place to ${d.purpose === 'sale' ? 'buy' : 'rent'}`, d.ptype ?? '', d.bhk ? `${d.bhk} BHK` : '', d.budget ? `up to ${d.budget}` : '', d.area ? `in ${d.area}` : ''].filter(Boolean).join(', '),
        waiting: ({ s_type: 'the type of place', s_bhk: 'how many bedrooms', s_budget: 'the most they can pay', s_where: 'the area', results: 'nothing: results were shown. A new area, size or budget: kind need property with it' } as Record<string, string>)[step] };
    },
    under: (ctx) => (ctx.state.step === 's_where' ? { kind: 'location_request' } : undefined),
  },
  typedSteps: ['l_price', 's_budget', 'l_size', 'l_where', 's_where', 'l_photos', 'l_desc', 'e_price', 'e_size', 'e_where', 'e_photos', 'e_desc'] });
registerDirectText((ctx) => startFromText(ctx, ctx.text), 'property');
setNeedStarter('property', startFromRead); // a house request the AI read

// Rent / Buy / List, from the property menu or from anywhere (the "List my property" button on the approval message).
registerChoice('prop:go:', async (ctx, id) => {
  if (id === 'prop:go:list') return startListing(ctx);
  if (id === 'prop:go:rent' || id === 'prop:go:sale') return go(ctx, 's_type', { mode: 'search', purpose: id.endsWith('rent') ? 'rent' : 'sale' });
});

/** The search the person is looking at, if it is still open. */
const openSearch = (ctx: Ctx) => (ctx.state.flow === 'property' && ctx.state.step === 'results' && (ctx.state.data as Draft).lat !== undefined
  ? (ctx.state.data as Draft) : undefined);

registerChoice('prop:more', async (ctx) => {
  const d = openSearch(ctx);
  if (!d) { await ctx.reply(ctx.t('s_ended')); return go(ctx, 'menu', {}); }
  return sendOptions(ctx, d, await searchWithAlternatives(searchOf(d), ctx.phone));
});
// "show more", "any others?" under the houses: the next ones, never the same three again
registerSureText(async (ctx) => {
  if (!openSearch(ctx) || !/^\W*(please |pls |can you |ok )?(show |see |send |any |give )*(me )?(some )?(more|others?|next|other (options?|houses?|ones?|places?|flats?))( (options?|houses?|ones?|places?|flats?|please|pls))*\W*$|^\W*(innum|vera) (veedu|irukk?a|kaattu\w*)/i.test(ctx.text)) return false;
  await route({ phone: ctx.phone, channel: 'sim', kind: 'choice', id: 'prop:more', title: ctx.text });
  return true;
}, 12);

// "any with parking?" under the houses: not something a listing tells us, so never the same list again
const FEATURE = /\b(parking|car park|lift|elevator|furnished|semi furnished|balcony|borewell|metro water|ground floor|first floor|top floor|pets?|gym|security|vastu|east facing|power backup|garden|terrace)\b/i;
registerSureText(async (ctx) => {
  const f = openSearch(ctx) ? FEATURE.exec(ctx.text)?.[1] : undefined;
  if (!f || findPlace(ctx.text) || ctx.text.split(/\s+/).length > 9) return false;
  await ctx.reply({ kind: 'text', text: ctx.t('prop_feature', { what: f.toLowerCase() }) });
  return true;
}, 13);

// "what is the rent for a 1 BHK there?": said from the houses we really have, never a guess
const RENT_ASK = /\b(how much|what is|what'?s|whats|generally|average|usual\w*|approx\w*|evlo|evvalavu)\b|எவ்வளவு/i, RENT = /\brents?\b|\bvada?gai\b|வாடகை/i, HOME = /\b\d ?bhk\b|\b(house|houses|flat|flats|home|veedu|room)\b|வீடு/i;
registerSureText(async (ctx) => {
  const text = ctx.text;
  if (!RENT_ASK.test(text) || !RENT.test(text) || !HOME.test(text) || text.split(/\s+/).length > 16 || openSearch(ctx)) return false;
  const p = findPlace(text) ?? (await lastPlace(ctx.phone));
  if (!p) return false;
  const bhk = Number(/\b(\d) ?bhk\b/i.exec(text)?.[1]) || undefined;
  const found = await searchListings({ purpose: 'rent', bhk, lat: p.lat, lng: p.lng, area: p.name }, ctx.phone);
  const what = bhk ? `${bhk} BHK` : ctx.t('rr_house');
  if (!found.length) { await ctx.reply(ctx.t('rr_none', { what, area: p.name })); return true; }
  const prices = found.map((l) => Number(l.price)), low = Math.min(...prices), high = Math.max(...prices), money = (n: number) => formatPrice(n, 'rent', ctx.lang);
  await ctx.reply({ kind: 'text', text: ctx.t(low === high ? 'rr_one' : 'rr_range', { what, area: p.name, low: money(low), high: money(high), n: found.length }) });
  return true;
}, 12);
async function lastPlace(phone: string): Promise<{ name: string; lat: number; lng: number } | undefined> {
  const r = (await (await getDb()).query<any>('select location_name as name, st_y(location::geometry) as lat, st_x(location::geometry) as lng from requests where seeker_phone = $1 and location_name is not null order by id desc limit 1', [phone])).rows[0];
  return r && { name: r.name, lat: Number(r.lat), lng: Number(r.lng) };
}

registerChoice('prop:area', async (ctx) => {
  const d = openSearch(ctx);
  if (!d) { await ctx.reply(ctx.t('s_ended')); return go(ctx, 'menu', {}); }
  // they want another area: never "is it the same one again?"
  const next = { ...d, lat: undefined, lng: undefined, area: undefined, shown: undefined };
  await ctx.setState('property', 's_where', next);
  return ctx.reply({ kind: 'location_request', text: ctx.t('ask_where_for', { what: lookingFor(ctx, next) }) });
});

// Buttons from older messages (before house links): they now send the private link; nothing is shared.
const listingPid = async (id: string) => {
  const db = await getDb();
  return (await db.query<{ property_id: string }>('select property_id from listings where id = $1', [Number(id.split(':')[2])])).rows[0]?.property_id;
};
for (const prefix of ['prop:view:', 'prop:enq:', 'prop:enqok:']) {
  registerChoice(prefix, async (ctx, id) => { const pid = await listingPid(id); if (pid) await sendLink(ctx, pid); });
}
registerChoice('prop:enqno', async (ctx) => { await ctx.reply(ctx.t('lead_declined')); });
// The old "let brokers contact me" offer has ended: a seeker's details never go to brokers.
registerChoice('prop:lead:', async (ctx) => { await ctx.reply(ctx.t('lead_ended')); });

// Commands anchored to a Property ID, so "close to bus stand" is never taken as CLOSE.
const PID = /^(property|close|renew|sheet)\s+([a-z]{2,4}-\d{3,})$/i;
registerCommand((text) => PID.test(text.trim()), async (ctx) => {
  const [, cmd, pid] = PID.exec(ctx.text)!;
  const c = cmd.toLowerCase();
  if (c === 'property') return sendLink(ctx, pid);
  return listingAction(ctx, c as 'close' | 'renew' | 'sheet', pid);
});

/** CLOSE / RENEW / SHEET for one of the person's own listings (typed, or from MY LISTINGS). */
export async function listingAction(ctx: Ctx, c: 'close' | 'renew' | 'sheet', pid: string): Promise<void> {
  const l = await byPropertyId(pid);
  if (!l) return ctx.reply(ctx.t('p_not_found', { pid: pid.toUpperCase() }));
  if (l.lister_phone !== ctx.phone) return ctx.reply(ctx.t('p_not_yours', { pid: l.property_id }));
  const db = await getDb();
  const actor = (await db.query<{ ref: string }>('select ref from members where id = $1', [l.member_id])).rows[0]?.ref ?? 'member';
  if (c === 'close') {
    if (await closeListing(Number(l.id), actor)) return ctx.reply(ctx.t('p_closed', { pid: l.property_id }));
    return ctx.reply(ctx.t('p_unavailable', { pid: l.property_id }));
  }
  if (c === 'renew') {
    // House owners pay ₹99 for each 60 days once owner billing applies to them (PDF p8): an ended listing
    // waits for the payment again; renewing early is not possible.
    if (l.role === 'owner' && l.referable && (await ownerMustPay(db, Number(l.member_id)))) {
      if (l.status === 'active') return ctx.reply(ctx.t('p_renew_wait', { pid: l.property_id }));
      if (l.status !== 'expired') return ctx.reply(ctx.t('p_unavailable', { pid: l.property_id }));
      await db.query("update listings set status = 'awaiting_payment', updated_at = $2 where id = $1 and status = 'expired'", [l.id, clock.now()]);
      const p = await createPayment(Number(l.member_id), 'listing', LISTING_FEE, Number(l.id));
      return ctx.reply(ctx.t('l_pay', { pid: l.property_id, amount: `₹${LISTING_FEE}`, url: p.url }));
    }
    const until = l.referable ? await renewListing(Number(l.id), actor) : undefined;
    return ctx.reply(until ? ctx.t('p_renewed', { pid: l.property_id, date: dateText(until) }) : ctx.t('p_unavailable', { pid: l.property_id }));
  }
  if (l.status !== 'active') return ctx.reply(ctx.t('p_unavailable', { pid: l.property_id }));
  return sendSheet(ctx, Number(l.id), l.property_id);
}

// ---- MY LISTINGS: an owner's or broker's own listings, each with Sheet / Renew / Close ----
interface Mine { id: string; property_id: string; purpose: Purpose; ptype: PType; bhk: number | null; price: number; area: string | null; status: string; expires_at: Date; enquiries: number }

export async function myListings(phone: string): Promise<Mine[]> {
  const db = await getDb();
  return (await db.query<Mine>(
    `select l.id, l.property_id, l.purpose, l.ptype, l.bhk, l.price, l.area, l.status, l.expires_at,
            (select count(*)::int from enquiries e where e.listing_id = l.id) as enquiries
     from listings l join members m on m.id = l.member_id
     where m.phone = $1 and l.status in ('active', 'awaiting_payment', 'expired') order by l.id desc limit 9`, [phone])).rows;
}

function stateOf(ctx: Ctx, l: Mine): string {
  if (l.status === 'expired') return ctx.t('ml_ended');
  if (l.status === 'awaiting_payment') return ctx.t('ml_wait_pay');
  return ctx.t('ml_days_left', { n: Math.max(0, Math.ceil((new Date(l.expires_at).getTime() - clock.now().getTime()) / 86400_000)) });
}

async function showMyListings(ctx: Ctx): Promise<void> {
  if (!(await listerFor(ctx.phone))) return askLister(ctx);
  await ctx.clearState();
  const mine = await myListings(ctx.phone);
  if (!mine.length) {
    return ctx.reply({ kind: 'buttons', text: ctx.t('ml_none'), buttons: [{ id: 'prop:go:list', title: ctx.t('prop_list') }, { id: 'nav:menu', title: ctx.t('btn_menu') }] });
  }
  await ctx.reply({ kind: 'list', text: ctx.t('ml_head', { n: mine.length }), buttonLabel: ctx.t('btn_my_listings'), sections: [{ rows: [
    ...mine.map((l) => ({
      id: `prop:mine:${l.id}`,
      title: cut(`${l.property_id} · ${l.bhk ? `${l.bhk === 4 ? '4+' : l.bhk} BHK` : ctx.t(`type_${l.ptype}` as TextKey)}`, 24),
      description: cut(`${stateOf(ctx, l)} · ${formatPrice(l.price, l.purpose, ctx.lang)} · ${ctx.t('ml_enquiries', { n: l.enquiries })}`, 72),
    })),
    { id: 'prop:go:list', title: ctx.t('ml_add') },
  ] }] });
}

async function showMine(ctx: Ctx, listingId: number): Promise<void> {
  const l = (await myListings(ctx.phone)).find((x) => Number(x.id) === listingId);
  if (!l) return showMyListings(ctx); // closed meanwhile: show what is left
  const text = [`${l.property_id} · ${titleOf(l, ctx.lang)}`, formatPrice(l.price, l.purpose, ctx.lang), `📍 ${l.area ?? '-'}`,
    `${stateOf(ctx, l)} · ${ctx.t('ml_enquiries', { n: l.enquiries })}`].join('\n');
  const pid = l.property_id;
  const editable = l.status === 'active' || l.status === 'expired';
  const rows = [
    ...(l.status === 'active' ? [{ id: `prop:act:sheet:${pid}`, title: ctx.t('btn_sheet') }] : []),
    ...(editable ? [{ id: `prop:act:edit:${pid}`, title: ctx.t('btn_edit_listing'), description: ctx.t('ed_row_hint') }] : []),
    ...(editable ? [{ id: `prop:act:renew:${pid}`, title: ctx.t('btn_renew') }] : []),
    { id: `prop:act:close:${pid}`, title: ctx.t('btn_close_listing') },
  ];
  await ctx.reply({ kind: 'list', text, buttonLabel: ctx.t('menu_button'), sections: [{ rows }] });
}

type EditField = 'price' | 'bhk' | 'size' | 'where' | 'photos' | 'desc';
const EDIT_FIELDS: EditField[] = ['price', 'bhk', 'size', 'where', 'photos', 'desc'];

/** "Edit": what to change. Only the lister's own listing, and not a closed one. */
async function editMenu(ctx: Ctx, pid: string): Promise<void> {
  const l = await byPropertyId(pid);
  if (!l) return ctx.reply(ctx.t('p_not_found', { pid: pid.toUpperCase() }));
  if (l.lister_phone !== ctx.phone) return ctx.reply(ctx.t('p_not_yours', { pid: l.property_id }));
  if (l.status === 'closed') return ctx.reply(ctx.t('p_unavailable', { pid: l.property_id }));
  await ctx.clearState();
  const now = (f: EditField): string => {
    if (f === 'price') return formatPrice(l.price, l.purpose, ctx.lang);
    if (f === 'bhk') return l.bhk ? `${l.bhk === 4 ? '4+' : l.bhk} BHK` : '-';
    if (f === 'size') return l.size_sqft ? `${Number(l.size_sqft).toLocaleString('en-IN')} sq ft` : '-';
    if (f === 'where') return l.area ?? '-';
    if (f === 'desc') return l.description ?? '-';
    return '';
  };
  const fields = EDIT_FIELDS.filter((f) => f !== 'bhk' || hasRooms(l.ptype));
  await ctx.reply({ kind: 'list', text: ctx.t('ed_pick', { pid: l.property_id }), buttonLabel: ctx.t('menu_button'), sections: [{ rows: [
    ...fields.map((f) => ({ id: `prop:ed:${f}:${l.property_id}`, title: ctx.t(`ed_${f}` as TextKey), description: cut(now(f), 72) || undefined })),
    { id: `prop:mine:${l.id}`, title: ctx.t('ed_back') },
  ] }] });
}

/** Asks for the new value of one thing, using the same questions as when it was listed. */
async function askEdit(ctx: Ctx, pid: string, f: EditField): Promise<void> {
  const l = await byPropertyId(pid);
  if (!l || l.lister_phone !== ctx.phone || l.status === 'closed') { await ctx.clearState(); return ctx.reply(ctx.t('p_unavailable', { pid })); }
  const d: Draft = { editPid: l.property_id, purpose: l.purpose, ptype: l.ptype, photos: [] };
  await ctx.setState('property', `e_${f}`, d);
  const t = ctx.t;
  if (f === 'price') return ctx.reply(t(l.purpose === 'rent' ? 'l_ask_price_rent' : 'l_ask_price_sale'));
  if (f === 'bhk') return ctx.reply({ kind: 'list', text: t('l_ask_bhk'), buttonLabel: t('menu_button'), sections: [{ rows:
    [1, 2, 3, 4].map((n) => ({ id: `prop:b:${n}`, title: `${n === 4 ? '4+' : n} BHK` })) }] });
  // not Skip: on a listing that is already up, leaving the question must not wipe what it says
  const keep = (text: string) => ctx.reply({ kind: 'buttons', text, buttons: [{ id: 'prop:same', title: t('btn_keep_same') }] });
  if (f === 'size') return keep(t('l_ask_size'));
  if (f === 'where') return ctx.reply({ kind: 'location_request', text: t('l_ask_where') });
  if (f === 'photos') return ctx.reply({ kind: 'buttons', text: t('ed_ask_photos'), buttons: [{ id: 'prop:ph:done', title: t('btn_done') }, { id: 'prop:ph:skip', title: t('btn_keep_photos') }] });
  return keep(t('l_ask_desc'));
}

/** Saves one change, says what it now shows, and shows the listing again. */
async function saveEdit(ctx: Ctx, d: Draft, e: ListingEdit): Promise<void> {
  await ctx.clearState();
  const l = d.editPid ? await byPropertyId(d.editPid) : undefined;
  if (!l || l.lister_phone !== ctx.phone) return ctx.reply(ctx.t('p_unavailable', { pid: d.editPid ?? '' }));
  const db = await getDb();
  const actor = (await db.query<{ ref: string }>('select ref from members where id = $1', [l.member_id])).rows[0]?.ref ?? 'member';
  if (!(await editListing(Number(l.id), e, actor, ctx.phone))) return ctx.reply(ctx.t('p_unavailable', { pid: l.property_id }));
  const what = e.price !== undefined ? formatPrice(e.price, l.purpose, ctx.lang)
    : e.bhk !== undefined ? `${e.bhk === 4 ? '4+' : e.bhk} BHK`
      : e.size !== undefined ? (e.size ? `${e.size.toLocaleString('en-IN')} sq ft` : ctx.t('ed_removed'))
        : e.place ? `📍 ${e.place.area}`
          : e.photos ? `📷 ${e.photos.length}`
            : e.description ? e.description : ctx.t('ed_removed');
  await ctx.reply(ctx.t('ed_saved', { pid: l.property_id, what }));
  return showMine(ctx, Number(l.id));
}

registerCommand((text) => ['my listings', 'my listing', 'mylistings', 'listings', 'என் பட்டியல்கள்', 'என் பட்டியல்'].includes(norm(text)), showMyListings);
registerChoice('prop:ed:', async (ctx, id) => {
  const [, , f, pid] = id.split(':');
  if (EDIT_FIELDS.includes(f as EditField) && pid) return askEdit(ctx, pid, f as EditField);
});
// "change my rent to 9000", "update the photos of AMB-1049": straight to that change (the AI reads the words)
const FIELD_WORDS: [EditField, RegExp][] = [
  ['price', /^(price|rent|cost|amount|rate)\b/], ['bhk', /^(bhk|rooms?|bedrooms?)\b/], ['size', /^(size|sq\.?\s*ft|sqft|area size)\b/],
  ['photos', /^(photos?|pictures?|images?|pics?)\b/], ['desc', /^(desc|description|details?|line|about)\b/], ['where', /^(area|place|location|where|address)\b/],
];
registerAction({
  name: 'edit_listing',
  needs: 'text',
  about: 'Change one of THEIR OWN listed properties: price/rent, rooms, size, area, photos or details line. Value: "<price|bhk|size|area|photos|desc> <new value>" e.g. "price 9000", "photos", "desc near metro"; add the property ID (AMB-1049) if they said it.',
  rule: (t) => /\b(edit|change|update|modify|correct)\b/.test(t) && /\b(listing|my (house|flat|property|plot)|rent amount|amb-\d+)\b/.test(t),
  order: 21,
  plan: async (ctx, value) => {
    const mine = (await myListings(ctx.phone)).filter((l) => l.status === 'active' || l.status === 'expired');
    if (!mine.length) return null;
    return { arg: value === PROBE ? '' : 'edit' };
  },
  run: async (ctx, _arg, value) => {
    const mine = (await myListings(ctx.phone)).filter((l) => l.status === 'active' || l.status === 'expired');
    const named = (value + ' ' + ctx.text).match(/\b[a-z]{2,4}-\d{3,6}\b/i)?.[0]?.toUpperCase();
    const l = named ? mine.find((x) => x.property_id === named) : mine.length === 1 ? mine[0] : undefined;
    if (!l) return showMyListings(ctx); // several listings: they pick one, then Edit
    // "change my listing rent to 9000" -> "rent to 9000"
    let v = value.trim().toLowerCase();
    for (let prev = ''; prev !== v;) { prev = v; v = v.replace(/^(please|pls|change|update|edit|set|modify|correct|the|my|of|for|in|listing|listed|property|house|flat|plot|[a-z]{2,4}-\d{3,6})('s)?[\s,:]+/, ''); }
    const hit = FIELD_WORDS.find(([, re]) => re.test(v));
    if (!hit) return editMenu(ctx, l.property_id);
    const [f, re] = hit;
    const rest = v.replace(re, '').replace(/\b[a-z]{2,4}-\d{3,6}\b/i, '').replace(/^\s*(to|as|is|=|:)\s*/, '').trim();
    const d: Draft = { editPid: l.property_id, purpose: l.purpose, ptype: l.ptype };
    if (f === 'price' && parsePrice(rest)) return saveEdit(ctx, d, { price: parsePrice(rest)! });
    if (f === 'bhk' && /^[1-4]/.test(rest) && hasRooms(l.ptype)) return saveEdit(ctx, d, { bhk: Number(rest[0]) });
    if (f === 'size' && Number.isInteger(Number(rest.replace(/[,\s]|sq\.?\s*ft|sqft/gi, ''))) && Number(rest.replace(/[,\s]|sq\.?\s*ft|sqft/gi, '')) > 0)
      return saveEdit(ctx, d, { size: Number(rest.replace(/[,\s]|sq\.?\s*ft|sqft/gi, '')) });
    if (f === 'desc' && rest.length >= 3) return saveEdit(ctx, d, { description: oneLine(rest) });
    if (f === 'where' && rest) { const p = findPlace(rest); if (p) return saveEdit(ctx, d, { place: { lat: p.lat, lng: p.lng, area: p.name } }); }
    if (f === 'bhk' && !hasRooms(l.ptype)) return editMenu(ctx, l.property_id);
    return askEdit(ctx, l.property_id, f); // the thing to change is clear, the new value is not: ask it
  },
});
registerChoice('prop:mine', async (ctx, id) => (id === 'prop:mine' ? showMyListings(ctx) : showMine(ctx, Number(id.split(':')[2]))));
registerChoice('prop:act:', async (ctx, id) => {
  const [, , act, pid] = id.split(':');
  // closing deletes the photos and the sheet: asked once more
  if (act === 'close') return ctx.reply({ kind: 'buttons', text: ctx.t('ml_close_confirm', { pid }), buttons: [
    { id: `prop:act:closeok:${pid}`, title: ctx.t('btn_close_yes') }, { id: 'prop:mine', title: ctx.t('btn_keep') }] });
  if (act === 'closeok') return listingAction(ctx, 'close', pid);
  if (act === 'edit') return editMenu(ctx, pid);
  if (act === 'renew' || act === 'sheet') return listingAction(ctx, act, pid);
});
