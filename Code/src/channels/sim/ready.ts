// Simulator: ready-made people. A new test phone can be a worker, shop, broker or house owner who is
// already verified, placed in a chosen area, so a demo does not need the whole joining flow and a manual
// approval every time. Simulated phones only; marked in the legal log as made in the simulator.
import { randomUUID } from 'node:crypto';
import { audit } from '../../audit.js';
import { clock } from '../../clock.js';
import { getDb } from '../../db/index.js';
import { t, type TextKey } from '../../i18n.js';
import { categories, type Role } from '../../members/members.js';
import { upsertContact, type Contact } from '../../messaging/contacts.js';
import { send } from '../../messaging/outbox.js';
import { approvalMessage } from '../../messaging/templates.js';
import { CONSENT_VERSION } from '../../privacy/policy.js';
import { PLACES } from '../../services/places.js';
import { addRoles, readRoles } from '../../employment/roles.js';

export const READY_AS = ['customer', 'worker', 'shop', 'broker', 'owner', 'job_seeker', 'employer'] as const;
export type ReadyAs = (typeof READY_AS)[number];

/** What the "New test phone" form offers. */
export async function readyOptions() {
  const pick = (c: Array<{ slug: string; name_en: string }>) => c.map((x) => ({ slug: x.slug, name: x.name_en }));
  return { service: pick(await categories('service')), shop: pick(await categories('shop')), places: PLACES.filter((p) => p.name !== 'Ambattur').map((p) => p.name) };
}

/** Simulated numbers: 91 90000 xxxxx, never real WhatsApp numbers. */
export async function nextSimPhone(): Promise<string> {
  const db = await getDb();
  const r = await db.query<{ n: number }>("select coalesce(max(substr(phone, 8)::int), 0) as n from contacts where phone like '9190000_____'");
  return `9190000${String(Number(r.rows[0].n) + 1).padStart(5, '0')}`;
}

/** Adds a phone under the next free number. Two added at the same moment never share one (seen live: three test chats
 *  ran into each other on one number). */
export async function newSimContact(name: string): Promise<Contact> {
  for (let i = 0; i < 12; i++) {
    const phone = await nextSimPhone();
    const mine = await (await getDb()).query('insert into contacts (phone, ref, channel, display_name, created_at) values ($1, $2, $3, $4, $5) on conflict (phone) do nothing returning phone',
      [phone, `c_${randomUUID().slice(0, 12)}`, 'sim', name, clock.now()]);
    if (mine.rows.length) return upsertContact(phone, 'sim', name);
  }
  throw new Error('Could not add a test phone just now. Please try again.');
}

export interface ReadyInput { name: string; as: ReadyAs; category?: string; place?: string; business?: string; jobs?: string }

/** null if fine, else why not. */
export async function checkReady(x: ReadyInput): Promise<string | null> {
  if (!(READY_AS as readonly string[]).includes(x.as)) return 'Choose who this phone is';
  if (x.as === 'customer') return null;
  if (!x.place || !PLACES.some((p) => p.name === x.place)) return 'Choose an area';
  if (x.as === 'worker' || x.as === 'shop') {
    const list = await categories(x.as === 'worker' ? 'service' : 'shop');
    if (!list.some((c) => c.slug === x.category)) return x.as === 'worker' ? 'Choose the kind of work' : 'Choose the shop type';
  }
  if (x.as === 'job_seeker' && !(await readRoles(x.jobs || 'driver')).roles.length) return 'Type at least one job we know, e.g. driver, delivery, security';
  return null;
}

/**
 * Adds a test phone. A customer starts blank (they see the privacy notice on "hi", as in real life).
 * A member arrives verified: privacy notice agreed, details filled in, approved, and told so in the chat.
 */
export async function addReadyPerson(x: ReadyInput): Promise<Contact & { memberRef?: string }> {
  const contact = await newSimContact(x.as === 'shop' && x.business ? x.business : x.name), phone = contact.phone;
  if (x.as === 'customer') return contact;

  const role = x.as as Role;
  const db = await getDb();
  const now = clock.now();
  const place = PLACES.find((p) => p.name === x.place)!;
  const cat = x.category
    ? Number((await db.query<{ id: number }>('select id from categories where slug = $1', [x.category])).rows[0].id) : null;
  const business = role === 'shop' ? (x.business || `${x.name} Store`) : role === 'broker' ? (x.business || null)
    : role === 'employer' ? (x.business || `${x.name} Industries`) : null;
  const ref = `m_sim${phone.slice(-5)}`;
  await db.transaction(async (tx) => {
    await tx.query('update contacts set consent_version = $2, consented_at = $3, lang = $4 where phone = $1', [phone, CONSENT_VERSION, now, 'en']);
    await tx.query(
      `insert into members (ref, phone, role, status, full_name, birth_year, business_name, category_id, location, location_name,
         id_method, id_doc_type, id_name, name_match, age_confirmed, reviewed_by, reviewed_at, submitted_at, verified_at, created_at, updated_at)
       values ($1, $2, $3, 'verified', $4, 1988, $5, $6, st_setsrid(st_makepoint($7, $8), 4326)::geography, $9,
         'digilocker_mock', 'simulator', $4, 'match', true, 'simulator', $10, $10, $10, $10, $10)`,
      [ref, phone, role, x.name, business, cat, place.lng, place.lat, place.name, now]);
    if (role === 'job_seeker') await tx.query('update members set experience_years = 2 where ref = $1', [ref]);
    await audit({ actor: 'simulator', action: 'consent.given', subjectRef: contact.ref, reason: 'ready_made_in_simulator', data: { version: CONSENT_VERSION, lang: 'en' } }, tx);
    await audit({ actor: 'simulator', action: 'member.verified', subjectRef: ref, reason: 'ready_made_in_simulator',
      data: { role, category: x.category ?? null, area: place.name } }, tx);
  });
  if (role === 'job_seeker') {
    const id = Number((await db.query<{ id: number }>('select id from members where ref = $1', [ref])).rows[0].id);
    await addRoles(id, (await readRoles(x.jobs || 'driver')).roles);
  }
  await send(phone, approvalMessage(role, 'en', x.name.split(' ')[0], role === 'employer' ? business! : t('en', `role_${role}` as TextKey)));
  return { ...contact, consent_version: CONSENT_VERSION, memberRef: ref };
}
