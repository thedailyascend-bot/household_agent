// Job roles: the fixed list people looking for work pick from (so a company's search finds them), read from
// a pick or from typed words ("driver, delivery, security"). A job seeker may list up to MAX_ROLES.
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import type { Lang } from '../i18n.js';
import { aiPickRoles } from '../services/ai.js';

export const MAX_ROLES = 5;
export interface JobRole { id: number; slug: string; name_en: string; name_ta: string; words: string }

let cache: JobRole[] | undefined;
export async function jobRoles(): Promise<JobRole[]> {
  if (cache) return cache;
  const db = await getDb();
  cache = (await db.query<JobRole>('select id, slug, name_en, name_ta, words from job_roles order by sort')).rows;
  return cache;
}
export const roleName = (r: Pick<JobRole, 'name_en' | 'name_ta'>, lang: Lang) => (lang === 'ta' ? r.name_ta : r.name_en);

const GENERIC = new Set(['boy', 'man', 'the', 'and', 'for', 'job', 'operator', 'office', 'assistant', 'staff', 'executive', 'company', 'service', 'maintenance', 'care', 'customer', 'front', 'back', 'team']);
const norm = (s: string) => ` ${s.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{M}\d]+/gu, ' ').trim()} `;

/**
 * Roles named in typed words: "driver, delivery boy and security" -> Driver, Delivery rider, Security guard.
 * Each part (split on commas, "and", "/") is matched to the name or the other words of a role.
 * unknown: parts that matched nothing (shown back to the person).
 */
export async function readRoles(text: string): Promise<{ roles: JobRole[]; unknown: string[] }> {
  const all = await jobRoles();
  const parts = text.split(/[,;\n/|]+|\s+(?:and|or|&|matrum|மற்றும்)\s+/i).map((p) => p.trim()).filter((p) => p.length >= 2);
  const roles: JobRole[] = [];
  const unknown: string[] = [];
  for (const part of parts) {
    const p = norm(part), many = p.replace(/([a-z]{3,}[^s\s])s(?= )/g, '$1'); // "2 drivers" is a driver
    if (/(^|[^A-Za-z])I\.?T\.?($|[^A-Za-z])/.test(part) || /\b(software|it) (staff|job|people|field)/i.test(part)) { const it = all.find((r) => r.slug === 'it'); if (it && !roles.includes(it)) roles.push(it); continue; }
    const hit = all.find((r) => p.includes(norm(r.name_en)) || many.includes(norm(r.name_en)) || p.includes(norm(r.name_ta)))       // the whole name
      ?? all.find((r) => norm(r.words).includes(p) && p.trim().length >= 4)                         // a phrase they use ("office boy")
      ?? all.find((r) => [...norm(r.name_en).trim().split(' '), ...norm(r.words).trim().split(' ')]  // a telling word ("driving")
        .filter((w) => w.length >= 3 && !GENERIC.has(w)).some((w) => p.includes(` ${w} `) || many.includes(` ${w} `)));
    if (hit) { if (!roles.some((x) => x.id === hit.id)) roles.push(hit); } else unknown.push(part.replace(/^\s*(i\s+)?(need|want|looking for|require|hiring)\s+(a\s+|an\s+)?/i, '').slice(0, 40));
  }
  return { roles, unknown };
}

/**
 * Typed job words, read by the AI (saved answers make repeats free); the word reader below only when the AI is
 * off, over a limit or failed. one: a company hiring for a single role.
 */
export async function understandRoles(text: string, who?: string | null, one = false): Promise<{ roles: JobRole[]; unknown: string[] }> {
  const all = await jobRoles();
  const ai = await aiPickRoles(text, all.map((r) => ({ slug: r.slug, name: r.name_en, words: r.words })), who, one);
  if (ai) return { roles: ai.slugs.map((s) => all.find((r) => r.slug === s)!), unknown: ai.notListed };
  return readRoles(text);
}

export async function rolesOf(memberId: number): Promise<JobRole[]> {
  const db = await getDb();
  return (await db.query<JobRole>(
    `select r.id, r.slug, r.name_en, r.name_ta, r.words from member_job_roles x join job_roles r on r.id = x.role_id
     where x.member_id = $1 order by x.created_at, r.sort`, [memberId])).rows;
}

/** Adds roles (up to MAX_ROLES in all). Returns the roles not added because the list was full. */
export async function addRoles(memberId: number, roles: JobRole[]): Promise<JobRole[]> {
  const db = await getDb();
  const have = await rolesOf(memberId);
  const full: JobRole[] = [];
  let n = have.length;
  for (const r of roles) {
    if (have.some((h) => h.id === r.id)) continue;
    if (n >= MAX_ROLES) { full.push(r); continue; }
    // a millisecond apart: shown in the order they were given
    await db.query('insert into member_job_roles (member_id, role_id, created_at) values ($1, $2, $3) on conflict do nothing', [memberId, r.id, new Date(clock.now().getTime() + n)]);
    n++;
  }
  return full;
}

export async function clearRoles(memberId: number): Promise<void> {
  await (await getDb()).query('delete from member_job_roles where member_id = $1', [memberId]);
}

export const roleList = (roles: JobRole[], lang: Lang) => roles.map((r) => roleName(r, lang)).join(', ');
