// Customer requests:
//  - "Find a worker": what -> (problem) -> when -> where -> engine.
//  - "Find an item":  item -> (shop type, if unclear) -> where -> engine (shops are asked "in stock?").
// Free text anywhere ("pipe leak, need plumber now in Ambattur OT", "2 metre PVC pipe venum") skips
// the steps it already answers; if it could be either a worker or an item, the person is asked.
import { getDb } from '../db/index.js';
import type { TextKey } from '../i18n.js';
import { norm, registerChoice, registerOldTap, registerCommand, registerDirectText, registerFlow, registerSureText, skippable, setFreeTextHandler, setNeedStarter, setNotOffered, type Ctx } from '../conversation/router.js';
import { startFromText as startPropertyFromText } from './property.js';
import { categories } from '../members/members.js';
import { assign, cancelOpen, createRequest, isSettled, openRequestOf, respond } from '../services/engine.js';
import { specificWhen } from '../services/when.js';
import { keepPhoto } from '../services/requestChanges.js';
import { askOtherArea, askWhere, lastAreaOf } from '../conversation/askWhere.js';
import { offer, openRequest, registerAction, requestById, reqVars } from '../conversation/actions.js';
import { cleanJob, keepFacts, noLead } from '../services/cleanJob.js';
import { keepForLater } from './laterNeed.js';
import { employerOf } from '../employment/hire.js';
import { areaOf, findPlace, PLACES } from '../services/places.js';
import { fixTrades, keywordUnderstander, mentionsWork, tradesIn, NOT_OFFERED_NAMES as NAMES, notOffered, splitNeeds, oneLine, understander, urgencyOf, type Module, type Understanding, type Urgency } from '../services/understand.js';

// typed: they wrote the need in their own words, so only what is truly missing is asked (no "when?": today)
export interface Draft {
  module?: Module; categoryId?: number; description?: string; urgency?: Urgency; lat?: number; lng?: number; locationName?: string; text?: string; typed?: boolean;
  /** A set time ("tomorrow 10am"): at = ms. */
  when?: { at: number; label: string };
  /** The third of three needs said in one message; waits after this one. */
  nextNeed?: Draft;
  /** A photo of the problem, sent while asking. */
  photo?: string;
  /** Door number and street from their words, only for the worker they choose; and a demand we do not pass on. */
  addressNote?: string; unfair?: boolean;
}

const data = (ctx: Ctx) => ctx.state.data as Draft;
const catName = (ctx: Ctx, c: { name_en: string; name_ta: string }) => (ctx.lang === 'ta' ? c.name_ta : c.name_en);

async function askWhat(ctx: Ctx, body?: string, keep: Draft = {}): Promise<void> {
  const again = ctx.state.flow === 'service' && ctx.state.step === 'what';
  const cats = await categories('service');
  await ctx.setState('service', 'what', { ...keep, module: 'service' }); // keep: what they already typed
  if (!body && !again) return ctx.reply(ctx.t('svc_ask_what')); // asked like a person; the list only when their words did not say which
  await ctx.reply({ kind: 'list', text: body ?? ctx.t('svc_ask_which'), buttonLabel: ctx.t('menu_button'),
    sections: [{ rows: cats.map((c) => ({ id: `svc:cat:${c.id}`, title: catName(ctx, c) })) }] });
}

/** What they typed, kept for the request: their words, and the area if they named one. */
function words(text: string): Draft {
  const p = findPlace(text);
  const c = cleanJob(text);
  return { description: oneLine(text), typed: true, ...(c.address ? { addressNote: c.address } : {}), ...(c.fair ? { unfair: true } : {}), ...(p ? { lat: p.lat, lng: p.lng, locationName: p.name } : {}) };
}

async function askShopType(ctx: Ctx, d: Draft): Promise<void> {
  const cats = await categories('shop');
  await ctx.setState('service', 'shop_cat', d);
  await ctx.reply({ kind: 'list', text: ctx.t('shop_ask_category'), buttonLabel: ctx.t('menu_button'),
    sections: [{ rows: cats.map((c) => ({ id: `svc:shopcat:${c.id}`, title: catName(ctx, c) })) }] });
}

async function askProblem(ctx: Ctx, d: Draft): Promise<void> {
  const c = (await categories('service')).find((x) => Number(x.id) === Number(d.categoryId));
  await ctx.reply(skippable(ctx, c ? ctx.t('svc_ask_describe', { category: catName(ctx, c), ex: ctx.t(`prob_ex_${c.slug}` as TextKey) }) : ctx.t('svc_ask_describe_any')));
}

/** Asks for whatever is still missing, or starts the search. */
export async function next(ctx: Ctx, d: Draft): Promise<void> {
  const module = d.module ?? 'service';
  if (module === 'shop' && !d.categoryId) return askShopType(ctx, d);
  if (d.description === undefined) {
    await ctx.setState('service', 'describe', d);
    return askProblem(ctx, d);
  }
  if (!d.urgency && module === 'service' && d.typed) d.urgency = 'today';
  if (!d.urgency && module === 'service') {
    await ctx.setState('service', 'when', d);
    return ctx.reply({ kind: 'buttons', text: ctx.t('svc_ask_when'), buttons: (['now', 'today', 'flexible'] as const).map((u) => ({ id: `svc:when:${u}`, title: ctx.t(`when_${u}`) })) });
  }
  if (d.lat === undefined || d.lng === undefined) {
    await ctx.setState('service', 'where', d);
    return askWhere(ctx, await lookingFor(ctx, d), 'svc:where:last');
  }
  await ctx.clearState();
  const { existing } = await createRequest({
    module, seekerPhone: ctx.phone, categoryId: d.categoryId!, description: d.description, urgency: d.urgency ?? 'now',
    lat: d.lat, lng: d.lng, locationName: d.locationName, photo: d.photo, addressNote: d.addressNote, unfair: d.unfair,
    ...(d.when && d.when.at > Date.now() ? { preferredTime: new Date(d.when.at), preferredLabel: d.when.label } : {}),
  });
  if (existing) await blockedByOpen(ctx);
}

/** "Plumber · Today", "Hardware: 2 metre PVC pipe" */
async function lookingFor(ctx: Ctx, d: Draft): Promise<string> {
  const db = await getDb();
  const c = (await db.query<{ name_en: string; name_ta: string }>('select name_en, name_ta from categories where id = $1', [d.categoryId])).rows[0];
  const cat = c ? catName(ctx, c) : '';
  if ((d.module ?? 'service') === 'shop') return d.description ? `${cat}: ${oneLine(d.description, 60)}` : cat;
  return `${cat} · ${d.when?.label ?? ctx.t(`when_${d.urgency ?? 'today'}` as TextKey)}`;
}

/** A search is already going on. Told what it is; a different need can take its place, or wait for its turn. */
async function blockedByOpen(ctx: Ctx, wanted?: Draft, slug?: string): Promise<boolean> {
  const open = await openRequest(ctx.phone);
  if (!open) return false;
  await ctx.clearState();
  const old = reqVars(ctx, open);
  const other = wanted && (Number(wanted.categoryId) !== Number(open.category_id) || (wanted.locationName && wanted.locationName !== open.location_name));
  if (!other) {
    // "sorry, 4 bulbs": a new number for the same need is passed on (after a yes), never only said to be changed
    const numbers = (s: string): string[] => s.match(/\d+(?:[./]\d+)?/g) ?? [];
    const words = cleanJob(ctx.text).text.replace(/^(oh|no|sorry|oops|wait|please|make it|i mean)[\s,]+/i, '');
    if (numbers(words).some((n) => !numbers(open.description ?? '').includes(n)) && (await offer(ctx, 'add_details', words))) return true;
    const its = (await (await getDb()).query<{ slug: string }>('select slug from categories where id = $1', [open.category_id])).rows[0]?.slug ?? '';
    if (addsNew(ctx.text, open, its) && (await offer(ctx, 'add_details', ctx.text))) return true;
    await ctx.reply({ kind: 'buttons', text: ctx.t('svc_open_same', old), buttons: [{ id: `act:yes:cancel_request:${open.id}`, title: ctx.t('clr_btn_cancel') }] });
    return true;
  }
  const full: Draft = { ...wanted, ...(wanted.lat === undefined ? { lat: Number(open.lat), lng: Number(open.lng), locationName: open.location_name ?? undefined } : {}) };
  const what = await needName(ctx, full);
  // "also need an electrician": they want both, so it simply waits its turn
  if (Number(full.categoryId) !== Number(open.category_id) && /\b(also|too|as well|both|another|one more|kooda)\b|கூட|மேலும்/i.test(ctx.text)) {
    await keepForLater(ctx.phone, full);
    await ctx.reply(ctx.t('later_saved', { what, category: old.category }));
    return true;
  }
  await ctx.setState('confirm', 'ask', { name: 'switch_request', arg: String(open.id), value: '', draft: full });
  await ctx.reply({ kind: 'buttons', text: ctx.t('switch_q', { ...old, what }), buttons: [
    { id: `act:yes:switch_request:${open.id}`, title: ctx.t('switch_yes') }, { id: `act:yes:later_need:${open.id}`, title: ctx.t('switch_later') }, { id: 'act:no', title: ctx.t('act_no') }] });
  return true;
}
/** "switch board sparking" under "need electrician": work they have not told us yet. A repeat ("plumber fast") is not. */
const SAID_AGAIN = /^(need\w*|want\w*|please|plumber|plumbing|electrician|electrical|carpenter|painter|painting|mechanic|worker|someone|person|send|come|coming|home|house|today|tomorrow|quick\w*|urgent\w*|fast|still|same|also|work\w*|repair\w*|problem|issue|venum|vendum|udane|with|from|this|that|have|here|there|when|will|find)$/;
function addsNew(text: string, open: { description: string | null; location_name: string | null; module: string }, slug: string): boolean {
  if (/[?？]/.test(text) || open.module !== 'service' || text.split(/\s+/).length > 25) return false;
  const known = `${open.description ?? ''} ${open.location_name ?? ''}`.toLowerCase();
  const fresh = (text.toLowerCase().match(/[\p{L}\p{M}]{4,}/gu) ?? []).filter((w) => !SAID_AGAIN.test(w) && !known.includes(w.slice(0, 5)) && !findPlace(w));
  return fresh.length > 0 && !!mentionsWork(text, 'service', slug);
}
/** "Electrician in Padi", "LED bulb in Korattur" */
export async function needName(ctx: Ctx, d: Draft): Promise<string> {
  const c = (await (await getDb()).query<{ name_en: string; name_ta: string }>('select name_en, name_ta from categories where id = $1', [d.categoryId])).rows[0];
  const what = d.module === 'shop' && d.description ? oneLine(noLead(d.description), 50) : c ? catName(ctx, c) : '';
  return d.locationName && !what.toLowerCase().includes(d.locationName.toLowerCase()) ? ctx.t('need_in', { what, area: d.locationName }) : what;
}
/** The other need the question was about (kept with the question, conversation/actions.ts). */
const draftFor = (ctx: Ctx): Draft | undefined => (ctx.asked ?? (ctx.state.flow === 'confirm' ? ctx.state.data : {}) as { draft?: Draft }).draft;
registerAction({
  name: 'switch_request', about: 'Stop the open request and start the other need they asked for.', hidden: true,
  plan: async (ctx) => { const r = await openRequest(ctx.phone); return r && draftFor(ctx) ? { arg: String(r.id) } : null; },
  run: async (ctx) => {
    const d = await draftFor(ctx);
    if (!d) return ctx.reply(ctx.t('act_expired'));
    await cancelOpen(ctx.phone, 'switched');
    await ctx.clearState();
    await next(ctx, d);
  },
});
registerAction({
  name: 'later_need', about: 'Do the other need they asked for after the open request.', hidden: true,
  plan: async (ctx) => { const r = await openRequest(ctx.phone); return r && draftFor(ctx) ? { arg: String(r.id) } : null; },
  run: async (ctx, arg) => {
    const d = await draftFor(ctx);
    if (!d) return;
    const r = await requestById(ctx.phone, Number(arg));
    await keepForLater(ctx.phone, d);
    await ctx.clearState();
    await ctx.reply(ctx.t('later_saved', { what: await needName(ctx, d), category: r ? reqVars(ctx, r).category : '' }));
  },
});

async function fromUnderstanding(ctx: Ctx, u: Understanding, text = ''): Promise<void> {
  const missing = notOffered(text); // the reader (or the AI) must never turn "washing machine" into a plumber
  if (missing) return sayNotOffered(ctx, missing);
  const w = u.module === 'service' ? specificWhen(text) : undefined;
  // "now" in their words is now, whatever the AI read ("good night, plumber right now")
  const now = !w && urgencyOf(text) === 'now';
  // "Ambattur", then "plumber": the area they gave before the chat asked what they need still counts
  if (!u.place && ctx.state.flow === 'clarify') u = { ...u, place: findPlace(String((ctx.state.data as Draft).text ?? '')) };
  if (!u.place) u = { ...u, place: findPlace(text) }; // the area is in their words even when the AI missed it ("மின்விசிறி ஓடவில்லை, பாடி")
  const db = await getDb();
  const cat = (await db.query<{ id: number }>('select id from categories where slug = $1 and module = $2', [u.categorySlug, u.module])).rows[0];
  if (!cat) return u.module === 'shop' ? askShopType(ctx, { module: 'shop', description: u.description, typed: true }) : askWhat(ctx, undefined, { description: u.description, typed: true });
  if (await openRequestOf(ctx.phone)) {
    const place = u.place, facts = cleanJob(text);
    return void (await blockedByOpen(ctx, { module: u.module, categoryId: Number(cat.id), description: facts.fair ? facts.text : keepFacts(u.description, facts.text), typed: true, addressNote: facts.address, unfair: facts.fair,
      urgency: w ? 'flexible' : now ? 'now' : u.urgency, ...(w ? { when: { at: w.at.getTime(), label: w.label } } : {}), ...(place ? { lat: place.lat, lng: place.lng, locationName: place.name } : {}) }));
  }
  // what was already said for the request being set up is kept: the area and the time even if the trade changes
  const old: Draft = ctx.state.flow === 'service' ? data(ctx) : {};
  // sizes, times and the address in their words stay, even when the AI's shorter description leaves them out
  const mine = cleanJob(text), address = mine.address ?? old.addressNote, unfair = mine.fair || old.unfair;
  const same = (old.module ?? 'service') === u.module && Number(old.categoryId) === Number(cat.id);
  return next(ctx, {
    ...(old.lat !== undefined ? { lat: old.lat, lng: old.lng, locationName: old.locationName } : {}),
    ...(old.when && !u.urgency ? { when: old.when } : {}), ...(same && old.photo ? { photo: old.photo } : {}),
    module: u.module, categoryId: Number(cat.id), description: u.description ? (mine.fair ? mine.text : keepFacts(u.description, mine.text)) : old.description, ...(address ? { addressNote: address } : {}), ...(unfair ? { unfair } : {}), urgency: w ? 'flexible' : now ? 'now' : u.urgency ?? old.urgency, typed: true,
    ...(w ? { when: { at: w.at.getTime(), label: w.label } } : {}),
    ...(u.place ? { lat: u.place.lat, lng: u.place.lng, locationName: u.place.name } : {}),
  });
}

async function sayNotOffered(ctx: Ctx, thing: string): Promise<void> {
  if (ctx.state.flow === 'service' || ctx.state.flow === 'clarify') await ctx.clearState(); // nothing half-made is kept for it
  // the AI's own words for it are used only when they are a plain name ("dog walker")
  const name = notOffered(thing) ?? (/^[\p{L}\p{M} ]{3,30}$/u.test(thing) && thing.split(' ').length <= 3 ? thing : '');
  await ctx.reply(NAMES.has(thing) || name ? ctx.t('svc_not_offered', { thing: NAMES.has(thing) ? thing : name }) : ctx.t('svc_not_offered_plain'));
}
setNotOffered(sayNotOffered);
registerSureText(async (ctx) => {
  const thing = notOffered(ctx.text);
  // a question ("do you do police checks of maids?") or a long story is read by the AI
  if (!thing || ctx.text.split(/\s+/).length > 25 || (await employerOf(ctx.phone))) return false; // a company asking for drivers is hiring
  await sayNotOffered(ctx, thing);
  return true;
}, 60);

// "a plumber for the tap, and also 2 led bulbs": two needs, said in one message. The first is started now, the other
// waits its turn (flows/laterNeed.ts), and the customer is told both.
registerSureText(async (ctx) => {
  if (await openRequestOf(ctx.phone)) return false;
  const whole = cleanJob(ctx.text); // the address and demands we do not pass on are not needs ("door no 14")
  const two = await splitNeeds(whole.text);
  if (!two) return false;
  const db = await getDb();
  const drafts: Draft[] = [];
  for (const { u, part } of two) {
    const c = (await db.query<{ id: number }>('select id from categories where slug = $1 and module = $2', [u.categorySlug, u.module])).rows[0];
    if (!c) return false;
    const w = u.module === 'service' ? specificWhen(part) ?? specificWhen(ctx.text) : undefined;
    drafts.push({ module: u.module, categoryId: Number(c.id), description: oneLine(part), typed: true, urgency: w ? 'flexible' : urgencyOf(part) ?? urgencyOf(ctx.text),
      ...(w ? { when: { at: w.at.getTime(), label: w.label } } : {}), ...(u.place ? { lat: u.place.lat, lng: u.place.lng, locationName: u.place.name } : {}),
      ...(whole.address ? { addressNote: whole.address } : {}), ...(whole.fair ? { unfair: true } : {}) });
  }
  const [first, second, third] = drafts as [Draft, Draft, Draft?];
  await keepForLater(ctx.phone, third ? { ...second, nextNeed: third } : second);
  await ctx.reply(third ? ctx.t('three_needs', { first: await needName(ctx, first), second: await needName(ctx, second), third: await needName(ctx, third) })
    : ctx.t('two_needs', { first: await needName(ctx, first), second: await needName(ctx, second) }));
  await next(ctx, first);
  return true;
}, 70);

async function fromText(ctx: Ctx, text: string, only?: Module): Promise<boolean> {
  const u = await understander().understand(text, only, ctx.contact.ref);
  if (!u) return false;
  if ('property' in u) return startPropertyFromText(ctx, text, u.property); // the AI read it as property
  if ('ambiguous' in u) return askKind(ctx, text);
  await fromUnderstanding(ctx, u, text);
  return true;
}

/** "Worker or item?" for words that fit both ("need a new tap"): one free tap instead of an AI call. */
async function askKind(ctx: Ctx, text: string, asked = false): Promise<boolean> {
  await ctx.setState('service', 'kind', { text, asked });
  await ctx.reply({ kind: 'buttons', text: ctx.t('pick_kind'), buttons: [
    { id: 'svc:kind:service', title: ctx.t('kind_worker') }, { id: 'svc:kind:shop', title: ctx.t('kind_item') },
  ] });
  return true;
}

async function handle(ctx: Ctx): Promise<void> {
  const d = { ...data(ctx) };
  const id = ctx.inbound.kind === 'choice' ? ctx.inbound.id : '';
  const text = ctx.inbound.kind === 'text' ? ctx.inbound.text.trim() : '';
  // a photo of the problem while we ask: kept with the request and shown to the people asked
  if (ctx.inbound.kind === 'image' && (d.module ?? 'service') === 'service' && ctx.state.step !== 'kind') {
    const photo = keepPhoto(ctx.inbound.file);
    await ctx.setState('service', ctx.state.step!, { ...d, photo });
    return ctx.reply(ctx.t('photo_kept'));
  }
  switch (ctx.state.step) {
    case 'what':
      if (id.startsWith('svc:cat:')) return next(ctx, { ...d, module: 'service', categoryId: Number(id.slice(8)) });
      if (text && (await fromText(ctx, text, 'service'))) return;
      if (text && notOffered(text)) return ctx.reply(ctx.t('svc_not_offered', { thing: notOffered(text)! }));
      // the trade is not clear from their words: ask only that, and keep the words for the worker
      return text.length >= 8 ? askWhat(ctx, ctx.t('svc_which_worker', { text: oneLine(text, 80) }), { ...d, ...words(text) }) : askWhat(ctx, undefined, d);
    case 'item':
      if (!text) return ctx.reply(ctx.t('shop_ask_item'));
      if (await fromText(ctx, text, 'shop')) return;
      return askShopType(ctx, { ...words(text), module: 'shop' });
    case 'shop_cat':
      if (!id.startsWith('svc:shopcat:')) return askShopType(ctx, d);
      return next(ctx, { ...d, module: 'shop', categoryId: Number(id.slice(12)) });
    case 'kind': {
      if (text && (await fromText(ctx, text))) return; // typed instead of tapping
      if (text) d.text = `${d.text ?? ''} ${text}`.trim();
      if (text && !(ctx.state.data as { asked?: boolean }).asked && !findPlace(text) && !specificWhen(text)) return void (await askKind(ctx, d.text!, true));
      // an area or a time as the answer, or a second answer that is not a tap: they want someone to come. Never asked a third time.
      const only = text ? 'service' : id === 'svc:kind:shop' ? 'shop' : id === 'svc:kind:service' ? 'service' : undefined;
      if (!only || !d.text) return askWhat(ctx);
      // the words usually already name both options: only ask the AI reader if they do not
      const u = (await keywordUnderstander.understand(d.text, only)) ?? (await understander().understand(d.text, only, ctx.contact.ref));
      if (u && !('ambiguous' in u) && !('property' in u)) return fromUnderstanding(ctx, u, d.text);
      return only === 'shop' ? askShopType(ctx, { ...words(d.text), module: 'shop' }) : askWhat(ctx, undefined, words(d.text));
    }
    case 'describe':
      if (!text) return askProblem(ctx, d);
      return next(ctx, { ...d, description: text === '-' ? '' : oneLine(text) });
    case 'when': {
      const w = text ? specificWhen(text) : undefined;
      if (w) return next(ctx, { ...d, urgency: 'flexible', when: { at: w.at.getTime(), label: w.label } });
      const u = (text ? urgencyOf(text) : id.replace('svc:when:', '')) as Urgency; // "today", "whenever he is free"
      if (!['now', 'today', 'flexible'].includes(u)) return next(ctx, d);
      return next(ctx, { ...d, urgency: u });
    }
    case 'where': {
      if (id === 'svc:where:other') return askOtherArea(ctx);
      if (id === 'svc:where:last') {
        const last = await lastAreaOf(ctx.phone);
        if (last) return next(ctx, { ...d, lat: last.lat, lng: last.lng, locationName: last.area });
      }
      // The area shown to workers/shops is the nearest locality, never the pin's own label or street address.
      if (ctx.inbound.kind === 'location') return next(ctx, { ...d, lat: ctx.inbound.lat, lng: ctx.inbound.lng, locationName: areaOf(ctx.inbound.lat, ctx.inbound.lng) });
      // another trade named here ("elctrician ambatur" after "need plumber") is what they want: never the first one sent out
      const named = text && d.module !== 'shop' ? tradesIn(fixTrades(text)) : [];
      const other = named.length === 1 ? (await categories('service')).find((c) => c.slug === named[0]) : undefined;
      if (other && d.categoryId && Number(other.id) !== Number(d.categoryId)) {
        const p = findPlace(text!), asked: Draft = { module: 'service', categoryId: Number(other.id), description: oneLine(text!), typed: true, urgency: d.urgency, when: d.when };
        const at = p ? { lat: p.lat, lng: p.lng, locationName: p.name } : {};
        if (!/\b(also|and|too|as well|both|plus|kooda)\b|கூட|மேலும்/i.test(text!)) return next(ctx, { ...asked, ...at });
        await keepForLater(ctx.phone, { ...asked, ...at, ...(d.nextNeed ? { nextNeed: d.nextNeed } : {}) });
        const { nextNeed: _, ...first } = d;
        await ctx.reply(ctx.t('two_needs', { first: await needName(ctx, first), second: await needName(ctx, asked) }));
        return next(ctx, { ...first, ...at });
      }
      const place = text ? findPlace(text) : undefined;
      if (!place) return ctx.reply({ kind: 'location_request', text: ctx.t('svc_bad_where', { areas: PLACES.map((p) => p.name).join(', ') }) }); // a known place outside: conversation/areas.ts
      const more = cleanJob(text); // "5 metres, ambattur ot": the size and the door number are kept too
      return next(ctx, { ...d, lat: place.lat, lng: place.lng, locationName: place.name, ...(d.description ? { description: keepFacts(d.description, more.text) } : {}), ...(more.address ? { addressNote: more.address } : {}) });
    }
  }
  return askWhat(ctx);
}

registerFlow('service', {
  start: async (ctx) => { if (!(await blockedByOpen(ctx))) await askWhat(ctx); },
  handle,
  aiOnRetry: true,
  chat: {
    plain: (ctx) => {
      const n = ctx.text.split(/\s+/).length;
      if (ctx.state.step === 'where') return n <= 4 && !/\b(do|does|are|is|can|will) (you|u|it|this|the)\b/i.test(ctx.text) && !!findPlace(ctx.text);
      if (ctx.state.step === 'when') return n <= 5 && !!(specificWhen(ctx.text) ?? urgencyOf(ctx.text));
      return ctx.state.step === 'describe' && ctx.text === '-';
    },
    soFar: async (ctx) => {
      const d = data(ctx);
      const c = d.categoryId ? (await (await getDb()).query<{ slug: string; name_en: string }>('select slug, name_en from categories where id = $1', [d.categoryId])).rows[0] : undefined;
      const shop = d.module === 'shop';
      const text = [shop ? 'an item from a shop' : 'a worker', c ? `(${c.name_en})` : '', d.description ? `for: ${d.description}` : '',
        d.when ? `when: ${d.when.label}` : d.urgency ? `when: ${d.urgency}` : '', d.locationName ? `area: ${d.locationName}` : 'area: not known yet'].filter(Boolean).join(', ');
      const waiting: Record<string, string> = { what: 'what is wrong, or which worker', item: 'which item they want', describe: 'what the problem is', when: 'when they want it', where: 'their area',
        kind: 'worker or shop item', shop_cat: 'which kind of shop' };
      return { text, category: c?.slug, waiting: waiting[ctx.state.step ?? ''] };
    },
    under: (ctx) => (ctx.state.step === 'where' ? { kind: 'location_request' }
      : ctx.state.step === 'when' ? { kind: 'buttons', buttons: (['now', 'today', 'flexible'] as const).map((u) => ({ id: `svc:when:${u}`, title: ctx.t(`when_${u}`) })) } : undefined),
  },
  typedSteps: ['what', 'item', 'describe', 'where', 'when'], // at the others, a typed house search leaves for property
});

registerFlow('shop', {
  start: async (ctx) => {
    if (await blockedByOpen(ctx)) return;
    await ctx.setState('service', 'item', { module: 'shop' });
    await ctx.reply(ctx.t('shop_ask_item'));
  },
  handle, // never reached: the flow hands over to 'service' state at once
});

// "pipe leak, need plumber" or "2 metre PVC pipe venum" typed at the menu starts a request directly.
setFreeTextHandler((ctx) => fromText(ctx, ctx.text));
setNeedStarter('work', (ctx, u) => fromUnderstanding(ctx, u, ctx.text)); // a job or item the AI read: straight to its next step
// their own words for a job or items: read them; if the trade or shop type is unclear, ask only that (words kept)
setNeedStarter('typed', async (ctx, text, only) => {
  if (await fromText(ctx, text, only)) return true;
  if (only === 'shop') await askShopType(ctx, { ...words(text), module: 'shop' });
  else await askWhat(ctx, notOffered(text) ? undefined : ctx.t('svc_which_worker', { text: oneLine(text, 80) }), words(text));
  return true;
});
// A clear request by its words ("pipe leak, need plumber now"): started without the AI reader. Unclear ones
// (nothing found, or worker-or-item) still go to the reader above.
registerDirectText(async (ctx) => {
  const u = await keywordUnderstander.understand(ctx.text);
  if (!u) {
    // something we do not do (washing machine, RO...): say so plainly, no AI
    const thing = notOffered(ctx.text);
    if (!thing) return false;
    await ctx.reply(ctx.t('svc_not_offered', { thing }));
    return true;
  }
  if ('property' in u) return false;
  if ('ambiguous' in u) return askKind(ctx, ctx.text);
  await fromUnderstanding(ctx, u, ctx.text);
  return true;
}, 'service');

registerCommand((text) => ['cancel', 'cancel request', 'ரத்து', 'ரத்து செய்'].includes(norm(text)), async (ctx) => {
  if (ctx.state.flow === 'register') { await ctx.clearState(); return ctx.reply(ctx.t('reg_paused')); } // the form they are in, not an older request
  const cancelled = await cancelOpen(ctx.phone);
  if (!cancelled && ctx.state.flow) { await ctx.clearState(); return ctx.reply(ctx.t('form_stopped')); } // "cancel" in the middle of a form is about the form
  if (!cancelled && (await offer(ctx, 'cancel_match'))) return; // already matched: asks, then tells that person
  await ctx.reply(ctx.t(cancelled ? 'svc_cancelled' : 'svc_nothing_to_cancel'));
  if (cancelled) await isSettled(ctx.phone);
});

// Buttons on alerts (workers/shops) and on "X is available" (customers). Each checks it belongs to the tapper.
registerChoice('job:', async (ctx, id) => {
  const [, action, raw] = id.split(':');
  const alertId = Number(raw);
  if (!Number.isInteger(alertId)) return;
  if (action === 'which') return void (await offer(ctx, 'choose_person')); // "yes" with several free: who?
  if (action === 'avail') return respond(alertId, ctx.phone, 'available');
  if (action === 'no') return respond(alertId, ctx.phone, 'declined');
  if (action === 'pick') {
    const db = await getDb();
    const a = (await db.query<{ request_id: number }>('select a.request_id from alerts a join requests r on r.id = a.request_id where a.id = $1 and r.seeker_phone = $2', [alertId, ctx.phone])).rows[0];
    if (!a || (await assign(Number(a.request_id), { alertId, seekerPhone: ctx.phone }))) return;
    // tapped late: someone is booked already, or that person is no longer free. Never silence
    const r = (await db.query<{ status: string; name: string | null }>(`select r.status, coalesce(m.business_name, m.full_name) as name
      from requests r left join members m on m.id = r.assigned_member_id where r.id = $1`, [a.request_id])).rows[0];
    if (r?.status === 'assigned' && r.name) return ctx.reply(ctx.t('pick_late', { name: r.name })); // their number was sent already: not again
    if (r?.status !== 'offered' || !(await offer(ctx, 'request_status'))) await ctx.reply(ctx.t('act_expired'));
  }
});

// Another kind of worker, or another time, chosen on an earlier message: the request changes to that. The area
// they gave stays; the problem they described belonged to the other trade.
registerOldTap('svc:cat:', async (ctx, id) => {
  const d: Draft = ctx.state.flow === 'service' ? data(ctx) : {}, categoryId = Number(id.slice(8));
  if (ctx.state.flow === 'service' && (ctx.state.step === 'what' || Number(d.categoryId) === categoryId)) return false; // the same one again: nothing changes
  if (!(await categories('service')).some((c) => Number(c.id) === categoryId)) return false;
  const { lat, lng, locationName, addressNote, urgency, when } = d;
  const keep = Object.fromEntries(Object.entries({ lat, lng, locationName, addressNote, urgency, when }).filter(([, v]) => v !== undefined));
  await next(ctx, { ...keep, module: 'service', categoryId });
  return true;
});
registerOldTap('svc:when:', async (ctx, id) => {
  const d: Draft = ctx.state.flow === 'service' ? data(ctx) : {}, urgency = id.slice(9) as Urgency;
  if (!d.categoryId || ctx.state.step === 'when' || !['now', 'today', 'flexible'].includes(urgency)) return false;
  await next(ctx, { ...d, urgency, when: undefined });
  return true;
});
