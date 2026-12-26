// "Stop messaging me": from now on the chat sends nothing on its own (no follow-ups, house alerts, weekly notes or
// job alerts). It still answers when they write. START MESSAGES turns it on again. Works before "I agree" too.
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { norm, registerCommand } from '../conversation/router.js';
import { cancelOpen, openRequestOf } from '../services/engine.js';

const STOP = /\b(stop|don'?t|dont|do not|no more|never|quit)\b.{0,25}\b(messag\w*|msgs?|msging|texts?|texting|spam\w*|disturb\w*|notifications?)\b|\b(messag\w*|msgs?) (anuppa ?(dh|th)\w*|panna ?(dh|th)\w*|venam|vendam|vendaam)\b|\bdisturb panna ?(dh|th)\w*|(மெசேஜ்|செய்தி).{0,12}(வேண்டாம்|அனுப்பாத|அனுப்ப வேண்டாம்)/i;
/** Someone else is messaging them (a complaint), or only the house alerts are meant. */
const NOT_US = /\b(he|him|his|she|her|they|worker|plumber|electrician|carpenter|painter|mechanic|broker|owner|shop|guy|person|house|property|flat|until|till|now i|delete)\b/i;
const BARE = new Set(['stop', 'unsubscribe', 'stop all', 'opt out', 'நிறுத்து']);

registerCommand((text) => BARE.has(norm(text)) || (STOP.test(text) && !NOT_US.test(text) && text.split(/\s+/).length <= 10), async (ctx) => {
  // "stop" while filling in the joining form stops the form, not our messages
  if (ctx.state.flow === 'register' && norm(ctx.text) === 'stop') { await ctx.clearState(); return ctx.reply(ctx.t('reg_paused')); }
  const db = await getDb();
  const now = clock.now();
  const searching = await openRequestOf(ctx.phone);
  // a bare "stop" while we are searching stops the search; the messages go on
  if (searching && BARE.has(norm(ctx.text))) { await cancelOpen(ctx.phone); return ctx.reply(ctx.t('stop_search')); }
  await db.query('update contacts set quiet_since = coalesce(quiet_since, $2), later_need = null, later_need_at = null where phone = $1', [ctx.phone, now]);
  if (searching) await cancelOpen(ctx.phone);
  await db.query('update property_alerts set stopped_at = $2 where seeker_phone = $1 and stopped_at is null', [ctx.phone, now]);
  await db.query("update waitlist set done_at = $2, done_reason = 'stopped' where seeker_phone = $1 and done_at is null", [ctx.phone, now]);
  // workers and shops: no job alerts either, until they say ON
  const off = (await db.query("update members set off_until = '9999-12-31T00:00:00Z', updated_at = $2 where phone = $1 and role in ('worker', 'shop') and status in ('verified', 'suspended') returning 1", [ctx.phone, now])).rows.length;
  await audit({ actor: ctx.contact.ref, action: 'messages.stopped', subjectRef: ctx.contact.ref });
  if (ctx.state.flow && ctx.state.flow !== 'consent') await ctx.clearState();
  await ctx.reply(ctx.t(off ? 'quiet_on_member' : searching ? 'quiet_on_search' : 'quiet_on'));
}, { beforeConsent: true });

registerCommand((text) => ['start messages', 'start messaging', 'start message', 'resume messages', 'message me again'].includes(norm(text)), async (ctx) => {
  await (await getDb()).query('update contacts set quiet_since = null where phone = $1', [ctx.phone]);
  await ctx.reply(ctx.t('quiet_off'));
});
