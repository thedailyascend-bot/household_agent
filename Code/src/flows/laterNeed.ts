// A second need waits its turn: only one request is open at a time, so "a plumber, and also 2 LED bulbs" does the
// plumber first, says so, and starts the bulbs by itself when the first one is settled. Kept for one day.
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { cancelOpen, isSettled, onRequestSettled, openRequestOf } from '../services/engine.js';
import { tradesIn } from '../services/understand.js';
import { registerSureText, withCtx } from '../conversation/router.js';
import { lastAreaOf } from '../conversation/askWhere.js';
import { needName, next, type Draft } from './service.js';

const KEEP_MS = 24 * 3600_000;

export async function keepForLater(phone: string, d: Draft): Promise<void> {
  const db = await getDb();
  await db.query('update contacts set later_need = $2, later_need_at = $3 where phone = $1', [phone, JSON.stringify(d), clock.now()]);
}

/** The need that waits its turn, if there is one. */
export async function laterNeed(phone: string): Promise<Draft | undefined> {
  const r = (await (await getDb()).query<{ later_need: string | null; later_need_at: Date }>('select later_need, later_need_at from contacts where phone = $1', [phone])).rows[0];
  return r?.later_need && clock.now().getTime() - new Date(r.later_need_at).getTime() <= KEEP_MS ? (typeof r.later_need === 'string' ? JSON.parse(r.later_need) : r.later_need) : undefined;
}
const dropLater = async (phone: string) => (await getDb()).query('update contacts set later_need = null, later_need_at = null where phone = $1', [phone]);

// "cancel the painter" while the electrician is looked for and the painter waits: only the painter goes.
// "cancel everything": both, and nothing starts by itself afterwards.
const DROP = /\b(cancel|stop|remove|drop|forget|leave|no need|not needed|don'?t need|dont need|do not need|vendam|vendaam|venam)\b|வேண்டாம்|ரத்து/i;
const ALL = /\b(everything|all|both|ellam|ellaam|rendum|rendaiyum)\b|எல்லா|இரண்டும்|ரெண்டும்/i;
registerSureText(async (ctx) => {
  if (!DROP.test(ctx.text) || ctx.text.split(/\s+/).length > 10) return false;
  const open = await openRequestOf(ctx.phone), later = await laterNeed(ctx.phone);
  if (ALL.test(ctx.text) && (open || later) && !/[?？]/.test(ctx.text)) {
    await dropLater(ctx.phone);
    if (open) { await cancelOpen(ctx.phone); await isSettled(ctx.phone); }
    if (ctx.state.flow) await ctx.clearState();
    await ctx.reply(ctx.t('all_cancelled'));
    return true;
  }
  if (!later) return false;
  const waits = [later, ...(later.nextNeed ? [later.nextNeed] : [])];
  const slugs = (await (await getDb()).query<{ id: number; slug: string }>('select id, slug from categories where id = any($1::bigint[])', [[...waits.map((w) => w.categoryId), open?.category_id].filter(Boolean)])).rows;
  const slug = (id: unknown) => slugs.find((x) => Number(x.id) === Number(id))?.slug ?? '';
  const said = tradesIn(ctx.text), isItem = (w: Draft) => w.module === 'shop' && (w.description ?? '').toLowerCase().split(/[^\p{L}]+/u).some((w) => w.length > 3 && ctx.text.toLowerCase().includes(w));
  const gone = waits.find((w) => isItem(w) || (said.includes(slug(w.categoryId)) && !said.includes(slug(open?.category_id))));
  if (!gone) return false;
  const left = waits.find((w) => w !== gone);
  if (left) { const { nextNeed: _, ...alone } = left; await keepForLater(ctx.phone, alone); } else await dropLater(ctx.phone);
  await ctx.reply(ctx.t(open ? 'later_dropped' : 'later_dropped_only', { what: await needName(ctx, gone) }));
  return true;
}, 7);

onRequestSettled(async (phone) => {
  const db = await getDb();
  // taken once, even if two things settle at the same time
  const row = (await db.query<{ later_need: string; later_need_at: Date }>(
    `with old as (select phone, later_need, later_need_at from contacts where phone = $1 and later_need is not null for update)
     update contacts c set later_need = null, later_need_at = null from old where c.phone = old.phone returning old.later_need, old.later_need_at`, [phone])).rows[0];
  if (!row || clock.now().getTime() - new Date(row.later_need_at).getTime() > KEEP_MS) return;
  const { nextNeed: after, ...d } = JSON.parse(row.later_need) as Draft;
  await withCtx(phone, async (ctx) => {
    if (ctx.state.flow && ctx.state.flow !== 'confirm' && ctx.state.flow !== 'clarify') return keepForLater(phone, after ? { ...d, nextNeed: after } : d); // in the middle of something else
    if (d.lat === undefined) { const a = await lastAreaOf(phone); if (a) { d.lat = a.lat; d.lng = a.lng; d.locationName = a.area; } }
    await ctx.reply(ctx.t('later_now', { what: await needName(ctx, d) }));
    if (after) await keepForLater(phone, after); // the third of three
    await next(ctx, d);
  });
});
