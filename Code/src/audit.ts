import { clock } from './clock.js';
import { getDb, type Tx } from './db/index.js';
import { memoryFromAudit } from './memory.js';

export interface AuditEntry {
  actor: string;          // 'system', 'admin:<name>' or a contact ref
  action: string;         // e.g. 'consent.given', 'member.suspended'
  subjectRef?: string;    // contact/member ref, never a phone number
  reason?: string;
  data?: Record<string, unknown>; // no personal content
}

export async function audit(entry: AuditEntry, tx?: Tx): Promise<void> {
  const q = tx ?? (await getDb());
  await q.query(
    'insert into audit_log (at, actor, action, subject_ref, reason, data) values ($1, $2, $3, $4, $5, $6)',
    [clock.now(), entry.actor, entry.action, entry.subjectRef ?? null, entry.reason ?? null, JSON.stringify(entry.data ?? {})],
  );
  // key events also become a line in the person's memory, read by the AI (same transaction)
  await memoryFromAudit(entry, q);
}
