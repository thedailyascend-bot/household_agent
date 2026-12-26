import { randomUUID } from 'node:crypto';
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import type { Channel } from './types.js';

export interface Contact {
  phone: string;
  ref: string;
  channel: Channel;
  display_name: string | null;
  lang: 'en' | 'ta';
  last_inbound_real_at: Date | null;
  last_inbound_app_at: Date | null;
  consent_version: string | null;
  consented_at: Date | null;
  created_at: Date;
  quiet_since: Date | null;
}

export async function getContact(phone: string): Promise<Contact | undefined> {
  const db = await getDb();
  return (await db.query<Contact>('select * from contacts where phone = $1', [phone])).rows[0];
}

/** Creates the contact if new. The channel follows the latest inbound message. */
export async function upsertContact(phone: string, channel: Channel, displayName?: string): Promise<Contact> {
  const db = await getDb();
  const r = await db.query<Contact>(
    `insert into contacts (phone, ref, channel, display_name, created_at) values ($1, $2, $3, $4, $5)
     on conflict (phone) do update set channel = excluded.channel,
       display_name = coalesce(contacts.display_name, excluded.display_name)
     returning *`,
    [phone, `c_${randomUUID().slice(0, 12)}`, channel, displayName ?? null, clock.now()],
  );
  return r.rows[0];
}

export async function markInbound(phone: string): Promise<void> {
  const db = await getDb();
  await db.query('update contacts set last_inbound_real_at = $2, last_inbound_app_at = $3 where phone = $1', [phone, clock.realNow(), clock.now()]);
}

export async function setLang(phone: string, lang: 'en' | 'ta'): Promise<void> {
  const db = await getDb();
  await db.query('update contacts set lang = $2 where phone = $1', [phone, lang]);
}

const WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Inside the 24-hour customer-service window any message can be sent free; outside it only templates.
 * Real phones: Meta's real clock. Simulated phones: the app clock, so time-skip can test both cases.
 */
export function insideWindow(c: Contact): boolean {
  const last = c.channel === 'whatsapp' ? c.last_inbound_real_at : c.last_inbound_app_at;
  const now = c.channel === 'whatsapp' ? clock.realNow() : clock.now();
  return !!last && now.getTime() - new Date(last).getTime() < WINDOW_MS;
}
