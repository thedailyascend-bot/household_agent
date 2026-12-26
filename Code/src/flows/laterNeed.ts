// A second need waits its turn: only one request is open at a time, so "a plumber, and also 2 LED bulbs" does the
// plumber first, says so, and starts the bulbs by itself when the first one is settled. Kept for one day.
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { onRequestSettled } from '../services/engine.js';
import { withCtx } from '../conversation/router.js';
import { lastAreaOf } from '../conversation/askWhere.js';
import { needName, next, type Draft } from './service.js';

const KEEP_MS = 24 * 3600_000;

export async function keepForLater(phone: string, d: Draft): Promise<void> {
  const db = await getDb();
  await db.query('update contacts set later_need = $2, later_need_at = $3 where phone = $1', [phone, JSON.stringify(d), clock.now()]);
}

onRequestSettled(async (phone) => {
  const db = await getDb();
  // taken once, even if two things settle at the same time
  const row = (await db.query<{ later_need: string; later_need_at: Date }>(
    `with old as (select phone, later_need, later_need_at from contacts where phone = $1 and later_need is not null for update)
     update contacts c set later_need = null, later_need_at = null from old where c.phone = old.phone returning old.later_need, old.later_need_at`, [phone])).rows[0];
  if (!row || clock.now().getTime() - new Date(row.later_need_at).getTime() > KEEP_MS) return;
  const d = JSON.parse(row.later_need) as Draft;
  await withCtx(phone, async (ctx) => {
    if (ctx.state.flow && ctx.state.flow !== 'confirm' && ctx.state.flow !== 'clarify') return keepForLater(phone, d); // in the middle of something else
    if (d.lat === undefined) { const a = await lastAreaOf(phone); if (a) { d.lat = a.lat; d.lng = a.lng; d.locationName = a.area; } }
    await ctx.reply(ctx.t('later_now', { what: await needName(ctx, d) }));
    await next(ctx, d);
  });
});
