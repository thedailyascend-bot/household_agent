// Customer requests:
//  - "Find a worker": what -> (problem) -> when -> where -> engine.
//  - "Find an item":  item -> (shop type, if unclear) -> where -> engine (shops are asked "in stock?").
// Free text anywhere ("pipe leak, need plumber now in Ambattur OT", "2 metre PVC pipe venum") skips
// the steps it already answers; if it could be either a worker or an item, the person is asked.
import { getDb } from '../db/index.js';
import type { TextKey } from '../i18n.js';
import { norm, registerChoice, registerCommand, registerDirectText, registerFlow, setFreeTextHandler, setNeedStarter, type Ctx } from '../conversation/router.js';
import { startFromText as startPropertyFromText } from './property.js';
import { categories } from '../members/members.js';
import { assign, cancelOpen, createRequest, openRequestOf, respond } from '../services/engine.js';
import { specificWhen } from '../services/when.js';
import { keepPhoto } from '../services/requestChanges.js';
import { askWhere, lastAreaOf } from '../conversation/askWhere.js';
import { areaOf, findPlace } from '../services/places.js';
import { keywordUnderstander, notOffered, oneLine, understander, type Module, type Understanding, type Urgency } from '../services/understand.js';

// typed: they wrote the need in their own words, so only what is truly missing is asked (no "when?": today)
interface Draft {
  module?: Module; categoryId?: number; description?: string; urgency?: Urgency; lat?: number; lng?: number; locationName?: string; text?: string; typed?: boolean;
  /** A set time ("tomorrow 10am"): at = ms. */
  when?: { at: number; label: string };
  /** A photo of the problem, sent while asking. */
  photo?: string;
}

const data = (ctx: Ctx) => ctx.state.data as Draft;
const catName = (ctx: Ctx, c: { name_en: string; name_ta: string }) => (ctx.lang === 'ta' ? c.name_ta : c.name_en);

async function askWhat(ctx: Ctx, prefix?: string, keep: Draft = {}): Promise<void> {
  const cats = await categories('service');
  await ctx.setState('service', 'what', { ...keep, module: 'service' }); // keep: what they already typed
  await ctx.reply({ kind: 'list', text: (prefix ? `${prefix}\n\n` : '') + ctx.t('svc_ask_what'), buttonLabel: ctx.t('menu_button'),
    sections: [{ rows: cats.map((c) => ({ id: `svc:cat:${c.id}`, title: catName(ctx, c) })) }] });
}

async function askShopType(ctx: Ctx, d: Draft): Promise<void> {
  const cats = await categories('shop');
  await ctx.setState('service', 'shop_cat', d);
  await ctx.reply({ kind: 'list', text: ctx.t('shop_ask_category'), buttonLabel: ctx.t('menu_button'),
    sections: [{ rows: cats.map((c) => ({ id: `svc:shopcat:${c.id}`, title: catName(ctx, c) })) }] });
}

/** Asks for whatever is still missing, or starts the search. */
async function next(ctx: Ctx, d: Draft): Promise<void> {
  const module = d.module ?? 'service';
  if (module === 'shop' && !d.categoryId) return askShopType(ctx, d);
  if (d.description === undefined) {
    await ctx.setState('service', 'describe', d);
    return ctx.reply(ctx.t('svc_ask_describe'));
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
    lat: d.lat, lng: d.lng, locationName: d.locationName, photo: d.photo,
    ...(d.when && d.when.at > Date.now() ? { preferredTime: new Date(d.when.at), preferredLabel: d.when.label } : {}),
  });
  if (existing) await ctx.reply(ctx.t('svc_already_open'));
}

/** "Plumber · Today", "Hardware: 2 metre PVC pipe" */
async function lookingFor(ctx: Ctx, d: Draft): Promise<string> {
  const db = await getDb();
  const c = (await db.query<{ name_en: string; name_ta: string }>('select name_en, name_ta from categories where id = $1', [d.categoryId])).rows[0];
  const cat = c ? catName(ctx, c) : '';
  if ((d.module ?? 'service') === 'shop') return d.description ? `${cat}: ${oneLine(d.description, 60)}` : cat;
  return `${cat} · ${d.when?.label ?? ctx.t(`when_${d.urgency ?? 'today'}` as TextKey)}`;
}

async function blockedByOpen(ctx: Ctx): Promise<boolean> {
  if (!(await openRequestOf(ctx.phone))) return false;
  await ctx.clearState();
  await ctx.reply(ctx.t('svc_already_open'));
  return true;
}

async function fromUnderstanding(ctx: Ctx, u: Understanding, text = ''): Promise<void> {
  const w = u.module === 'service' ? specificWhen(text) : undefined;
  const db = await getDb();
  const cat = (await db.query<{ id: number }>('select id from categories where slug = $1 and module = $2', [u.categorySlug, u.module])).rows[0];
  if (!cat) return u.module === 'shop' ? askShopType(ctx, { module: 'shop', description: u.description, typed: true }) : askWhat(ctx, undefined, { description: u.description, typed: true });
  if (await blockedByOpen(ctx)) return;
  return next(ctx, {
    module: u.module, categoryId: Number(cat.id), description: u.description, urgency: w ? 'flexible' : u.urgency, typed: true,
    ...(w ? { when: { at: w.at.getTime(), label: w.label } } : {}),
    ...(u.place ? { lat: u.place.lat, lng: u.place.lng, locationName: u.place.name } : {}),
  });
}

async function fromText(ctx: Ctx, text: string, only?: Module): Promise<boolean> {
  const u = await understander().understand(text, only, ctx.contact.ref);
  if (!u) return false;
  if ('property' in u) return startPropertyFromText(ctx, text, u.property); // the AI read it as property
  if ('ambiguous' in u) return askKind(ctx, text);
  await fromUnderstanding(ctx, u, text);
  return true;
}

/** "Worker or item?" for words that fit both ("need a new tap"): one free tap instead of an AI call. */
async function askKind(ctx: Ctx, text: string): Promise<boolean> {
  await ctx.setState('service', 'kind', { text });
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
      return askWhat(ctx, ctx.t('not_understood'));
    case 'item':
      if (!text) return ctx.reply(ctx.t('shop_ask_item'));
      if (await fromText(ctx, text, 'shop')) return;
      return askShopType(ctx, { module: 'shop', description: oneLine(text), typed: true }); // item not recognised: ask the shop type
    case 'shop_cat':
      if (!id.startsWith('svc:shopcat:')) return askShopType(ctx, d);
      return next(ctx, { ...d, module: 'shop', categoryId: Number(id.slice(12)) });
    case 'kind': {
      const only = id === 'svc:kind:shop' ? 'shop' : id === 'svc:kind:service' ? 'service' : undefined;
      if (!only || !d.text) return askWhat(ctx);
      // the words usually already name both options: only ask the AI reader if they do not
      const u = (await keywordUnderstander.understand(d.text, only)) ?? (await understander().understand(d.text, only, ctx.contact.ref));
      if (u && !('ambiguous' in u) && !('property' in u)) return fromUnderstanding(ctx, u, d.text);
      return only === 'shop' ? askShopType(ctx, { module: 'shop', description: oneLine(d.text), typed: true }) : askWhat(ctx, undefined, { description: oneLine(d.text), typed: true });
    }
    case 'describe':
      if (!text) return ctx.reply(ctx.t('svc_ask_describe'));
      return next(ctx, { ...d, description: text === '-' ? '' : oneLine(text) });
    case 'when': {
      const w = text ? specificWhen(text) : undefined;
      if (w) return next(ctx, { ...d, urgency: 'flexible', when: { at: w.at.getTime(), label: w.label } });
      const u = id.replace('svc:when:', '') as Urgency;
      if (!['now', 'today', 'flexible'].includes(u)) return next(ctx, d);
      return next(ctx, { ...d, urgency: u });
    }
    case 'where': {
      if (id === 'svc:where:last') {
        const last = await lastAreaOf(ctx.phone);
        if (last) return next(ctx, { ...d, lat: last.lat, lng: last.lng, locationName: last.area });
      }
      // The area shown to workers/shops is the nearest locality, never the pin's own label or street address.
      if (ctx.inbound.kind === 'location') return next(ctx, { ...d, lat: ctx.inbound.lat, lng: ctx.inbound.lng, locationName: areaOf(ctx.inbound.lat, ctx.inbound.lng) });
      const place = text ? findPlace(text) : undefined;
      if (!place) return ctx.reply({ kind: 'location_request', text: ctx.t('svc_bad_where') });
      return next(ctx, { ...d, lat: place.lat, lng: place.lng, locationName: place.name });
    }
  }
  return askWhat(ctx);
}

registerFlow('service', {
  start: async (ctx) => { if (!(await blockedByOpen(ctx))) await askWhat(ctx); },
  handle,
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
  if (only === 'shop') await askShopType(ctx, { module: 'shop', description: oneLine(text), typed: true });
  else await askWhat(ctx, undefined, { description: oneLine(text), typed: true });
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
  const cancelled = await cancelOpen(ctx.phone);
  await ctx.reply(ctx.t(cancelled ? 'svc_cancelled' : 'svc_nothing_to_cancel'));
});

// Buttons on alerts (workers/shops) and on "X is available" (customers). Each checks it belongs to the tapper.
registerChoice('job:', async (ctx, id) => {
  const [, action, raw] = id.split(':');
  const alertId = Number(raw);
  if (!Number.isInteger(alertId)) return;
  if (action === 'avail') return respond(alertId, ctx.phone, 'available');
  if (action === 'no') return respond(alertId, ctx.phone, 'declined');
  if (action === 'pick') {
    const db = await getDb();
    const a = (await db.query<{ request_id: number }>('select request_id from alerts where id = $1', [alertId])).rows[0];
    if (a) await assign(Number(a.request_id), { alertId, seekerPhone: ctx.phone });
  }
});
