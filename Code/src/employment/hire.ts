// Jobs: an APPROVED company finds ID-verified job seekers by role. It gets each candidate's name and a private
// profile link (website/profile.ts), never their number. "Ask to contact" (on the page or in chat) asks the
// candidate; the number is shared with that company only if they say yes, and they get the company's contact.
// Candidates are told when their profile is sent to a company (once per company). Job seekers can pause
// ("not looking now") and change their roles at any time.
import { randomBytes } from 'node:crypto';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { t, type Lang } from '../i18n.js';
import { registerChoice, registerCommand, registerFlow, registerSureText, type Ctx } from '../conversation/router.js';
import { seenUpTo } from '../conversation/turn.js';
import { PROBE, registerAction } from '../conversation/actions.js';
import { chooseRole } from '../flows/register.js';
import { referableSql, type Member } from '../members/members.js';
import { send } from '../messaging/outbox.js';
import { templateMessage } from '../messaging/templates.js';
import { siteBase } from '../website/siteBase.js';
import { areaOf } from '../services/places.js';
import { addRoles, clearRoles, jobRoles, MAX_ROLES, readRoles, roleList, roleName, rolesOf, understandRoles, type JobRole } from './roles.js';

export const PER_PAGE = 5;
export const RADIUS_KM = 25;          // the Ambattur estate and the areas around it
export const LINK_DAYS = 14;
export const SEARCHES_PER_DAY = 10;   // new searches a company may make a day
export const ASKS_PER_DAY = 20;       // contact requests a company may send a day
const TOKEN = /^[A-Za-z0-9_-]{24}$/;
const DAY = 86400_000;

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
const fmtPhone = (p: string) => (p.length === 12 ? `+${p.slice(0, 2)} ${p.slice(2, 7)} ${p.slice(7)}` : `+${p}`);
const dist = (m: number) => (m < 1000 ? `${Math.max(100, Math.round(m / 100) * 100)} m` : `${(m / 1000).toFixed(1)} km`);
export const profileUrl = (token: string) => `${siteBase()}/p/${token}`;
const companyOf = (e: Pick<Member, 'business_name' | 'full_name'>) => e.business_name || e.full_name || '';

async function memberAs(phone: string, role: 'employer' | 'job_seeker'): Promise<(Member & { lat: number | null; lng: number | null }) | undefined> {
  const db = await getDb();
  return (await db.query<any>(`select *, st_y(location::geometry) as lat, st_x(location::geometry) as lng from members where phone = $1 and role = $2`, [phone, role])).rows[0];
}
export const employerOf = (phone: string) => memberAs(phone, 'employer');
export const seekerOf = (phone: string) => memberAs(phone, 'job_seeker');

// ---------------------------------------------------------------- choosing a role (company search, seeker edit)
async function rolesList(ctx: Ctx, prefix: 'hire' | 'jobs', page: number, text: string): Promise<void> {
  const all = await jobRoles();
  const per = 9;
  const p = Math.max(0, Math.min(page, Math.ceil(all.length / per) - 1));
  const rows = all.slice(p * per, p * per + per).map((r) => ({ id: `${prefix}:r:${r.id}`, title: roleName(r, ctx.lang).slice(0, 24) }));
  if ((p + 1) * per < all.length) rows.push({ id: `${prefix}:more:${p + 1}`, title: ctx.t('jr_more') });
  await ctx.reply({ kind: 'list', text, buttonLabel: ctx.t('menu_button'), sections: [{ rows }] });
}

// ---------------------------------------------------------------- company: find employees
async function startHire(ctx: Ctx, pre = ''): Promise<void> {
  const e = await employerOf(ctx.phone);
  if (!e || e.status !== 'verified') {
    await ctx.clearState();
    return ctx.reply({ kind: 'buttons', text: ctx.t(e?.status === 'pending_review' ? 'hire_pending' : 'hire_not_employer'),
      buttons: [{ id: 'menu:jobs', title: ctx.t('menu_jobs') }, { id: 'nav:menu', title: ctx.t('btn_menu') }] });
  }
  await ctx.setState('hire', 'role', {});
  return rolesList(ctx, 'hire', 0, pre + ctx.t('hire_ask_role'));
}

interface Candidate { id: number; full_name: string; experience_years: number | null; lat: number; lng: number; distance_m: number }

/** Candidates for a role near the company, nearest first: verified, looking for work, never the company's own number. */
async function candidates(e: { id: number }, roleId: number, offset: number, limit: number): Promise<Candidate[]> {
  const db = await getDb();
  return (await db.query<Candidate>(
    `select m.id, m.full_name, m.experience_years, st_y(m.location::geometry) as lat, st_x(m.location::geometry) as lng,
            st_distance(m.location, e.location)::int as distance_m
     from members m join member_job_roles x on x.member_id = m.id and x.role_id = $2 join members e on e.id = $1
     where m.role = 'job_seeker' and ${referableSql('m')} and m.open_to_work and m.phone <> e.phone
       and m.location is not null and e.location is not null and st_dwithin(m.location, e.location, $3)
     order by distance_m, m.id limit $4 offset $5`, [e.id, roleId, RADIUS_KM * 1000, limit, offset])).rows;
}

/** The link for this company to this candidate (the same one again while valid); first: never sent before. */
async function linkFor(seekerId: number, employerId: number, roleId: number, distanceM: number): Promise<{ token: string; first: boolean }> {
  const db = await getDb();
  const now = clock.now();
  const old = (await db.query<{ token: string; role_id: number; expires_at: Date }>(
    'select token, role_id, expires_at from profile_links where seeker_id = $1 and employer_id = $2 order by created_at desc', [seekerId, employerId])).rows;
  const valid = old.find((o) => o.role_id === roleId && new Date(o.expires_at) > now);
  if (valid) return { token: valid.token, first: false };
  const token = randomBytes(18).toString('base64url');
  await db.query(`insert into profile_links (token, seeker_id, employer_id, role_id, distance_m, created_at, expires_at) values ($1, $2, $3, $4, $5, $6, $7)`,
    [token, seekerId, employerId, roleId, distanceM, now, new Date(now.getTime() + LINK_DAYS * DAY)]);
  return { token, first: old.length === 0 };
}

async function sendCandidates(ctx: Ctx, roleId: number, offset: number): Promise<void> {
  const e = await employerOf(ctx.phone);
  if (!e || e.status !== 'verified') return startHire(ctx);
  const role = (await jobRoles()).find((r) => r.id === roleId);
  if (!role) return startHire(ctx);
  const db = await getDb();
  if (offset === 0) {
    const today = Number((await db.query<{ n: number }>('select count(*)::int as n from job_searches where employer_id = $1 and created_at > $2',
      [e.id, new Date(clock.now().getTime() - DAY)])).rows[0].n);
    if (today >= SEARCHES_PER_DAY) { await ctx.clearState(); return ctx.reply(ctx.t('hire_limit', { n: SEARCHES_PER_DAY })); }
  }
  const found = await candidates(e, roleId, offset, PER_PAGE + 1);
  const page = found.slice(0, PER_PAGE);
  const rname = roleName(role, ctx.lang);
  const area = (e.lat !== null && e.lng !== null ? areaOf(e.lat, e.lng) : undefined) ?? e.location_name ?? '';
  await ctx.clearState();
  if (!page.length) {
    return ctx.reply({ kind: 'buttons', text: ctx.t(offset ? 'hire_no_more' : 'hire_none', { role: rname, km: RADIUS_KM }),
      buttons: [{ id: 'hire:again', title: ctx.t('btn_other_role') }, { id: 'nav:menu', title: ctx.t('btn_menu') }] });
  }
  const lines: string[] = [];
  const rows: { id: string; title: string; description?: string }[] = [];
  for (const [i, c] of page.entries()) {
    const { token, first } = await linkFor(Number(c.id), Number(e.id), roleId, c.distance_m);
    const where = areaOf(c.lat, c.lng) ?? '';
    const exp = ctx.t('exp_short', { n: c.experience_years ?? 0 });
    lines.push(`${offset + i + 1}. ${c.full_name} · ${exp} · ${where}${where ? ', ' : ''}${dist(c.distance_m)}\n${profileUrl(token)}`);
    rows.push({ id: `hire:ask:${token}`, title: ctx.t('hire_ask_row', { name: c.full_name }).slice(0, 24), description: `${rname} · ${exp} · ${where}`.slice(0, 72) });
    if (first) await tellSeeker(Number(c.id), companyOf(e), role); // once per company
  }
  if (offset === 0) await db.query('insert into job_searches (employer_id, role_id, sent, created_at) values ($1, $2, $3, $4)', [e.id, roleId, page.length, clock.now()]);
  else await db.query('update job_searches set sent = sent + $3 where id = (select id from job_searches where employer_id = $1 and role_id = $2 order by id desc limit 1)', [e.id, roleId, page.length]);
  await audit({ actor: e.ref, action: 'hire.search', data: { role: role.slug, sent: page.length, offset } });
  await ctx.reply(`${ctx.t('hire_head', { n: page.length, role: rname, area })}\n\n${lines.join('\n\n')}\n\n${ctx.t('hire_private')}`);
  if (found.length > PER_PAGE) rows.push({ id: `hire:next:${roleId}:${offset + PER_PAGE}`, title: ctx.t('hire_more'), description: '' });
  rows.push({ id: 'hire:again', title: ctx.t('btn_other_role'), description: '' });
  await ctx.reply({ kind: 'list', text: ctx.t('hire_ask_hint'), buttonLabel: ctx.t('menu_button'), sections: [{ rows }] });
}

async function tellSeeker(seekerId: number, company: string, role: JobRole): Promise<void> {
  const db = await getDb();
  const s = (await db.query<{ phone: string; lang: Lang }>('select m.phone, k.lang from members m join contacts k on k.phone = m.phone where m.id = $1', [seekerId])).rows[0];
  if (!s) return;
  await send(s.phone, templateMessage('job_profile_shared', s.lang, [company, roleName(role, s.lang)], ['emp:pause']));
}

// ---------------------------------------------------------------- asking a candidate (page or chat)
export type AskResult = { kind: 'asked' | 'already' | 'gone' | 'limit' | 'missing'; name?: string };

export async function askContact(token: string): Promise<AskResult> {
  if (!TOKEN.test(token)) return { kind: 'missing' };
  const db = await getDb();
  const now = clock.now();
  const k = (await db.query<any>(
    `select k.*, s.full_name as seeker_name, s.phone as seeker_phone, s.open_to_work, sk.lang as seeker_lang, ${referableSql('s')} as seeker_ok,
            e.phone as employer_phone, e.ref as employer_ref, e.business_name, e.full_name as employer_name, ${referableSql('e')} as employer_ok,
            st_y(e.location::geometry) as elat, st_x(e.location::geometry) as elng, ek.lang as employer_lang
     from profile_links k join members s on s.id = k.seeker_id join contacts sk on sk.phone = s.phone
       join members e on e.id = k.employer_id join contacts ek on ek.phone = e.phone where k.token = $1`, [token])).rows[0];
  if (!k) return { kind: 'missing' };
  if (new Date(k.expires_at) <= now || !k.seeker_ok || !k.employer_ok || !k.open_to_work) return { kind: 'gone', name: k.seeker_name };
  if (k.asked_at) return { kind: 'already', name: k.seeker_name };
  const asks = Number((await db.query<{ n: number }>('select count(*)::int as n from profile_links where employer_id = $1 and asked_at > $2',
    [k.employer_id, new Date(now.getTime() - DAY)])).rows[0].n);
  if (asks >= ASKS_PER_DAY) return { kind: 'limit', name: k.seeker_name };
  const upd = await db.query('update profile_links set asked_at = $2 where token = $1 and asked_at is null returning token', [token, now]);
  if (!upd.rows.length) return { kind: 'already', name: k.seeker_name };
  const role = (await jobRoles()).find((r) => r.id === Number(k.role_id))!;
  const area = (k.elat !== null ? areaOf(k.elat, k.elng) : undefined) ?? '';
  await send(k.seeker_phone, templateMessage('job_contact_request', k.seeker_lang, [companyOf(k), area, roleName(role, k.seeker_lang)],
    [`emp:share:yes:${k.employer_id}`, `emp:share:no:${k.employer_id}`]));
  await send(k.employer_phone, { kind: 'text', text: t(k.employer_lang, 'hire_asked', { name: k.seeker_name }) });
  await audit({ actor: k.employer_ref, action: 'hire.contact_asked', data: { role: role.slug } });
  return { kind: 'asked', name: k.seeker_name };
}

/** The candidate answers a company's request: their number goes to that company only on yes. */
async function answer(ctx: Ctx, yes: boolean, employerId: number): Promise<void> {
  const s = await seekerOf(ctx.phone);
  const db = await getDb();
  const k = s && (await db.query<any>(
    `select k.token, k.role_id, e.phone as employer_phone, e.ref as employer_ref, e.full_name as employer_name, e.business_name, ek.lang as employer_lang
     from profile_links k join members e on e.id = k.employer_id join contacts ek on ek.phone = e.phone
     where k.seeker_id = $1 and k.employer_id = $2 and k.asked_at is not null and k.answer is null order by k.asked_at desc limit 1`,
    [s.id, employerId])).rows[0];
  if (!s || !k) return ctx.reply(ctx.t('emp_ans_none'));
  await db.query('update profile_links set answer = $2, answered_at = $3 where token = $1', [k.token, yes ? 'yes' : 'no', clock.now()]);
  const role = (await jobRoles()).find((r) => r.id === Number(k.role_id))!;
  const name = s.full_name ?? '';
  if (yes) {
    await send(k.employer_phone, templateMessage('hiring_update', k.employer_lang,
      [t(k.employer_lang, 'emp_yes_to_employer', { name, role: roleName(role, k.employer_lang), phone: fmtPhone(ctx.phone) })]));
    await ctx.reply(ctx.t('emp_yes_to_seeker', { company: companyOf(k), person: k.employer_name ?? '', phone: fmtPhone(k.employer_phone) }));
  } else {
    await send(k.employer_phone, templateMessage('hiring_update', k.employer_lang, [t(k.employer_lang, 'emp_no_to_employer', { name, role: roleName(role, k.employer_lang) })]));
    await ctx.reply(ctx.t('emp_no_to_seeker', { company: companyOf(k) }));
  }
  await audit({ actor: ctx.contact.ref, action: yes ? 'hire.contact_shared' : 'hire.contact_declined', data: { role: role.slug } });
}

// ---------------------------------------------------------------- the profile page's data
export interface ProfilePage {
  token: string; lang: Lang; company: string; role: string; distanceM: number | null; asked: boolean; answer: 'yes' | 'no' | null;
  seeker: { id: number; name: string; roles: string; experience: number; about: string | null; area: string; since: Date; phone?: string; photo: boolean };
}
export type ProfileState = { kind: 'missing' } | { kind: 'expired' | 'gone'; lang: Lang } | { kind: 'ok'; page: ProfilePage };

export async function openProfile(token: string, opts: { markOpened?: boolean } = {}): Promise<ProfileState> {
  if (!TOKEN.test(token)) return { kind: 'missing' };
  const db = await getDb();
  const k = (await db.query<any>(
    `select k.*, s.full_name, s.experience_years, s.about, s.verified_at, s.phone as seeker_phone, s.profile_photo, s.open_to_work,
            st_y(s.location::geometry) as lat, st_x(s.location::geometry) as lng, ${referableSql('s')} as seeker_ok,
            e.business_name, e.full_name as employer_name, ${referableSql('e')} as employer_ok, ek.lang
     from profile_links k join members s on s.id = k.seeker_id join members e on e.id = k.employer_id join contacts ek on ek.phone = e.phone
     where k.token = $1`, [token])).rows[0];
  if (!k) return { kind: 'missing' };
  const lang: Lang = k.lang === 'ta' ? 'ta' : 'en';
  // a candidate who said yes stays reachable on the page until the link ends; otherwise it stops at once
  if (new Date(k.expires_at) <= clock.now()) return { kind: 'expired', lang };
  if (!k.seeker_ok || !k.employer_ok || (!k.open_to_work && k.answer !== 'yes')) return { kind: 'gone', lang };
  if (opts.markOpened && !k.opened_at) await db.query('update profile_links set opened_at = $2 where token = $1', [token, clock.now()]);
  const role = (await jobRoles()).find((r) => r.id === Number(k.role_id))!;
  return { kind: 'ok', page: {
    token, lang, company: companyOf(k), role: roleName(role, lang), distanceM: k.distance_m, asked: !!k.asked_at, answer: k.answer,
    seeker: { id: Number(k.seeker_id), name: k.full_name, roles: roleList(await rolesOf(Number(k.seeker_id)), lang), experience: k.experience_years ?? 0,
      about: k.about, area: (k.lat !== null ? areaOf(k.lat, k.lng) : undefined) ?? '', since: k.verified_at, photo: !!k.profile_photo,
      ...(k.answer === 'yes' ? { phone: fmtPhone(k.seeker_phone) } : {}) },
  } };
}

// ---------------------------------------------------------------- job seeker: profile, roles, pause
async function showSeeker(ctx: Ctx, pre = ''): Promise<void> {
  const s = await seekerOf(ctx.phone);
  if (!s) return jobsMenu(ctx);
  await ctx.clearState();
  const area = (s.lat !== null && s.lng !== null ? areaOf(s.lat, s.lng) : undefined) ?? s.location_name ?? '-';
  const text = pre + ctx.t('jobs_profile', {
    roles: roleList(await rolesOf(Number(s.id)), ctx.lang) || '-', exp: ctx.t('exp_years', { n: s.experience_years ?? 0 }), area,
    about: s.about ?? '-', state: ctx.t(s.status !== 'verified' ? 'jobs_state_review' : s.open_to_work ? 'jobs_state_on' : 'jobs_state_off'),
  });
  await ctx.reply({ kind: 'buttons', text, buttons: [
    { id: 'jobs:roles', title: ctx.t('btn_change_roles') },
    s.open_to_work ? { id: 'emp:pause', title: ctx.t('btn_not_looking') } : { id: 'emp:resume', title: ctx.t('btn_looking_again') },
    { id: 'nav:menu', title: ctx.t('btn_menu') }] });
}

async function setLooking(ctx: Ctx, on: boolean): Promise<void> {
  const s = await seekerOf(ctx.phone);
  if (!s) return ctx.reply(ctx.t('emp_not_seeker'));
  await (await getDb()).query('update members set open_to_work = $2, updated_at = $3 where id = $1', [s.id, on, clock.now()]);
  await audit({ actor: s.ref, action: on ? 'jobs.looking' : 'jobs.paused' });
  return showSeeker(ctx, `${ctx.t(on ? 'jobs_resumed' : 'jobs_paused')}\n\n`);
}

/** The "Jobs" menu: what fits this person. */
async function jobsMenu(ctx: Ctx): Promise<void> {
  await ctx.clearState();
  const e = await employerOf(ctx.phone);
  const s = await seekerOf(ctx.phone);
  if (e?.status === 'verified') return ctx.reply({ kind: 'buttons', text: ctx.t('jobs_company', { company: companyOf(e) }),
    buttons: [{ id: 'hire:start', title: ctx.t('btn_find_employees') }, { id: 'nav:menu', title: ctx.t('btn_menu') }] });
  if (s && ['verified', 'pending_review', 'suspended'].includes(s.status)) return showSeeker(ctx);
  if (e?.status === 'pending_review') return ctx.reply(ctx.t('hire_pending'));
  return ctx.reply({ kind: 'list', text: ctx.t('jobs_menu'), buttonLabel: ctx.t('menu_button'), sections: [{ rows: [
    { id: 'jobs:join:job_seeker', title: ctx.t('jobs_find_job'), description: ctx.t('jobs_find_job_desc') },
    { id: 'jobs:join:employer', title: ctx.t('jobs_hire'), description: ctx.t('jobs_hire_desc') },
  ] }] });
}

/** Typed or picked roles while changing them (the old ones were cleared). */
async function addTyped(ctx: Ctx, picked: JobRole[], unknown: string[]): Promise<void> {
  const s = await seekerOf(ctx.phone);
  if (!s) return jobsMenu(ctx);
  const notListed = unknown.length ? `${ctx.t('jr_unknown', { words: unknown.join(', ') })}\n\n` : '';
  if (!picked.length) return rolesList(ctx, 'jobs', 0, notListed + ctx.t('ask_job_roles', { n: MAX_ROLES }));
  const full = await addRoles(Number(s.id), picked);
  const all = await rolesOf(Number(s.id));
  const msg = [ctx.t('jr_added', { all: roleList(all, ctx.lang) }), notListed.trim(), full.length ? ctx.t('jr_full', { n: MAX_ROLES }) : ''].filter(Boolean).join('\n\n');
  await ctx.reply({ kind: 'buttons', text: msg, buttons: [
    ...(all.length < MAX_ROLES ? [{ id: 'jobs:add', title: ctx.t('btn_add_role') }] : []), { id: 'jobs:done', title: ctx.t('btn_done') }] });
}

registerFlow('jobs', {
  start: jobsMenu,
  typedSteps: ['roles'],
  handle: async (ctx) => {
    if (ctx.state.step === 'roles' && ctx.inbound.kind === 'text') { const r = await understandRoles(ctx.text, ctx.contact.ref); return addTyped(ctx, r.roles, r.unknown); }
    return jobsMenu(ctx);
  },
});
registerFlow('hire', {
  start: (ctx) => startHire(ctx),
  typedSteps: ['role'],
  handle: async (ctx) => {
    if (ctx.state.step === 'role' && ctx.inbound.kind === 'text') {
      const r = await understandRoles(ctx.text, ctx.contact.ref, true);
      if (r.roles.length) return sendCandidates(ctx, r.roles[0].id, 0);
      return rolesList(ctx, 'hire', 0, `${ctx.t('jr_unknown', { words: r.unknown.join(', ') || ctx.text.slice(0, 40) })}\n\n${ctx.t('hire_ask_role')}`);
    }
    return startHire(ctx);
  },
});

registerChoice('jobs:', async (ctx, id) => {
  const [, act, arg] = id.split(':');
  if (act === 'join' && (arg === 'job_seeker' || arg === 'employer')) return chooseRole(ctx, arg);
  const s = await seekerOf(ctx.phone);
  if (!s) return jobsMenu(ctx);
  if (act === 'roles') { // choose again from the start
    await clearRoles(Number(s.id));
    await ctx.setState('jobs', 'roles', {});
    return rolesList(ctx, 'jobs', 0, ctx.t('ask_job_roles', { n: MAX_ROLES }));
  }
  if (act === 'more') { await ctx.setState('jobs', 'roles', {}); return rolesList(ctx, 'jobs', Number(arg) || 0, ctx.t('ask_job_roles', { n: MAX_ROLES })); }
  if (act === 'add') { await ctx.setState('jobs', 'roles', {}); return rolesList(ctx, 'jobs', 0, ctx.t('ask_job_roles', { n: MAX_ROLES })); }
  if (act === 'r') { await ctx.setState('jobs', 'roles', {}); return addTyped(ctx, (await jobRoles()).filter((r) => r.id === Number(arg)), []); }
  if (act === 'done') {
    if (!(await rolesOf(Number(s.id))).length) return rolesList(ctx, 'jobs', 0, `${ctx.t('jr_none')}\n\n${ctx.t('ask_job_roles', { n: MAX_ROLES })}`);
    await audit({ actor: s.ref, action: 'jobs.roles_changed' });
    return showSeeker(ctx, `${ctx.t('jobs_saved')}\n\n`);
  }
  return jobsMenu(ctx);
});
registerChoice('hire:', async (ctx, id) => {
  const [, act, a, b] = id.split(':');
  if (act === 'start' || act === 'again') return startHire(ctx);
  if (act === 'more') { await ctx.setState('hire', 'role', {}); return rolesList(ctx, 'hire', Number(a) || 0, ctx.t('hire_ask_role')); }
  if (act === 'r') return sendCandidates(ctx, Number(a), 0);
  if (act === 'next') return sendCandidates(ctx, Number(a), Number(b) || 0);
  if (act === 'ask') {
    const e = await employerOf(ctx.phone);
    const k = e && (await (await getDb()).query('select 1 from profile_links where token = $1 and employer_id = $2', [a, e.id])).rows[0];
    if (!k) return ctx.reply(ctx.t('hire_link_gone'));
    const r = await askContact(a);
    if (r.kind === 'asked') return; // "We asked …" was sent
    return ctx.reply(ctx.t(r.kind === 'already' ? 'hire_already' : r.kind === 'limit' ? 'hire_ask_limit' : 'hire_link_gone', { name: r.name ?? '', n: ASKS_PER_DAY }));
  }
});
registerChoice('emp:', async (ctx, id) => {
  const [, act, yes, employerId] = id.split(':');
  if (act === 'share') return answer(ctx, yes === 'yes', Number(employerId));
  if (act === 'pause' || act === 'resume') return setLooking(ctx, act === 'resume');
});

const HIRE_WORDS = new Set(['find employee', 'find employees', 'hire', 'hire staff', 'find staff', 'need staff', 'need employee', 'recruit']);
const PROFILE_WORDS = new Set(['my job profile', 'job profile', 'my jobs', 'jobs', 'job', 'my job roles', 'வேலை']);
registerCommand((text) => HIRE_WORDS.has(norm(text)), (ctx) => startHire(ctx));
registerCommand((text) => PROFILE_WORDS.has(norm(text)), jobsMenu);

// ---------------------------------------------------------------- for the AI: done when asked in words
registerAction({
  name: 'find_employee',
  needs: 'text',
  about: 'Company (approved employer): find candidates for a job role near them. Value: the role in a few words (e.g. "driver"), or empty.',
  order: 30,
  plan: async (ctx) => ((await employerOf(ctx.phone))?.status === 'verified' ? { arg: '' } : null),
  run: async (ctx, _arg, value) => {
    const r = value && value !== PROBE ? await understandRoles(value, ctx.contact.ref, true) : { roles: [] as JobRole[] };
    return r.roles.length ? sendCandidates(ctx, r.roles[0].id, 0) : startHire(ctx);
  },
});
registerAction({
  name: 'my_job_profile',
  about: 'Job seeker: show their job profile (roles, experience, looking or not) with buttons to change roles or pause.',
  order: 80,
  plan: async (ctx) => ((await seekerOf(ctx.phone)) ? { arg: '' } : null),
  run: async (ctx) => showSeeker(ctx),
});
registerAction({
  name: 'job_looking',
  needs: 'text',
  about: 'Job seeker: they got a job / are not looking now (value "off"), or are looking for work again (value "on").',
  rule: (t) => /\b(got|found|joined|selected (for|in)|placed in) (a |an |one |another |new |the |some |my )*(job|work|velai|company)\b|\bnot looking (for (a |any )?(job|work)|now|any ?more)\b|வேலை கிடைத்து/i.test(t) && !/[?？]|\b(not|never|haven'?t|didn'?t) (yet )?(got|found|get|find)\b/i.test(t),
  order: 31,
  plan: async (ctx, value) => {
    if (!(await seekerOf(ctx.phone))) return null;
    if (value === PROBE) return { arg: '' };
    // "not looking" / "got a job" first: they also contain "looking" / "job"
    return /\b(off|pause|stop|not|no|got|joined)\b/i.test(value) ? { arg: 'off' } : /\b(on|again|looking|resume|start)\b/i.test(value) ? { arg: 'on' } : null;
  },
  run: async (ctx, arg) => setLooking(ctx, arg === 'on'),
});
registerAction({
  name: 'join_jobs',
  needs: 'text',
  about: 'Join the Jobs part: "seeker: <the jobs they want>" to get found by approved companies, or "employer" to register their company and hire staff.',
  order: 85,
  plan: async (ctx, value) => {
    if (value === PROBE) return { arg: '' };
    const as = !/^\s*seeker/i.test(value) && /employer|company|hire|hiring|recruit/i.test(value) ? 'employer' : 'job_seeker';
    const m = as === 'employer' ? await employerOf(ctx.phone) : await seekerOf(ctx.phone);
    return m && m.status !== 'draft' && m.status !== 'rejected' ? null : { arg: as };
  },
  run: async (ctx, arg, value) => {
    await chooseRole(ctx, arg as 'job_seeker' | 'employer');
    // the jobs they named are kept for the "which jobs" step
    if (arg === 'job_seeker') {
      const s = await seekerOf(ctx.phone);
      const named = value.replace(/^\s*seeker\s*:?/i, '').trim();
      const r = named ? await understandRoles(named, ctx.contact.ref) : { roles: [] as JobRole[] };
      if (s && s.status === 'draft' && r.roles.length) await addRoles(Number(s.id), r.roles);
    }
  },
});


// "driver" typed right under the Jobs question: a kind of job, not a service for the home. Looking or hiring is asked.
registerSureText(async (ctx) => {
  if (ctx.state.flow || ctx.text.split(/\s+/).length > 3) return false;
  const last = (await (await getDb()).query<{ body: any }>("select body from messages where phone = $1 and direction = 'out' and kind <> 'audio' and id < $2 order by id desc limit 1", [ctx.phone, seenUpTo(ctx.phone)])).rows[0]?.body;
  if (!JSON.stringify(last ?? '').includes('jobs:join:job_seeker')) return false;
  const role = (await readRoles(ctx.text)).roles[0];
  if (!role) return false;
  await ctx.reply({ kind: 'buttons', text: ctx.t('jobs_which', { role: roleList([role], ctx.lang) }), buttons: [
    { id: 'jobs:join:job_seeker', title: ctx.t('jobs_find_job') }, { id: 'jobs:join:employer', title: ctx.t('jobs_hire') }] });
  return true;
}, 1);
