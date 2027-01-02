// "Join as a member": the entry gate (PDF p4, gate 1) for workers, shops, brokers and owners.
// Name -> year of birth (18+) -> role details -> ID check -> live selfie -> review by a person.
// Customers never register: consent + 18+ is enough for them.
import { randomInt } from 'node:crypto';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { norm, registerFlow, registerSureText, route, skippable, type Ctx } from '../conversation/router.js';
import { offer, registerAction } from '../conversation/actions.js';
import { areaNames } from '../conversation/areas.js';
import { outsideArea } from '../services/outside.js';
import { findPlace } from '../services/places.js';
import { HUMAN } from '../members/support.js';
import { childWork, joinAs } from '../employment/typed.js';
import { keywordUnderstander, oneLine, tradeIn, tradesIn } from '../services/understand.js';
import { startTrade } from '../members/trades.js';
import { autoCheckFor, queueAutoCheck } from '../members/autoApprove.js';
import type { TextKey } from '../i18n.js';
import { normalizePhone } from '../messaging/types.js';
import { identityProvider } from '../members/identity.js';
import {
  attachPhoto, categories, getMember, getMemberFor, nameMatch, ROLES, setMemberLocation, startDraft, updateMember, type Role,
} from '../members/members.js';
import { BADGE, MIN_AGE, RETENTION } from '../privacy/policy.js';
import { deleteMember } from '../privacy/delete.js';
import { getDb } from '../db/index.js';
import { blockedUntil, signal } from '../safety/reports.js';
import { setJoinPhoto } from '../members/profilePhoto.js';
import { cleanSkills, readYears } from '../members/card.js';
import { addRoles, clearRoles, jobRoles, MAX_ROLES, roleList, roleName as jobRoleName, rolesOf, readRoles, understandRoles, type JobRole } from '../employment/roles.js';
import { attachCompanyDoc, docsOf, DOC_TYPES, MIN_DOCS, type DocType } from '../employment/docs.js';

type Step = 'role' | 'name' | 'birth_year' | 'business' | 'category' | 'location' | 'signboard' | 'reference'
  | 'id_method' | 'id_type' | 'id_photo' | 'digilocker' | 'selfie' | 'profile_photo' | 'confirm' | 'edit'
  | 'job_roles' | 'experience' | 'about' | 'company_docs';

/** Customers (or companies) see these members' photo, so they send one when joining. */
const SHOWN: Role[] = ['worker', 'shop', 'job_seeker'];

/** What each role is asked after the year of birth, before the ID check. */
const EXAMPLE = { plumber: 'ab_plumber', electrician: 'ab_electrician', ac: 'ab_ac', carpenter: 'ab_carpenter', painter: 'ab_painter' } as const satisfies Record<string, TextKey>;
const ROLE_STEPS: Record<Role, Step[]> = {
  worker: ['category', 'location', 'experience', 'about', 'reference'],
  shop: ['business', 'category', 'location', 'signboard'],
  broker: ['business', 'location'],
  owner: [],
  job_seeker: ['job_roles', 'location', 'experience', 'about'], // then the same ID check as everyone
  employer: ['business', 'company_docs', 'location'],          // at least 2 company certificates, then the person's ID check
};
const ID_TYPES = ['aadhaar_masked', 'voter_id', 'driving_licence', 'pan', 'passport'] as const;

const roleName = (ctx: Ctx, role: Role) => ctx.t(`role_${role}` as TextKey);
const istYear = () => new Date(clock.now().getTime() + 5.5 * 3600_000).getUTCFullYear();

function nextAfter(role: Role, step: Step): Step {
  const order: Step[] = ['name', 'birth_year', ...ROLE_STEPS[role], 'id_method'];
  const i = order.indexOf(step);
  return i >= 0 && i < order.length - 1 ? order[i + 1] : 'id_method';
}

async function prompt(ctx: Ctx, step: Step, hint?: TextKey): Promise<void> {
  const d = ctx.state.data as { memberId: number; role: Role };
  const pre = hint ? `${ctx.t(hint)}\n\n` : '';
  switch (step) {
    case 'role':
      return ctx.reply({ kind: 'list', text: ctx.t('reg_role'), buttonLabel: ctx.t('menu_button'), sections: [{
        rows: ROLES.map((r) => ({ id: `reg:role:${r}`, title: ctx.t(`role_${r}` as TextKey), description: ctx.t(`role_${r}_desc` as TextKey) })),
      }] });
    case 'name':
      return ctx.reply(hint ? ctx.t(hint) : ctx.t('reg_intro', { role: roleName(ctx, d.role) }));
    case 'birth_year':
      return ctx.reply(pre + ctx.t('ask_birth_year'));
    case 'business':
      if (d.role === 'shop') return ctx.reply(pre + ctx.t('ask_business_shop'));
      if (d.role === 'employer') return ctx.reply(pre + ctx.t('ask_business_employer'));
      // Many brokers work alone: one tap for that, or type the agency name straight away.
      return ctx.reply({ kind: 'buttons', text: pre + ctx.t('ask_business_broker'), buttons: [
        { id: 'reg:biz:own', title: ctx.t('btn_own') }, { id: 'reg:biz:agency', title: ctx.t('btn_agency') },
      ] });
    case 'category': {
      const cats = await categories(d.role === 'shop' ? 'shop' : 'service');
      return ctx.reply({ kind: 'list', text: pre + ctx.t(d.role === 'shop' ? 'ask_category_shop' : 'ask_category_worker'), buttonLabel: ctx.t('menu_button'),
        sections: [{ rows: cats.map((c) => ({ id: `reg:cat:${c.id}`, title: ctx.lang === 'ta' ? c.name_ta : c.name_en })) }] });
    }
    case 'location':
      return ctx.reply({ kind: 'location_request', text: pre + ctx.t(d.role === 'shop' ? 'ask_location_shop' : d.role === 'broker' ? 'ask_location_broker'
        : d.role === 'job_seeker' ? 'ask_location_job_seeker' : d.role === 'employer' ? 'ask_location_employer' : 'ask_location_worker') });
    case 'job_roles': { // the job they came with ("any security job"): more, or go on
      const have = await rolesOf(d.memberId);
      if (!have.length) return rolesPage(ctx, 0, pre);
      return ctx.reply({ kind: 'buttons', text: pre + ctx.t('jr_added', { all: roleList(have, ctx.lang) }), buttons: [
        ...(have.length < MAX_ROLES ? [{ id: 'reg:jr:add', title: ctx.t('btn_add_role') }] : []), { id: 'reg:jr:done', title: ctx.t('btn_done') }] });
    }
    case 'experience':
      return ctx.reply(pre + ctx.t(d.role === 'worker' ? 'ask_experience_worker' : 'ask_experience'));
    case 'about':
      if (d.role === 'worker') { // an example from their own trade, not a plumber's for a painter
        const own = (await getMember(d.memberId))?.category_id, slug = (await categories('service')).find((c) => c.id === own)?.slug;
        return ctx.reply(skippable(ctx, pre + ctx.t('ask_about_worker', { ex: ctx.t((slug && slug in EXAMPLE ? EXAMPLE[slug as keyof typeof EXAMPLE] : 'ab_plumber')) })));
      }
      return ctx.reply(skippable(ctx, pre + ctx.t('ask_about')));
    case 'company_docs':
      return docsMenu(ctx, d.memberId, pre);
    case 'signboard':
      return ctx.reply(pre + ctx.t('ask_signboard'));
    case 'reference':
      return ctx.reply(hint === 'bad_reference' ? ctx.t(hint) : pre + ctx.t('ask_reference')); // bad_reference says it all itself
    case 'id_method':
      return ctx.reply({ kind: 'buttons', text: ctx.t('ask_id_method'), buttons: [
        { id: 'reg:id:photo', title: ctx.t('btn_id_photo') }, { id: 'reg:id:digilocker', title: ctx.t('btn_digilocker') },
      ] });
    case 'id_type':
      return ctx.reply({ kind: 'list', text: ctx.t('ask_id_type'), buttonLabel: ctx.t('menu_button'), sections: [{
        rows: ID_TYPES.map((k) => ({ id: `reg:idt:${k}`, title: ctx.t(`id_${k}` as TextKey), ...(k === 'aadhaar_masked' ? { description: ctx.t('id_aadhaar_masked_desc') } : {}) })),
      }] });
    case 'id_photo': {
      const m = await getMember(d.memberId);
      // Buttons: tips for a good photo, another ID, or DigiLocker (when the demo check is on). Sending the photo moves on.
      return ctx.reply({ kind: 'buttons', text: pre + ctx.t('ask_id_photo', { doc: ctx.t(`id_${m?.id_doc_type ?? 'aadhaar_masked'}` as TextKey) }), buttons: [
        { id: 'reg:idp:tips', title: ctx.t('btn_photo_tips') },
        { id: 'reg:idp:change', title: ctx.t('btn_other_id') },
        ...(config.demoIdentityCheck ? [{ id: 'reg:idp:dl', title: ctx.t('btn_use_digilocker') }] : []),
      ] });
    }
    case 'digilocker':
      return ctx.reply({ kind: 'buttons', text: ctx.t('digilocker_demo'), buttons: [
        { id: 'reg:dl:allow', title: ctx.t('btn_allow') }, { id: 'reg:dl:cancel', title: ctx.t('btn_cancel') },
      ] });
    case 'selfie': {
      const m = await getMember(d.memberId);
      // Buttons: how to take it, and why we ask. Sending the selfie moves on.
      return ctx.reply({ kind: 'buttons', text: pre + ctx.t('ask_selfie', { n: m?.liveness_code ?? 2 }), buttons: [
        { id: 'reg:sf:tips', title: ctx.t('btn_selfie_tips') }, { id: 'reg:sf:why', title: ctx.t('btn_why_selfie') },
      ] });
    }
    case 'profile_photo':
      return ctx.reply(pre + ctx.t(d.role === 'shop' ? 'ask_profile_photo_shop' : 'ask_profile_photo'));
    case 'confirm': {
      // said before they send it, and remembered: only an application that was told is ever checked by the AI
      const ai = await autoCheckFor(d.role);
      await ctx.setState('register', 'confirm', { ...d, aiTold: ai });
      return ctx.reply({ kind: 'buttons', text: ctx.t('confirm_summary', { summary: await summary(ctx, d.memberId) }) + (ai ? `\n\n${ctx.t('confirm_ai')}` : ''), buttons: [
        { id: 'reg:submit', title: ctx.t('btn_submit') }, { id: 'reg:edit', title: ctx.t('btn_change') },
        { id: 'reg:restart', title: ctx.t('btn_restart') },
      ] });
    }
    case 'edit':
      // Fix one answer and come straight back to the summary (no need to start again).
      return ctx.reply({ kind: 'list', text: ctx.t('ask_change'), buttonLabel: ctx.t('btn_choose_field'), sections: [{
        rows: [...editable(d.role).map(([f, k]) => ({ id: `reg:edit:${f}`, title: ctx.t(k) })), { id: 'reg:edit:back', title: ctx.t('btn_nothing') }],
      }] });
  }
}

/** The answers a member can change from the summary, in the order they were asked. WhatsApp shows 10 rows at most,
 *  so a worker changes "good at" with MY PROFILE instead. */
function editable(role: Role): Array<[Step | 'id', TextKey]> {
  const label: Partial<Record<Step, TextKey>> = {
    business: 's_business', category: 's_category', location: 's_location', signboard: 's_signboard', reference: 's_reference',
    job_roles: 's_job_roles', experience: 's_experience', about: 's_about', company_docs: 's_company_docs',
  };
  return [['name', 's_name'], ['birth_year', 's_birth'], ...ROLE_STEPS[role].filter((s) => role !== 'worker' || s !== 'about').map((s) => [s, label[s]!] as [Step, TextKey]),
    ['id', 's_id'], ['selfie', 's_selfie'], ...(SHOWN.includes(role) ? [['profile_photo', 's_profile_photo'] as [Step, TextKey]] : [])];
}

async function summary(ctx: Ctx, memberId: number): Promise<string> {
  const m = (await getMember(memberId))!;
  const cats = m.category_id ? [...(await categories('service')), ...(await categories('shop'))].find((c) => c.id === m.category_id) : undefined;
  const line = (k: TextKey, v: unknown) => (v ? `• ${ctx.t(k)}: ${v}` : '');
  const ref = m.reference_phone ? `${m.reference_name} (…${m.reference_phone.slice(-4)})` : '';
  const jobs = m.role === 'job_seeker' ? roleList(await rolesOf(memberId), ctx.lang) : '';
  const docs = m.role === 'employer' ? (await docsOf(memberId)).map((x) => ctx.t(`doc_${x}` as TextKey)).join(', ') : '';
  const idCheck = m.id_method === 'manual' ? ctx.t(`id_${m.id_doc_type}` as TextKey) : m.id_method ? ctx.t('btn_digilocker') : '';
  return [
    line('s_role', roleName(ctx, m.role)), line('s_name', m.full_name), line('s_birth', m.birth_year),
    line('s_business', m.business_name ?? (m.role === 'broker' ? ctx.t('s_own') : '')), line('s_category', cats ? (ctx.lang === 'ta' ? cats.name_ta : cats.name_en) : ''),
    line('s_job_roles', jobs), m.role === 'job_seeker' || (m.role === 'worker' && m.experience_years != null) ? line('s_experience', ctx.t('exp_years', { n: m.experience_years ?? 0 })) : '',
    line('s_about', m.about), line('s_company_docs', docs),
    ROLE_STEPS[m.role].includes('location') ? line('s_location', ctx.t('s_shared')) : '',
    line('s_reference', ref), line('s_id', idCheck), line('s_selfie', ctx.t('s_received')),
    SHOWN.includes(m.role) ? line('s_profile_photo', m.profile_photo ? ctx.t('s_received') : '') : '',
  ].filter(Boolean).join('\n');
}

async function go(ctx: Ctx, step: Step, hint?: TextKey): Promise<void> {
  // With the demo identity check switched off, the only path is the ID photo.
  if (!config.demoIdentityCheck && (step === 'id_method' || step === 'digilocker')) step = 'id_type';
  await ctx.setState('register', step);
  await prompt(ctx, step, hint);
}

const choiceId = (ctx: Ctx) => (ctx.inbound.kind === 'choice' ? ctx.inbound.id : '');

export async function chooseRole(ctx: Ctx, role: Role): Promise<void> {
  const existing = await getMemberFor(ctx.phone, role);
  const done = (key: TextKey) => ctx.clearState().then(() => ctx.reply(ctx.t(key, { role: roleName(ctx, role), badge: BADGE })));
  if (existing?.status === 'verified' && role === 'worker') { // one more kind of work is added to the same profile
    const named = tradesIn(ctx.inbound.kind === 'text' ? ctx.inbound.text : '');
    const own = (await categories('service')).find((c) => c.id === existing.category_id)?.slug, other = named.find((s) => s !== own);
    if (other) return startTrade(ctx, other);
    await ctx.clearState();
    return ctx.reply({ kind: 'buttons', text: `${ctx.t('reg_verified', { role: roleName(ctx, role), badge: BADGE })}\n\n${ctx.t('trd_offer')}`,
      buttons: [{ id: `prof:work:${existing.id}`, title: ctx.t('trd_row') }, { id: 'nav:menu', title: ctx.t('btn_menu') }] });
  }
  if (existing?.status === 'verified') return done('reg_verified');
  if (existing?.status === 'pending_review') return done('reg_pending');
  if (existing?.status === 'suspended') return done('reg_suspended');
  // A number that deleted its data while suspended (or with strikes) cannot start again clean.
  const blocked = await blockedUntil(ctx.phone);
  if (blocked) {
    await ctx.clearState();
    return ctx.reply(ctx.t('reg_blocked', { date: blocked.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) }));
  }
  const m = await startDraft(ctx.phone, role);
  await ctx.setState('register', 'name', { memberId: Number(m.id), role });
  await prompt(ctx, 'name');
}

/** "worker", "i do plumbing", "I have a shop", "job" */
function roleIn(text: string): Role | '' {
  if (!text) return '';
  const by: Array<[Role, RegExp]> = [['employer', /\b(company|employer|hire|staff|factory)\b|நிறுவன/i], ['job_seeker', /\b(job|jobs|seeker|vacancy)\b|வேலை தேடு/i], ['broker', /\b(broker|agent|real ?estate)\b|தரகர்|புரோக்கர்/i],
    ['owner', /\b(house ?owner|owner|landlord|my (house|flat|property))\b|உரிமையாளர்/i], ['shop', /\b(shop|store|kadai|medicals?|hardware)\b|கடை/i], ['worker', /\b(worker|technician|mechanic|labou?r)\b|வேலையாள்|தொழிலாளி/i]];
  return by.find(([, re]) => re.test(text))?.[0] ?? (tradeIn(text) ? 'worker' : '');
}

registerAction({
  name: 'leave_join', about: 'Stop joining and do the thing they just asked for.', needs: 'text', hidden: true,
  plan: async (ctx, value) => {
    const u = await keywordUnderstander.understand(value);
    if (!u || 'ambiguous' in u || 'property' in u) return ctx.state.flow === 'register' || ctx.inbound.kind === 'choice' ? { arg: '', question: ctx.t('leave_join_any', { what: oneLine(value, 80) }) } : null;
    const c = [...(await categories('service')), ...(await categories('shop'))].find((x) => x.slug === u.categorySlug);
    return c ? { arg: '', question: ctx.t('leave_join_q', { what: ctx.lang === 'ta' ? c.name_ta : c.name_en }) } : null;
  },
  run: async (ctx, _arg, value) => {
    await ctx.clearState();
    await route({ phone: ctx.phone, channel: 'sim', kind: 'text', text: value });
  },
});

// "I will do it later", "stop": the answers stay, and CONTINUE JOINING goes on from there. "wrong name", "go back": one
// question back. Said while joining, none of these is a name, a year or a job.
const LATER = /^\W*((ok|okay|no|nah|please|pls)[ ,]+)?((i|we) )?(('ll|will|can|want to) )?((do|finish|complete|join|continue|fill|send)( it| this| that)? (later|tomorrow|after some ?time|afterwards)|later|not now|some other time|exit|quit|leave( it)?|stop( it| this| joining)?|cancel( it| this| joining)?|apram|appuram|appram|pinnadi|naalaikku|nalaiku|vendam|vendaam|venam|(enakku )?(vera )?(onnum|ethuvum|edhuvum) vendam|not interested|no thanks|nothing)( sir| madam| please| pannuren| panren)*\W*$|^\W*(பிறகு|அப்புறம்|நாளைக்கு|நிறுத்து)/i;
const BACK = /^\W*(go )?back\W*$|\bprevious (question|step|one)\b|\b(wrong|mistake)\b.{0,20}\b(name|year|answer|typed?|entered|number|area|place|work|job)\b|\b(name|year|answer|typed|entered)\b.{0,20}\b(wrong|wrongly|mistake)\b|\bchange (my|the) (name|year|birth year|answer)\b|பின்னால்|தவறாக/i;
/** "ambattur ot" alone is where they live, not who they are (seen live: saved as the name). */
const isPlace = (text: string): boolean => { const p = findPlace(text), x = norm(text); return !!p && (norm(p.name) === x || p.aliases.some((a) => norm(a) === x)); };
/** "accountant", "security guard" alone is the job they want, not who they are. */
const isJobName = async (text: string): Promise<boolean> => (!/\s/.test(text.trim()) && !!tradeIn(text)) || (await jobRoles()).some((r) => [r.name_en, r.name_ta].some((x) => norm(x) === norm(text)));
/** Words of a shop or a job, not of a person's name. */
const NOT_A_NAME = /\b(jobs?|work|worker|shop|shops|stores?|traders?|enterprises|agency|agencies|electricals?|hardwares?|medicals?|stationer\w*|company|driver|delivery|grocer\w*|provisions?|super ?market|bakery|textiles?|experience|have|don'?t|dont|year|salary|plumber|plumbing|electrician|carpenter|painter|mechanic|need|want|how|what|why|when|hello|thanks?)\b|கடை|வேலை|ணும்$|வேண்டும்/i;

const stepsOf = (role: Role): Step[] => ['name', 'birth_year', ...ROLE_STEPS[role], 'id_method'];
/** The first question of a saved application that has no answer yet. */
async function firstMissing(m: { id: number; role: Role; full_name: string | null; birth_year: number | null; business_name: string | null; category_id: number | null; experience_years?: number | null; about?: string | null; reference_phone: string | null }): Promise<Step> {
  const placed = (await (await getDb()).query('select 1 from members where id = $1 and location is not null', [m.id])).rows.length > 0;
  const has: Partial<Record<Step, boolean>> = { name: !!m.full_name, birth_year: !!m.birth_year, business: !!m.business_name, category: !!m.category_id, location: placed,
    experience: m.experience_years != null, about: !!m.about, reference: !!m.reference_phone, job_roles: m.role === 'job_seeker' && (await rolesOf(Number(m.id))).length > 0,
    company_docs: m.role === 'employer' && (await docsOf(Number(m.id))).length >= MIN_DOCS };
  return stepsOf(m.role).find((s) => !has[s]) ?? 'id_method';
}
/** A saved sign-up goes on at its first open question. False when there is none. */
export async function continueJoining(ctx: Ctx, memberId?: number): Promise<boolean> {
  const m = memberId ? await getMember(memberId) : undefined;
  if (!m || m.status !== 'draft') return false;
  await ctx.setState('register', 'name', { memberId: Number(m.id), role: m.role });
  await go(ctx, await firstMissing(m as any), 'reg_welcome_back');
  return true;
}
registerSureText(async (ctx) => {
  if (!/^\W*(continue|resume|finish|complete)( my| the)? (joining|registration|registering|application|form)\W*$|^\W*சேர்வதைத் தொடர/i.test(ctx.text)) return false;
  const last = (await (await getDb()).query<{ id: number }>("select id from members where phone = $1 and status = 'draft' order by updated_at desc limit 1", [ctx.phone])).rows[0];
  if (!(await continueJoining(ctx, last && Number(last.id)))) await ctx.startFlow('register');
  return true;
}, 2);

async function handle(ctx: Ctx): Promise<void> {
  const step = ctx.state.step as Step;
  const d = ctx.state.data as { memberId: number; role: Role };
  const id = choiceId(ctx);
  const text = ctx.inbound.kind === 'text' ? ctx.inbound.text.trim() : '';
  const advance = async (from: Step) => {
    // Changing one answer from the summary: back to the summary, not on through the remaining steps.
    if ((d as any).editing) { await ctx.setState('register', 'confirm', { ...d, editing: false }); return prompt(ctx, 'confirm'); }
    const to = nextAfter(d.role, from);
    // "I am a plumber, I want work": the work is known already, and is not asked again
    if (to === 'category' && d.role === 'worker' && (await getMember(d.memberId))?.category_id) return go(ctx, nextAfter(d.role, to));
    return go(ctx, to);
  };

  if (step === 'role') {
    const role = (id.replace('reg:role:', '') || roleIn(text)) as Role;
    // "need plumber in padi" asks for one; it does not say they are one
    const asks = /\b(need|send|find|looking for|venum|vendum)\b|வேண்டும்|வேணும்/i.test(text) && !/\b(i am|i'?m|join|register|work|job|velai)\b/i.test(text) && !!(await keywordUnderstander.understand(text));
    if (ROLES.includes(role) && !asks) return chooseRole(ctx, role);
    if (text && LATER.test(text)) { await ctx.clearState(); return ctx.reply(ctx.t('form_stopped')); }
    // nothing is written down yet: a trade joins as a worker, and anything else they want is handled as it is
    if (text && tradeIn(text) && text.split(/\s+/).length <= 3) return joinAs(ctx, tradeIn(text)!);
    if (text.split(/\s+/).length >= 2 || text && findPlace(text)) { await ctx.clearState(); return route(ctx.inbound); }
    return prompt(ctx, 'role');
  }
  // Someone may come back after the draft was cleaned up.
  if (!d.memberId || !(await getMember(d.memberId))) return go(ctx, 'role');

  // a photo or a paper they do not have at hand: nothing is lost, they send it here when they can
  if (text && ['id_photo', 'selfie', 'profile_photo', 'signboard', 'company_docs'].includes(step) && /\b(later|tomorrow|after ?wards|apram|appuram|not now)\b|பிறகு|அப்புறம்/i.test(text)) return ctx.reply(ctx.t('reg_send_later'));
  if (text && childWork(text)) return ctx.reply({ kind: 'text', text: ctx.t('no_child_work') });
  if (text && LATER.test(text)) { await ctx.clearState(); return ctx.reply(ctx.t('reg_paused')); }
  if (text && BACK.test(text) && step !== 'confirm') {
    const order = stepsOf(d.role), at = order.indexOf(step);
    const to = /\bname\b|பெயர்/i.test(text) ? 'name' : /\b(year|birth)\b/i.test(text) ? 'birth_year' : at > 0 ? order[at - 1]! : at < 0 ? step : 'name';
    return go(ctx, to, to === 'name' ? 'ask_name_change' : 'reg_back');
  }

  if (text && HUMAN.test(text) && (await offer(ctx, 'talk_to_team', text))) return;
  if (text && step === 'name' && text.split(/\s+/).length >= 4 && /\b(want|need|hire|hiring|looking for|find)\b|ணும்|வேண்டும்/i.test(text) && (await offer(ctx, 'leave_join', text))) return;
  // a need typed in the middle of joining ("actually I need a plumber in Padi") is not a name or a year
  if (text && ['name', 'birth_year', 'location', 'experience'].includes(step) && text.split(/\s+/).length >= 3 && /\b(need|want|venum|vendum|send|broken|leak\w*|not working|repair)\b|வேண்டும்|வேணும்/i.test(text)
    && (await keywordUnderstander.understand(text)) && (await offer(ctx, 'leave_join', text))) return;

  switch (step) {
    case 'name':
      if (NOT_A_NAME.test(text) || isPlace(text) || (await isJobName(text))) return go(ctx, 'name', 'ask_name_person');
      if (text.split(/\s+/).length > 6 || !/^[\p{L}\p{M} .'-]{2,60}$/u.test(text) || !/\p{L}/u.test(text)) return go(ctx, 'name', 'ask_name_again');
      await updateMember(d.memberId, { full_name: text.replace(/\s+/g, ' ') });
      return advance('name');

    case 'birth_year': {
      const typed = text.match(/(?:^|\D)((?:19|20)\d{2})(?!\d)/)?.[1] ?? ''; // "1990", "born in 1990", "12/05/1990"
      const year = Number(typed);
      // "I want to hire 2 delivery boys": something else they want; asked, never answered with the same question again
      if (!typed && text.split(/\s+/).length >= 2 && /\p{L}{3}.*\p{L}{3}/u.test(text) && !/\b(born|birth|year|age|old|nineteen|eighty|seventy|sixty)\b|பிறந்/i.test(text) && (await offer(ctx, 'leave_join', text))) return;
      if (!typed || year < 1920 || year > istYear()) return go(ctx, 'birth_year', 'bad_birth_year');
      if (istYear() - year < MIN_AGE) {
        const m = await getMember(d.memberId);
        await audit({ actor: 'system', action: 'registration.under_18_blocked', subjectRef: m?.ref, data: { role: d.role } });
        await deleteMember(d.memberId, { actor: 'system', reasonCode: 'under_18' });
        await ctx.clearState();
        return ctx.reply(ctx.t('under_18'));
      }
      await updateMember(d.memberId, { birth_year: year });
      return advance('birth_year');
    }

    case 'business':
      if (d.role === 'broker' && id === 'reg:biz:own') { await updateMember(d.memberId, { business_name: null }); return advance('business'); }
      if (d.role === 'broker' && id === 'reg:biz:agency') return ctx.reply(ctx.t('ask_agency_name'));
      if (text.length < 1 || text.length > 80) return go(ctx, 'business');
      await updateMember(d.memberId, { business_name: text === '-' ? null : text });
      return advance('business');

    case 'category': {
      const cats = await categories(d.role === 'shop' ? 'shop' : 'service');
      // "plumbing work", "electrical shop"
      const said = text ? await keywordUnderstander.understand(text, d.role === 'shop' ? 'shop' : 'service') : null;
      const slug = text ? (d.role === 'shop' ? undefined : tradeIn(text)) ?? (said && 'categorySlug' in said ? said.categorySlug : undefined) ?? cats.find((c) => text.toLowerCase().includes(c.slug))?.slug : undefined;
      const catId = slug ? cats.find((c) => c.slug === slug)?.id : Number(id.replace('reg:cat:', ''));
      if (!catId || !cats.some((c) => c.id === catId)) return go(ctx, 'category');
      await updateMember(d.memberId, { category_id: catId });
      return advance('category');
    }

    case 'job_roles': {
      if (id.startsWith('reg:jr:more:')) return rolesPage(ctx, Number(id.split(':')[3]) || 0);
      if (id === 'reg:jr:add') return rolesPage(ctx, 0);
      if (id === 'reg:jr:done') return (await rolesOf(d.memberId)).length ? advance('job_roles') : rolesPage(ctx, 0, `${ctx.t('jr_none')}\n\n`);
      if (text && !(await readRoles(text)).roles.length) {
        // a plumber or an electrician is our own kind of work: customers' jobs, not a company's
        const trade = tradeIn(text), cat = trade && (await categories('service')).find((c) => c.slug === trade);
        const now = cat && (await getMemberFor(ctx.phone, 'worker'));
        if (cat && (!now || now.status === 'draft')) {
          const old = await getMember(d.memberId), m = await startDraft(ctx.phone, 'worker');
          await updateMember(Number(m.id), { full_name: old?.full_name, birth_year: old?.birth_year, category_id: cat.id });
          await ctx.reply(ctx.t('join_trade'));
          await ctx.setState('register', 'location', { memberId: Number(m.id), role: 'worker' });
          return prompt(ctx, 'location');
        }
        const p = findPlace(text), have = (await rolesOf(d.memberId)).length > 0;
        // the job is there and they go on by themselves: the area counts as the area, "no more" as Done
        if (have && p) { await setMemberLocation(d.memberId, p.lat, p.lng, p.name); return advance('location'); }
        if (have && /^\W*((no|only|that'?s|thats)\b.{0,20}|enough|done|ok(ay)?|next|podhum|avlo ?dhan|அவ்வளவுதான்|போதும்)\W*$/i.test(text)) return advance('job_roles');
        if (p || /^\W*\d+\s*(years?|yrs?|varusham)?\W*$/i.test(text)) return rolesPage(ctx, 0); // asked for later: never read as a job
      }
      let picked: JobRole[] = [];
      let unknown: string[] = [];
      if (id.startsWith('reg:jr:')) { const r = (await jobRoles()).find((x) => x.id === Number(id.split(':')[2])); if (r) picked = [r]; }
      else if (text) ({ roles: picked, unknown } = await understandRoles(text, ctx.contact.ref));
      const notListed = unknown.length ? `${ctx.t('jr_unknown', { words: unknown.join(', ') })}\n\n` : '';
      if (!picked.length) return rolesPage(ctx, 0, notListed);
      const full = await addRoles(d.memberId, picked);
      const all = await rolesOf(d.memberId);
      const msg = [ctx.t('jr_added', { all: roleList(all, ctx.lang) }), notListed.trim(), full.length ? ctx.t('jr_full', { n: MAX_ROLES }) : ''].filter(Boolean).join('\n\n');
      return ctx.reply({ kind: 'buttons', text: msg, buttons: [
        ...(all.length < MAX_ROLES ? [{ id: 'reg:jr:add', title: ctx.t('btn_add_role') }] : []), { id: 'reg:jr:done', title: ctx.t('btn_done') }] });
    }

    case 'experience': {
      const n = readYears(text);
      const born = Number((await (await getDb()).query<{ y: number | null }>('select birth_year as y from members where id = $1', [d.memberId])).rows[0]?.y ?? 0);
      if (n === undefined || (born && n >= clock.now().getFullYear() - born)) return go(ctx, 'experience', 'bad_experience'); // more years than their age; only doubtful ones go to our team (members/decide.ts)
      await updateMember(d.memberId, { experience_years: n });
      return advance('experience');
    }

    case 'about':
      if (!text) return go(ctx, 'about');
      if (d.role === 'worker' && text !== '-' && !cleanSkills(text)) return go(ctx, 'about', 'bad_about'); // customers read this line
      await updateMember(d.memberId, { about: text === '-' ? null : d.role === 'worker' ? cleanSkills(text) : text.replace(/\s+/g, ' ').slice(0, 200) });
      return advance('about');

    case 'company_docs': {
      const waiting = (d as any).docType as DocType | undefined;
      if (id === 'reg:cd:done') return (await docsOf(d.memberId)).length >= MIN_DOCS ? advance('company_docs') : docsMenu(ctx, d.memberId, `${ctx.t('cd_need_more', { n: MIN_DOCS })}\n\n`);
      if (id === 'reg:cd:more') return docsMenu(ctx, d.memberId);
      if (id.startsWith('reg:cd:')) {
        const doc = id.slice(7) as DocType;
        if (!DOC_TYPES.includes(doc)) return docsMenu(ctx, d.memberId);
        await ctx.setState('register', 'company_docs', { ...d, docType: doc });
        return ctx.reply(ctx.t('ask_doc_file', { doc: ctx.t(`doc_${doc}_long` as TextKey) }));
      }
      if (waiting && (ctx.inbound.kind === 'image' || ctx.inbound.kind === 'document')) {
        await attachCompanyDoc(d.memberId, ctx.phone, waiting, ctx.inbound.file);
        await ctx.setState('register', 'company_docs', { ...d, docType: undefined });
        const have = await docsOf(d.memberId);
        const got = ctx.t('cd_got', { doc: ctx.t(`doc_${waiting}` as TextKey), n: have.length });
        if (have.length < MIN_DOCS) return docsMenu(ctx, d.memberId, `${got} ${ctx.t('cd_one_more', { n: MIN_DOCS - have.length })}\n\n`);
        return ctx.reply({ kind: 'buttons', text: `${got} ${ctx.t('cd_enough')}`, buttons: [
          { id: 'reg:cd:more', title: ctx.t('btn_add_doc') }, { id: 'reg:cd:done', title: ctx.t('btn_continue') }] });
      }
      if (waiting) return ctx.reply(ctx.t('need_doc', { doc: ctx.t(`doc_${waiting}_long` as TextKey) }));
      return docsMenu(ctx, d.memberId);
    }

    case 'location':
      if (text) { // the area in words is enough: its centre is used until they share a pin
        const p = findPlace(text), out = p ? undefined : outsideArea(text);
        if (out) return ctx.reply(ctx.t('area_out', { name: out, areas: areaNames() }));
        if (!p) return go(ctx, 'location', 'need_area');
        await setMemberLocation(d.memberId, p.lat, p.lng, p.name);
        return advance('location');
      }
      if (ctx.inbound.kind !== 'location') return go(ctx, 'location', 'need_location');
      await setMemberLocation(d.memberId, ctx.inbound.lat, ctx.inbound.lng, ctx.inbound.name ?? ctx.inbound.address);
      return advance('location');

    case 'signboard':
      if (ctx.inbound.kind !== 'image') return go(ctx, 'signboard', 'need_photo');
      await attachPhoto(d.memberId, ctx.phone, 'signboard', ctx.inbound.file);
      return advance('signboard');

    case 'reference': {
      // Typed ("Ravi 98765 43210") or a contact card shared from the phone book.
      let name: string | undefined, raw: string | undefined;
      if (ctx.inbound.kind === 'contact') {
        const digits = ctx.inbound.number.replace(/\D/g, '').replace(/^0+/, '');
        name = ctx.inbound.name.trim();
        raw = /^(?:91)?[6-9]\d{9}$/.test(digits) ? digits : undefined;
      } else {
        const m = /^(.*?)[\s,:-]*((?:\+?91[\s-]*)?[6-9](?:[\s-]*\d){9})\s*$/u.exec(text);
        name = m?.[1]?.trim(); raw = m?.[2];
      }
      if (!raw || !name || name.length < 2) return go(ctx, 'reference', 'bad_reference');
      const refPhone = normalizePhone(raw);
      if (refPhone === ctx.phone) return go(ctx, 'reference', 'bad_reference');
      await updateMember(d.memberId, { reference_name: name.slice(0, 60), reference_phone: refPhone });
      return advance('reference');
    }

    case 'id_method':
      if (id === 'reg:id:photo' || /\bphoto\b|படம்|புகைப்பட/i.test(text)) return go(ctx, 'id_type');
      if (id === 'reg:id:digilocker' || /digi ?lock/i.test(text)) return go(ctx, 'digilocker');
      return go(ctx, 'id_method');

    case 'id_type': {
      const doc = id.replace('reg:idt:', '') || (/a+dh?a+r|ஆதார்/i.test(text) ? 'aadhaar_masked' : /\bpan\b|பான்/i.test(text) ? 'pan' : /voter|வாக்காளர்/i.test(text) ? 'voter_id' : /licen[cs]e|driving|உரிம/i.test(text) ? 'driving_licence' : /passport|பாஸ்போர்ட்/i.test(text) ? 'passport' : '');
      if (!(ID_TYPES as readonly string[]).includes(doc)) return go(ctx, 'id_type');
      await updateMember(d.memberId, { id_method: 'manual', id_doc_type: doc, id_name: null, id_provider_ref: null, name_match: null });
      return go(ctx, 'id_photo');
    }

    case 'id_photo':
      if (id === 'reg:idp:tips') return ctx.reply(ctx.t('id_photo_tips'));
      if (id === 'reg:idp:change') return go(ctx, 'id_type');
      if (id === 'reg:idp:dl' && config.demoIdentityCheck) return go(ctx, 'digilocker');
      if (ctx.inbound.kind !== 'image') return go(ctx, 'id_photo', 'need_photo');
      await attachPhoto(d.memberId, ctx.phone, 'id_photo', ctx.inbound.file);
      return toSelfie(ctx, d.memberId);

    case 'digilocker': {
      if (id === 'reg:dl:cancel') return go(ctx, 'id_method');
      if (id !== 'reg:dl:allow') return go(ctx, 'digilocker');
      const m = (await getMember(d.memberId))!;
      const r = await identityProvider().verify({ fullName: m.full_name ?? '', birthYear: m.birth_year ?? undefined });
      await updateMember(d.memberId, {
        id_method: r.method, id_doc_type: r.docType, id_name: r.name, id_provider_ref: r.providerRef,
        name_match: nameMatch(m.full_name ?? '', r.name),
      });
      await audit({ actor: 'system', action: 'identity.checked', subjectRef: m.ref, data: { method: r.method } });
      await ctx.reply(ctx.t('digilocker_done', { name: r.name }));
      return toSelfie(ctx, d.memberId);
    }

    case 'selfie': {
      const n = (await getMember(d.memberId))?.liveness_code ?? 2;
      if (id === 'reg:sf:tips') return ctx.reply(ctx.t('selfie_tips', { n }));
      if (id === 'reg:sf:why') return ctx.reply(ctx.t((await autoCheckFor(d.role)) ? 'selfie_why_ai' : 'selfie_why', { days: RETENTION.idPhotosAfterDecisionDays }));
      if (ctx.inbound.kind !== 'image') return go(ctx, 'selfie', 'need_photo');
      await attachPhoto(d.memberId, ctx.phone, 'selfie', ctx.inbound.file);
      // a new selfie after changing the ID goes back to the summary if the photo is already there
      const has = !!(await getMember(d.memberId))?.profile_photo;
      return go(ctx, SHOWN.includes(d.role) && !has ? 'profile_photo' : 'confirm');
    }

    case 'profile_photo': {
      if (ctx.inbound.kind !== 'image') return go(ctx, 'profile_photo', 'need_photo');
      await setJoinPhoto(d.memberId, ctx.phone, ctx.inbound.file);
      return go(ctx, 'confirm');
    }

    case 'edit': {
      const field = id.replace('reg:edit:', '');
      if (field === 'back') return go(ctx, 'confirm');
      if (!editable(d.role).some(([f]) => f === field)) return go(ctx, 'edit');
      if (field === 'id') return go(ctx, 'id_method'); // the ID check is followed by a new selfie, then the summary
      if (field === 'selfie') return toSelfie(ctx, d.memberId);
      if (field === 'profile_photo') return go(ctx, 'profile_photo');
      if (field === 'job_roles') await clearRoles(d.memberId); // chosen again from the start
      await ctx.setState('register', field, { ...d, editing: true });
      return prompt(ctx, field as Step);
    }

    case 'confirm': {
      if (id === 'reg:restart') return go(ctx, 'role');
      if (id === 'reg:edit') return go(ctx, 'edit');
      const person = (d as any).aiTold === true && /^\W*(person|human|aal|நபர்|மனிதர்)\W*$/i.test(text); // only a person checks it
      if (id !== 'reg:submit' && !person) return go(ctx, 'confirm');
      const m = (await getMember(d.memberId))!;
      if (SHOWN.includes(m.role) && !m.profile_photo) return go(ctx, 'profile_photo');
      if (m.role === 'job_seeker' && !(await rolesOf(d.memberId)).length) return go(ctx, 'job_roles');
      if (m.role === 'employer' && (await docsOf(d.memberId)).length < MIN_DOCS) return go(ctx, 'company_docs');
      const ai = !person && (d as any).aiTold === true && (await autoCheckFor(m.role));
      await updateMember(d.memberId, { status: 'pending_review', submitted_at: clock.now(), ai_check_ok: ai });
      await audit({ actor: ctx.contact.ref, action: 'member.submitted', subjectRef: m.ref, data: { role: m.role, idMethod: m.id_method } });
      // Silent signal (PDF p4): one number under two identities, or one identity under two numbers.
      const db = await getDb();
      const clash = (await db.query<{ id: number }>(
        `select id from members where id <> $1 and status <> 'draft' and (
           (phone = $2 and lower(coalesce(full_name, '')) <> lower($3))
           or (phone <> $2 and lower(full_name) = lower($3) and birth_year = $4)) limit 1`,
        [m.id, m.phone, m.full_name ?? '', m.birth_year ?? 0])).rows[0];
      if (clash) await signal('two_identities', Number(m.id), { other: Number(clash.id) });
      await ctx.clearState();
      await ctx.reply(ctx.t(m.role === 'employer' ? 'submitted_employer' : ai ? 'submitted_ai' : 'submitted'));
      if (ai) await queueAutoCheck(Number(m.id));
      return;
    }
  }
}

/** The job list, 9 at a time ("More jobs" for the next ones); typing them all is the quick way. */
async function rolesPage(ctx: Ctx, page: number, pre = ''): Promise<void> {
  const all = await jobRoles();
  const per = 9;
  const p = Math.max(0, Math.min(page, Math.ceil(all.length / per) - 1));
  const rows = all.slice(p * per, p * per + per).map((r) => ({ id: `reg:jr:${r.id}`, title: jobRoleName(r, ctx.lang).slice(0, 24) }));
  if ((p + 1) * per < all.length) rows.push({ id: `reg:jr:more:${p + 1}`, title: ctx.t('jr_more') });
  const have = (ctx.state.data as { memberId?: number }).memberId ? await rolesOf((ctx.state.data as { memberId: number }).memberId) : [];
  if (have.length) pre += `${ctx.t('jr_so_far', { all: roleList(have, ctx.lang) })}\n\n`;
  return ctx.reply({ kind: 'list', text: pre + ctx.t('ask_job_roles', { n: MAX_ROLES }), buttonLabel: ctx.t('menu_button'), sections: [{ rows }] });
}

/** Which certificate to send next; "Continue" once there are enough. */
async function docsMenu(ctx: Ctx, memberId: number, pre = ''): Promise<void> {
  const have = await docsOf(memberId);
  const rows = DOC_TYPES.map((x) => ({ id: `reg:cd:${x}`, title: ctx.t(`doc_${x}` as TextKey), description: `${have.includes(x) ? '✓ ' : ''}${ctx.t(`doc_${x}_long` as TextKey)}`.slice(0, 72) }));
  if (have.length >= MIN_DOCS) rows.push({ id: 'reg:cd:done', title: ctx.t('btn_continue'), description: '' });
  return ctx.reply({ kind: 'list', text: pre + ctx.t('ask_company_docs', { n: MIN_DOCS }), buttonLabel: ctx.t('menu_button'), sections: [{ rows }] });
}

async function toSelfie(ctx: Ctx, memberId: number): Promise<void> {
  await updateMember(memberId, { liveness_code: randomInt(1, 6) });
  return go(ctx, 'selfie');
}

/** Back to one photo of an application that was already sent (members/autoApprove.ts). */
export async function resumeAt(ctx: Ctx, what: 'id_photo' | 'selfie' | 'signboard' | 'profile_photo', data: { memberId: number; role: Role }): Promise<void> {
  await ctx.setState('register', what, data);
  return what === 'selfie' ? toSelfie(ctx, data.memberId) : prompt(ctx, what);
}

registerFlow('register', {
  start: (ctx) => go(ctx, 'role'),
  handle,
});
