// Members: workers, shops, brokers, owners. Only VERIFIED members are ever referred (PDF p4):
// every search and alert in later phases must use referableSql / isReferable, nothing else.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { clock } from '../clock.js';
import { privateDir, uploadsDir } from '../config.js';
import { getDb } from '../db/index.js';
import { deleteMember } from '../privacy/delete.js';

export type Role = 'worker' | 'shop' | 'broker' | 'owner' | 'job_seeker' | 'employer';
export const ROLES: Role[] = ['worker', 'shop', 'broker', 'owner', 'job_seeker', 'employer'];
export type MemberStatus = 'draft' | 'pending_review' | 'verified' | 'rejected' | 'suspended';

export interface Member {
  id: number;
  ref: string;
  phone: string;
  role: Role;
  status: MemberStatus;
  full_name: string | null;
  birth_year: number | null;
  business_name: string | null;
  category_id: number | null;
  location_name: string | null;
  reference_name: string | null;
  reference_phone: string | null;
  id_method: string | null;
  id_doc_type: string | null;
  id_name: string | null;
  id_provider_ref: string | null;
  name_match: 'match' | 'partial' | 'mismatch' | null;
  age_confirmed: boolean;
  liveness_code: number | null;
  decision_reason: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  submitted_at: Date | null;
  profile_photo: string | null;
  experience_years: number | null;
  about: string | null;
  open_to_work: boolean;
  verified_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** THE rule for who may appear in results or get alerts. Suspended is its own status, so it is excluded. */
export const referableSql = (alias = 'm') => `${alias}.status = 'verified'`;
/** Does this member do that kind of work: the first one they joined with, or a further one the team approved? */
export const doesSql = (alias: string, category: string) => `(${alias}.category_id = ${category} or exists (select 1 from member_trades mt
  where mt.member_id = ${alias}.id and mt.category_id = ${category} and mt.status = 'verified'))`;
export const isReferable = (m: Pick<Member, 'status'>) => m.status === 'verified';

export async function getMember(id: number): Promise<Member | undefined> {
  const db = await getDb();
  return (await db.query<Member>('select * from members where id = $1', [id])).rows[0];
}

export async function getMemberFor(phone: string, role: Role): Promise<Member | undefined> {
  const db = await getDb();
  return (await db.query<Member>('select * from members where phone = $1 and role = $2', [phone, role])).rows[0];
}

/** Fresh draft for this phone + role (an old draft or rejection is replaced). */
export async function startDraft(phone: string, role: Role): Promise<Member> {
  const db = await getDb();
  const now = clock.now();
  // Through deleteMember, so the old application's photo FILES go too (the cascade only removes rows).
  const old = await db.query<{ id: number; doubt: boolean }>(
    `select id, (status = 'rejected' or needs_person or exists (select 1 from member_auto_checks a where a.member_id = members.id and a.outcome <> 'approved')) as doubt
     from members where phone = $1 and role = $2 and status in ('draft', 'rejected')`, [phone, role]);
  for (const o of old.rows) await deleteMember(Number(o.id), { actor: 'system', reasonCode: 'replaced_by_new_application' });
  const r = await db.query<Member>(
    'insert into members (ref, phone, role, status, created_at, updated_at, needs_person) values ($1, $2, $3, $4, $5, $5, $6) returning *',
    [`m_${randomUUID().slice(0, 12)}`, phone, role, 'draft', now, old.rows.some((o) => o.doubt)],
  );
  return r.rows[0];
}

const COLUMNS = new Set(['status', 'full_name', 'birth_year', 'business_name', 'category_id', 'location_name', 'reference_name',
  'reference_phone', 'id_method', 'id_doc_type', 'id_name', 'id_provider_ref', 'name_match', 'liveness_code', 'submitted_at',
  'experience_years', 'about', 'open_to_work', 'ai_check_ok']);

export async function updateMember(id: number, fields: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(fields).filter((k) => COLUMNS.has(k));
  if (!keys.length) return;
  const db = await getDb();
  await db.query(
    `update members set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = $${keys.length + 2} where id = $1`,
    [id, ...keys.map((k) => fields[k]), clock.now()],
  );
}

export async function setMemberLocation(id: number, lat: number, lng: number, name?: string): Promise<void> {
  const db = await getDb();
  await db.query(
    'update members set location = st_setsrid(st_makepoint($2, $3), 4326)::geography, location_name = $4, updated_at = $5 where id = $1',
    [id, lng, lat, name ?? null, clock.now()],
  );
}

/**
 * A photo sent in chat for verification is moved out of the chat uploads into the private folder,
 * and the chat record no longer points at it (so the simulator and chat views cannot show it).
 */
export async function attachPhoto(memberId: number, phone: string, kind: 'id_photo' | 'selfie' | 'signboard', uploadedFile: string): Promise<void> {
  const name = path.basename(uploadedFile);
  const from = path.join(uploadsDir(), name);
  mkdirSync(privateDir(), { recursive: true });
  if (existsSync(from)) renameSync(from, path.join(privateDir(), name));
  const db = await getDb();
  let replaced: string[] = [];
  await db.transaction(async (tx) => {
    replaced = (await tx.query<{ file: string }>('delete from member_files where member_id = $1 and kind = $2 returning file', [memberId, kind])).rows.map((r) => r.file);
    await tx.query('insert into member_files (member_id, kind, file, created_at) values ($1, $2, $3, $4)', [memberId, kind, name, clock.now()]);
    await tx.query(
      `update messages set body = jsonb_build_object('kind', 'image', 'private', true, 'purpose', $3::text)
       where phone = $1 and kind = 'image' and body->>'file' = $2`,
      [phone, name, kind],
    );
  });
  for (const f of replaced) if (f !== name) rmSync(path.join(privateDir(), path.basename(f)), { force: true });
}

const tokens = (s: string) => s.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{M}\s]/gu, ' ').split(/\s+/).filter(Boolean);

/**
 * Compares the name the person typed with the name on the ID.
 * match: same words (any order). partial: initials or a missing/extra word. mismatch: otherwise.
 */
export function nameMatch(typed: string, onId: string): 'match' | 'partial' | 'mismatch' {
  const a = tokens(typed), b = tokens(onId);
  if (!a.length || !b.length) return 'mismatch';
  if ([...a].sort().join(' ') === [...b].sort().join(' ')) return 'match';
  // every word on one side is found on the other, or is an initial of a word there
  const covered = (x: string[], y: string[]) => x.every((w) => y.includes(w) || (w.length === 1 && y.some((v) => v.startsWith(w))));
  const longA = a.filter((w) => w.length > 1), longB = b.filter((w) => w.length > 1);
  if (longA.length && longB.length && (covered(a, b) || covered(b, a)) && longA.some((w) => longB.includes(w))) return 'partial';
  return 'mismatch';
}

export async function categories(module: 'service' | 'shop'): Promise<Array<{ id: number; slug: string; name_en: string; name_ta: string }>> {
  const db = await getDb();
  return (await db.query<any>('select id, slug, name_en, name_ta from categories where module = $1 order by sort', [module])).rows;
}
