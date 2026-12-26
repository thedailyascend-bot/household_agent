// A member's profile photo: the picture customers see on the "X is available" card. The member sends it
// themselves (PHOTO), for this purpose only: the ID photo and selfie from the identity check are never used.
// It is removed with their data (DELETE MY DATA), when they send a new one, or by the team if unsuitable.
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { filesDir, uploadsDir } from '../config.js';
import { getDb } from '../db/index.js';
import { norm, registerChoice, registerCommand, registerFlow, registerSureText, route, type Ctx } from '../conversation/router.js';
import { keywordUnderstander } from '../services/understand.js';
import { registerDeletionHook } from '../privacy/delete.js';

const WORDS = ['photo', 'profile photo', 'my photo', 'dp', 'profile pic', 'change photo', 'புகைப்படம்', 'என் புகைப்படம்'];

/** The member's photo file (in the files folder), if they have one and it is still there. */
export async function profilePhotoOf(memberId: number): Promise<string | undefined> {
  const db = await getDb();
  const f = (await db.query<{ profile_photo: string | null }>('select profile_photo from members where id = $1', [memberId])).rows[0]?.profile_photo;
  return f && existsSync(path.join(filesDir(), path.basename(f))) ? path.basename(f) : undefined;
}

/** During joining: the photo goes on the application itself (it is shown only once they are approved). */
export async function setJoinPhoto(memberId: number, phone: string, file: string): Promise<void> {
  const name = path.basename(file);
  mkdirSync(filesDir(), { recursive: true });
  const from = path.join(uploadsDir(), name);
  if (existsSync(from)) renameSync(from, path.join(filesDir(), name));
  const db = await getDb();
  const old = (await db.query<{ profile_photo: string | null }>('select profile_photo from members where id = $1', [memberId])).rows[0]?.profile_photo;
  await db.query('update members set profile_photo = $2, updated_at = $3 where id = $1', [memberId, name, clock.now()]);
  await db.query(`update messages set body = jsonb_build_object('kind', 'image', 'private', true, 'purpose', 'profile_photo')
                  where phone = $1 and kind = 'image' and body->>'file' = $2`, [phone, name]);
  if (old && old !== name) drop([old]);
}

const ASK_EVERY_MS = 3 * 86400_000;
/** A member with no photo who just said Available (WhatsApp's window is open): asked for one, at most every 3 days. */
export async function askForPhotoIfMissing(memberId: number): Promise<{ phone: string } | undefined> {
  const db = await getDb();
  const now = clock.now();
  const r = (await db.query<{ phone: string }>(
    `update members set photo_asked_at = $2 where id = $1 and profile_photo is null and (photo_asked_at is null or photo_asked_at < $3)
     returning phone`, [memberId, now, new Date(now.getTime() - ASK_EVERY_MS)])).rows[0];
  return r;
}

/** Every file in use as a profile photo (the stray-file sweep keeps these). */
export async function profilePhotoFiles(): Promise<string[]> {
  const db = await getDb();
  return (await db.query<{ f: string }>('select distinct profile_photo as f from members where profile_photo is not null')).rows.map((r) => r.f);
}

const drop = (files: (string | null | undefined)[]) => {
  for (const f of files) if (f) { try { rmSync(path.join(filesDir(), path.basename(f)), { force: true }); } catch { /* already gone */ } }
};

/** Sets (file) or removes (null) the photo on every membership of this number. */
async function setPhoto(phone: string, file: string | null, actor: string): Promise<boolean> {
  const db = await getDb();
  const ms = (await db.query<{ id: number; ref: string; profile_photo: string | null }>(
    "select id, ref, profile_photo from members where phone = $1 and status <> 'draft' and status <> 'rejected'", [phone])).rows;
  if (!ms.length) return false;
  if (file) {
    mkdirSync(filesDir(), { recursive: true });
    const from = path.join(uploadsDir(), file);
    if (existsSync(from)) renameSync(from, path.join(filesDir(), file));
  }
  await db.transaction(async (tx) => {
    await tx.query('update members set profile_photo = $2, updated_at = $3 where id = any($1::bigint[])', [ms.map((m) => m.id), file, clock.now()]);
    // the chat record no longer points at the chat copy
    if (file) await tx.query(`update messages set body = jsonb_build_object('kind', 'image', 'private', true, 'purpose', 'profile_photo')
                              where phone = $1 and kind = 'image' and body->>'file' = $2`, [phone, file]);
    for (const m of ms) await audit({ actor, action: file ? 'member.profile_photo_set' : 'member.profile_photo_removed', subjectRef: m.ref }, tx);
  });
  drop(ms.map((m) => m.profile_photo).filter((f) => f !== file));
  return true;
}

/** The team removes an unsuitable photo (dashboard). */
export async function removeProfilePhoto(memberId: number, actor: string): Promise<boolean> {
  const db = await getDb();
  const m = (await db.query<{ phone: string; profile_photo: string | null }>('select phone, profile_photo from members where id = $1', [memberId])).rows[0];
  if (!m?.profile_photo) return false;
  return setPhoto(m.phone, null, actor);
}

async function isMember(ctx: Ctx): Promise<boolean> {
  const db = await getDb();
  return !!(await db.query("select 1 from members where phone = $1 and status <> 'draft' and status <> 'rejected' limit 1", [ctx.phone])).rows.length;
}

async function ask(ctx: Ctx): Promise<void> {
  if (!(await isMember(ctx))) { await ctx.clearState(); return void (await ctx.reply(ctx.t('pp_not_member'))); }
  const db = await getDb();
  const has = (await db.query("select 1 from members where phone = $1 and profile_photo is not null limit 1", [ctx.phone])).rows.length > 0;
  await ctx.setState('photo', 'wait', {});
  await ctx.reply(has
    ? { kind: 'buttons', text: ctx.t('pp_ask'), buttons: [{ id: 'pp:remove', title: ctx.t('pp_btn_remove') }, { id: 'nav:menu', title: ctx.t('btn_menu') }] }
    : { kind: 'buttons', text: ctx.t('pp_ask'), buttons: [{ id: 'nav:menu', title: ctx.t('btn_menu') }] });
}

registerFlow('photo', {
  start: ask,
  handle: async (ctx) => {
    if (ctx.inbound.kind !== 'image') {
      // no photo after all, but something else they want: that is what they get
      if (ctx.inbound.kind !== 'text' || !(/\b(no|not now|later|leave|cancel|stop|how|what|why|when)\b|[?？]|வேண்டாம்|பிறகு/i.test(ctx.text) || (await keywordUnderstander.understand(ctx.text)))) return void (await ctx.reply(ctx.t('pp_need_photo')));
      await ctx.clearState();
      return route(ctx.inbound);
    }
    const member = (await getDb()).query<{ ref: string }>('select ref from members where phone = $1 limit 1', [ctx.phone]);
    await setPhoto(ctx.phone, path.basename(ctx.inbound.file), (await member).rows[0]?.ref ?? 'member');
    await ctx.clearState();
    await ctx.reply(ctx.t('pp_saved'));
  },
  typedSteps: ['wait'],
});
registerCommand((text) => WORDS.includes(norm(text)), ask);
registerChoice('pp:start', ask);
registerSureText(async (ctx) => {
  if (!/\b(delete|remove|take (down|off))\b.{0,14}\b(photo|picture|pic)\b/i.test(ctx.text) || !(await (await getDb()).query('select 1 from members where phone = $1', [ctx.phone])).rows.length) return false;
  await route({ phone: ctx.phone, channel: 'sim', kind: 'choice', id: 'pp:remove', title: ctx.text });
  return true;
}, 6);
registerChoice('pp:remove', async (ctx) => {
  const db = await getDb();
  const ref = (await db.query<{ ref: string }>('select ref from members where phone = $1 limit 1', [ctx.phone])).rows[0]?.ref ?? 'member';
  await setPhoto(ctx.phone, null, ref);
  await ctx.clearState();
  await ctx.reply(ctx.t('pp_removed'));
});

registerDeletionHook(async (person) => {
  if (!person.memberIds.length) return;
  const db = await getDb();
  drop((await db.query<{ f: string }>('select profile_photo as f from members where id = any($1::bigint[])', [person.memberIds])).rows.map((r) => r.f));
});
