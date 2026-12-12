// Each person's memory: one plain line per key event, kept 90 days, read by the AI's decision so a reply fits
// what happened to them ("thank you" after an appeal granted with a warning gets a kind reminder too).
// Written from the legal log (audit) as each event is recorded, so every feature that logs an event feeds it.
// No names or phone numbers in a note; the team's reason is kept short.
import { clock } from './clock.js';
import { getDb, type Tx } from './db/index.js';
import type { AuditEntry } from './audit.js';

type Q = Tx | Awaited<ReturnType<typeof getDb>>;
const KEEP_DAYS = 90;
const SHOWN = 5;
const short = (s: unknown, n = 120) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** Adds a note to a person's memory (nothing if the contact is gone). */
export async function remember(phone: string | null | undefined, note: string, q?: Q, at = clock.now()): Promise<void> {
  if (!phone || !note) return;
  const db = q ?? (await getDb());
  await db.query('insert into contact_memory (phone, note, created_at) select phone, $2, $3 from contacts where phone = $1', [phone, short(note, 300), at]);
}

/** The latest notes, newest first, with when ("today", "3 days ago"). */
export async function memoryOf(phone: string): Promise<string[]> {
  const db = await getDb();
  const now = clock.now();
  await db.query('delete from contact_memory where created_at < $1', [new Date(now.getTime() - KEEP_DAYS * 86400_000)]);
  const rows = (await db.query<{ note: string; days: number }>(
    `select note, floor(extract(epoch from ($2::timestamptz - created_at)) / 86400)::int as days from contact_memory
     where phone = $1 order by created_at desc, id desc limit $3`, [phone, now, SHOWN])).rows;
  return rows.map((r) => `${r.days <= 0 ? 'today' : r.days === 1 ? 'yesterday' : `${r.days} days ago`}: ${r.note}`);
}

const memberPhone = async (q: Q, ref: string) => (await q.query<{ phone: string }>('select phone from members where ref = $1', [ref])).rows[0]?.phone;

/** Called by audit() for every log entry: key events become memory notes for the people they are about. */
export async function memoryFromAudit(e: AuditEntry, q: Q, at = clock.now()): Promise<void> {
  const ref = e.subjectRef;
  if (!ref) return;
  const note = (phone: string | undefined, text: string) => remember(phone, text, q, at);
  switch (e.action) {
    case 'appeal.filed': case 'appeal.granted': case 'appeal.granted_warning': case 'appeal.denied': {
      const a = (await q.query<any>('select m.phone, a.kind, a.decision_reason from appeals a join members m on m.id = a.member_id where a.ref = $1', [ref])).rows[0];
      if (!a) return;
      const what = a.kind === 'suspension' ? 'the pause of their membership' : 'a customer report against them';
      const why = a.decision_reason ? ` Team's reason: "${short(a.decision_reason)}".` : '';
      return note(a.phone, e.action === 'appeal.filed' ? `They appealed ${what}; waiting for the team.`
        : e.action === 'appeal.granted' ? `Their appeal about ${what} was granted (it was not their fault).${why}`
        : e.action === 'appeal.granted_warning' ? `Their appeal about ${what} was granted WITH A WARNING: it is removed this time, but they must not repeat it.${why}`
        : `Their appeal about ${what} was denied.${why}`);
    }
    case 'report.filed': {
      const r = (await q.query<any>(`select x.reason, x.level, x.reporter_phone, m.phone as member_phone, coalesce(c.name_en, m.role) as what
        from reports x join members m on m.id = x.member_id left join categories c on c.id = m.category_id where x.ref = $1`, [ref])).rows[0];
      if (!r) return;
      const reason = String(r.reason).replace(/_/g, ' ');
      await note(r.member_phone, `A customer reported a problem with their job (${reason}).${r.level === 'major' ? ' It counts as a strike.' : ''}`);
      return note(r.reporter_phone, `They reported the ${String(r.what).toLowerCase()} they were matched with (${reason}).`);
    }
    case 'report.upheld': case 'report.dismissed': {
      const r = (await q.query<any>('select m.phone from reports x join members m on m.id = x.member_id where x.ref = $1', [ref])).rows[0];
      return note(r?.phone, e.action === 'report.upheld' ? 'The team upheld a customer report against them.' : 'The team removed a customer report against them.');
    }
    case 'member.verified': return note(await memberPhone(q, ref), 'Their membership was approved (ID verified).');
    case 'member.rejected': return note(await memberPhone(q, ref), `Their membership was not approved (${short(e.reason, 60).replace(/_/g, ' ')}).`);
    case 'member.suspended': return note(await memberPhone(q, ref), `Their membership was paused (${short(e.reason, 60).replace(/_/g, ' ')}).`);
    case 'member.reinstated': return note(await memberPhone(q, ref), 'Their membership is active again.');
    case 'member.penalty': return note(await memberPhone(q, ref), 'They lost points: a customer said they did not have the item after they replied Available.');
    case 'shop.stock_feedback': {
      const r = (await q.query<any>('select seeker_phone from requests where ref = $1', [ref])).rows[0];
      const said = { had_it: 'had everything', partial: 'had only some of the items', not_in_stock: 'did not have the items', did_not_go: '(they did not go)' }[String(e.reason)] ?? String(e.reason);
      return note(r?.seeker_phone, `They said the shop they were matched with ${said}.`);
    }
  }
}
