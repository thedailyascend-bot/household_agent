// Alerts to admins (Phase 10): a WhatsApp message to each admin who set a phone (npm run admin -- phone),
// when something needs a person — a critical report (24 h), an appeal (48 h) — and again if it becomes
// overdue. Counts only: no names, no details (those stay on the dashboard, behind the sign-in).
import { randomUUID } from 'node:crypto';
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { enqueue, registerJobHandler } from '../jobs/queue.js';
import { send } from '../messaging/outbox.js';
import { templateMessage } from '../messaging/templates.js';

export type AlertKind = 'critical' | 'appeal' | 'review' | 'overdue' | 'attention' | 'support' | 'customer';

export async function alertAdmins(kind: AlertKind, count = 1): Promise<number> {
  const db = await getDb();
  const admins = (await db.query<{ phone: string }>('select phone from admins where phone is not null and disabled_at is null')).rows;
  let sent = 0;
  for (const a of admins) {
    // An admin's number needs a contact row to send to; it is created without any other data.
    await db.query(
      `insert into contacts (phone, ref, channel, display_name, created_at) values ($1, $2, 'whatsapp', 'Admin', $3) on conflict (phone) do nothing`,
      [a.phone, `c_${randomUUID().slice(0, 12)}`, clock.now()]);
    const label = { critical: 'critical report (review within 24 h)', appeal: 'appeal (answer within 48 h)', review: 'report to review', overdue: 'OVERDUE review', attention: 'item needing attention (see Home)', support: 'member waiting for an answer (see Worker support)', customer: 'customer waiting for an answer (see Customer support)' }[kind];
    if ((await send(a.phone, templateMessage('admin_alert', 'en', [String(count), label]))) === 'sent') sent++;
  }
  return sent;
}

/** At the deadline, if the item is still open, the admins hear about it again. */
export async function scheduleDeadlineAlert(kind: 'report' | 'appeal', id: number, due: Date): Promise<void> {
  await enqueue({ type: 'admin.deadline', key: `deadline:${kind}:${id}`, runAt: due, payload: { kind, id } });
}

registerJobHandler('admin.deadline', async (p) => {
  const db = await getDb();
  const open = p.kind === 'report'
    ? (await db.query("select 1 from reports where id = $1 and status = 'open'", [p.id])).rows.length
    : (await db.query("select 1 from appeals where id = $1 and status = 'open'", [p.id])).rows.length;
  if (open) await alertAdmins('overdue');
});
