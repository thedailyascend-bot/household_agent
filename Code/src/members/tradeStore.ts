// The further kinds of work of a worker (the first is members.category_id): saved, proved with a photo or PDF,
// and approved or not by the team. Only an approved one brings jobs.
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import path from 'node:path';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { privateDir, uploadsDir } from '../config.js';
import { getDb } from '../db/index.js';
import { t, type Lang, type TextKey } from '../i18n.js';
import { templateMessage } from '../messaging/templates.js';
import { send } from '../messaging/outbox.js';
import { RETENTION } from '../privacy/policy.js';

export interface Trade { id: number; member_id: number; category_id: number; slug: string; name_en: string; name_ta: string; status: 'pending' | 'verified'; experience_years: number | null; about: string | null }
export const MAX_PROOFS = 3;
export const REFUSALS = ['unclear', 'other_work', 'experience'] as const;

/** Their further works that count or wait for the team. */
export async function tradesOf(memberId: number): Promise<Trade[]> {
  const db = await getDb();
  return (await db.query<Trade>(
    `select x.id, x.member_id, x.category_id, c.slug, c.name_en, c.name_ta, x.status, x.experience_years, x.about
     from member_trades x join categories c on c.id = x.category_id
     where x.member_id = $1 and x.status in ('pending', 'verified') order by x.id`, [memberId])).rows.map((x) => ({ ...x, id: Number(x.id), category_id: Number(x.category_id) }));
}

/** undefined: this work is already there. */
export async function addTrade(memberId: number, categoryId: number, years: number, about: string): Promise<number | undefined> {
  const r = (await (await getDb()).query<{ id: number }>(
    `insert into member_trades (member_id, category_id, experience_years, about, created_at) values ($1, $2, $3, $4, $5)
     on conflict (member_id, category_id) where status in ('pending', 'verified') do nothing returning id`, [memberId, categoryId, years, about, clock.now()])).rows[0];
  return r && Number(r.id);
}

/** Moves the photo or PDF into the private folder, like an ID photo. How many there are now; undefined: no longer waiting, or full. */
export async function addProof(tradeId: number, phone: string, uploadedFile: string): Promise<number | undefined> {
  const db = await getDb();
  const name = path.basename(uploadedFile);
  const n = await db.transaction(async (tx) => {
    const x = (await tx.query<{ member_id: number }>("select member_id from member_trades where id = $1 and status = 'pending' for update", [tradeId])).rows[0];
    const have = Number((await tx.query<{ n: number }>('select count(*)::int as n from member_files where trade_id = $1', [tradeId])).rows[0]!.n);
    if (!x || have >= MAX_PROOFS) return undefined;
    await tx.query("insert into member_files (member_id, kind, trade_id, file, created_at) values ($1, 'trade_proof', $2, $3, $4)", [x.member_id, tradeId, name, clock.now()]);
    await tx.query(`update messages set body = jsonb_build_object('kind', kind, 'private', true, 'purpose', 'trade_proof')
       where phone = $1 and kind in ('image', 'document') and body->>'file' = $2`, [phone, name]);
    return have + 1;
  });
  if (n === undefined) return undefined;
  const from = path.join(uploadsDir(), name);
  mkdirSync(privateDir(), { recursive: true });
  if (existsSync(from)) renameSync(from, path.join(privateDir(), name));
  return n;
}

export type Decision = 'approve' | 'reject' | 'remove';
/** undefined: somebody already decided. told: whether the worker could be told. */
export async function decideTrade(tradeId: number, decision: Decision, admin: string, reason?: (typeof REFUSALS)[number]): Promise<{ told: boolean } | undefined> {
  const db = await getDb(), now = clock.now();
  const next = decision === 'approve' ? 'verified' : decision === 'reject' ? 'rejected' : 'removed';
  const x = await db.transaction(async (tx) => {
    const r = (await tx.query<any>(
      `update member_trades x set status = $2, reason = $3, decided_at = $4, decided_by = $5 from members m, contacts k, categories c
       where x.id = $1 and x.status = $6 and m.id = x.member_id and k.phone = m.phone and c.id = x.category_id
       returning x.member_id, x.category_id, m.ref, m.phone, k.ref as contact_ref, k.lang, c.slug, c.name_en, c.name_ta`,
      [tradeId, next, reason ?? null, now, admin, decision === 'remove' ? 'verified' : 'pending'])).rows[0];
    if (!r) return undefined;
    await tx.query('update member_files set delete_after = coalesce(delete_after, $2) where trade_id = $1', [tradeId, new Date(now.getTime() + RETENTION.idPhotosAfterDecisionDays * 86400_000)]);
    await audit({ actor: admin, action: `member.trade_${next}`, subjectRef: r.ref, reason: reason ?? undefined, data: { trade: r.slug } }, tx);
    return r;
  });
  if (!x) return undefined;
  const lang: Lang = x.lang ?? 'en';
  const key = (decision === 'approve' ? 'trd_ok' : decision === 'remove' ? 'trd_removed' : `trd_no_${reason}`) as TextKey;
  const text = t(lang, key, { work: lang === 'ta' ? x.name_ta : x.name_en });
  // the team's own message: with its template it arrives even when they have been quiet for a day
  const told = (await send(x.phone, templateMessage('support_reply', lang, [text], ['sup:start']), { aboutRef: x.contact_ref })) === 'sent';
  if (told) {
    await db.query(`insert into support_messages (chat_id, sender, body, created_by, created_at)
      select id, 'team', $2, $3, $4 from support_chats where phone = $1 and status = 'open'`, [x.phone, text, admin, now]);
  }
  if (decision === 'approve') await (await import('../services/waitlist.js')).waitlistFor(Number(x.member_id), Number(x.category_id));
  return { told };
}
