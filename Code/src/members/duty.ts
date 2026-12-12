// On / off duty: a member sends OFF (or "off today", "on leave till Monday") and gets no job alerts until they
// send ON or the time passes, so a sick day never costs them points for unanswered alerts. Coming back
// (ON, or the set time) re-asks anyone waiting nearby for their kind of help ("notify me").
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { t, type Lang } from '../i18n.js';
import { cancelJobs, enqueue, registerJobHandler } from '../jobs/queue.js';
import { send } from '../messaging/outbox.js';
import { norm, registerCommand, type Ctx } from '../conversation/router.js';
import { registerAction } from '../conversation/actions.js';
import { readWhen } from '../services/when.js';
import { waitlistFor } from '../services/waitlist.js';

const IST = 5.5 * 3600_000;
const OFF_WORDS = ['off', 'off duty', 'pause alerts', 'stop alerts', 'leave', 'on leave', 'busy', 'விடுப்பு'];
const ON_WORDS = ['on', 'on duty', 'start alerts', 'resume', 'back', 'i am back', 'available again', 'பணியில்'];
const OFF_RULE = /\b(off duty|on leave|taking (a )?leave|not available (today|tomorrow|till|until)|no (jobs|alerts|work) (today|tomorrow|till|until)|pause (my )?alerts|stop (my )?alerts|holiday|sick today)\b|leave (today|tomorrow|till|until)|விடுப்பு/;
const ON_RULE = /\b(back on duty|i am back|i'm back|available again|resume (my )?alerts|start (my )?alerts|on duty)\b/;

interface Duty { id: number; ref: string; off_until: Date | null }
async function membersOf(phone: string): Promise<Duty[]> {
  const db = await getDb();
  return (await db.query<Duty>("select id, ref, off_until from members where phone = $1 and status in ('verified', 'suspended') and role in ('worker', 'shop')", [phone])).rows;
}

/** "off today" -> 6 am tomorrow; "till Monday" -> that day 6 am; a time named -> then; else until ON. */
export function offUntil(text: string, now = clock.now()): { until: Date; label: string | null } {
  const lower = text.toLowerCase();
  const local = new Date(now.getTime() + IST);
  const sixAm = (days: number) => new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + days, 6, 0) - IST);
  if (/\b(today|tonight|inniku|indru)\b|இன்று/.test(lower)) return { until: sixAm(1), label: 'tomorrow 6 am' };
  const w = readWhen(lower.replace(/\b(till|until|upto|up to)\b/g, ' '), now);
  if (w && /\b(till|until|upto|up to|from)\b|வரை/.test(lower)) {
    const l = new Date(w.at.getTime() + IST);
    const at = /\d\s*(am|pm)|:\d\d/.test(lower) ? w.at : new Date(Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate(), 6, 0) - IST);
    return { until: at, label: w.label.split(',')[0]! };
  }
  if (/\b(tomorrow|naalai)\b|நாளை/.test(lower)) return { until: sixAm(2), label: 'day after tomorrow 6 am' };
  return { until: new Date('9999-12-31T00:00:00Z'), label: null };
}

async function goOff(ctx: Ctx, text: string): Promise<void> {
  const ms = await membersOf(ctx.phone);
  if (!ms.length) return void (await ctx.reply(ctx.t('duty_not_member')));
  const { until, label } = offUntil(text);
  const db = await getDb();
  for (const m of ms) {
    await db.query('update members set off_until = $2, updated_at = $3 where id = $1', [m.id, until, clock.now()]);
    await cancelJobs(`duty:${m.ref}`);
    if (label) await enqueue({ type: 'member.duty_on', key: `duty:${m.ref}`, runAt: until, payload: { memberId: m.id } });
    await audit({ actor: m.ref, action: 'member.off_duty', subjectRef: m.ref, data: { until: label ? until.toISOString() : 'until ON' } });
  }
  await ctx.reply(label ? ctx.t('duty_off_until', { until: label }) : ctx.t('duty_off'));
}

async function goOn(ctx: Ctx): Promise<void> {
  const ms = await membersOf(ctx.phone);
  if (!ms.length) return void (await ctx.reply(ctx.t('duty_not_member')));
  const db = await getDb();
  for (const m of ms) {
    await db.query('update members set off_until = null, updated_at = $2 where id = $1', [m.id, clock.now()]);
    await cancelJobs(`duty:${m.ref}`);
    await audit({ actor: m.ref, action: 'member.on_duty', subjectRef: m.ref });
  }
  await ctx.reply(ctx.t('duty_on'));
  for (const m of ms) await waitlistFor(Number(m.id));
}

registerCommand((text) => OFF_WORDS.includes(norm(text)) || /^(off|leave)\s+(today|tomorrow|till .+|until .+)$/.test(norm(text)), (ctx) => goOff(ctx, ctx.text));
registerCommand((text) => ON_WORDS.includes(norm(text)), goOn);

const isOff = (ms: Duty[]) => ms.some((m) => m.off_until && new Date(m.off_until) > clock.now());
registerAction({
  name: 'duty_off',
  needs: 'text',
  about: 'Members: pause their job alerts (off duty, sick, on leave), until they say ON or until a day they name. Value: when they will be back, if said.',
  rule: (t) => OFF_RULE.test(t),
  order: 35,
  plan: async (ctx, value) => {
    const ms = await membersOf(ctx.phone);
    if (!ms.length) return null;
    if (value === '\u0000probe') return { arg: '' };
    const { label } = offUntil(value);
    return { arg: label ?? 'on', question: label ? ctx.t('duty_q_until', { until: label }) : ctx.t('duty_q') };
  },
  run: (ctx, _arg, value) => goOff(ctx, value),
});
registerAction({
  name: 'duty_on',
  about: 'Members: start getting job alerts again (back on duty).',
  rule: (t) => ON_RULE.test(t),
  order: 35,
  plan: async (ctx) => (isOff(await membersOf(ctx.phone)) ? { arg: '' } : null),
  run: (ctx) => goOn(ctx),
});

// The set time has come: back on duty by itself.
registerJobHandler('member.duty_on', async (p) => {
  const db = await getDb();
  const m = (await db.query<{ id: number; ref: string; phone: string; off_until: Date | null; lang: Lang }>(
    'select m.id, m.ref, m.phone, m.off_until, k.lang from members m join contacts k on k.phone = m.phone where m.id = $1', [p.memberId])).rows[0];
  if (!m || !m.off_until || new Date(m.off_until) > clock.now()) return;
  await db.query('update members set off_until = null, updated_at = $2 where id = $1', [m.id, clock.now()]);
  await audit({ actor: 'system', action: 'member.on_duty', subjectRef: m.ref, reason: 'time_reached' });
  await send(m.phone, { kind: 'text', text: t(m.lang ?? 'en', 'duty_back') });
  await waitlistFor(Number(m.id));
});
