// MY PROFILE: a worker, shop or broker sees what customers see about them, and changes it here: photo, years of
// experience, what they are best at, area (workers). Name, kind of work, phone number and a shop's address were
// checked by a person when they joined, so those go to the team (support.ts).
import { audit } from '../audit.js';
import { getDb } from '../db/index.js';
import type { TextKey } from '../i18n.js';
import { offer, PROBE, registerAction } from '../conversation/actions.js';
import { areaNames } from '../conversation/areas.js';
import { joinOrMenu, norm, registerChoice, registerCommand, registerFlow, registerSureText, type Ctx } from '../conversation/router.js';
import { cardOf, openRequestOf } from '../services/engine.js';
import { outsideArea } from '../services/outside.js';
import { findPlace } from '../services/places.js';
import { cleanSkills, readYears } from './card.js';
import { setMemberLocation, updateMember } from './members.js';
import { startSupport } from './support.js';
import { tradesIn } from '../services/understand.js';
import { startTrade } from './trades.js';
import { tradesOf, type Trade } from './tradeStore.js';

interface Mine { id: number; ref: string; role: 'worker' | 'shop' | 'broker'; name: string; area: string | null; experience_years: number | null; about: string | null; photo: boolean; cat_en: string | null; cat_ta: string | null }

async function mine(phone: string, id?: number): Promise<Mine[]> {
  const db = await getDb();
  return (await db.query<Mine>(
    `select m.id, m.ref, m.role, coalesce(m.business_name, m.full_name) as name, m.location_name as area, m.experience_years, m.about,
            m.profile_photo is not null as photo, c.name_en as cat_en, c.name_ta as cat_ta
     from members m left join categories c on c.id = m.category_id
     where m.phone = $1 and m.role in ('worker', 'shop', 'broker') and m.status in ('verified', 'pending_review', 'suspended')
       and ($2::bigint is null or m.id = $2) order by m.id`, [phone, id ?? null])).rows.map((m) => ({ ...m, id: Number(m.id) }));
}

export async function showProfile(ctx: Ctx): Promise<void> {
  const ms = await mine(ctx.phone);
  await ctx.clearState();
  if (!ms.length) return ctx.reply(joinOrMenu(ctx.lang, ctx.t('mypf_none')));
  for (const m of ms) {
    const what = (ctx.lang === 'ta' ? m.cat_ta : m.cat_en) ?? ctx.t(`role_${m.role}` as TextKey);
    const card = [ctx.t('mypf_line_name', { name: m.name, what }), m.role === 'broker' ? '' : await cardOf(m.id, ctx.lang),
      m.role !== 'broker' && m.experience_years == null ? ctx.t('mypf_line_noexp') : '', m.role !== 'broker' && !m.about ? ctx.t('mypf_line_noabout') : '',
      m.area ? ctx.t('mypf_line_area', { area: m.area }) : '', ctx.t(m.photo ? 'mypf_line_photo' : 'mypf_line_nophoto')].filter(Boolean).join('\n');
    const trades = m.role === 'worker' ? await tradesOf(m.id) : [];
    const works = trades.map((x) => ctx.t(x.status === 'verified' ? 'mypf_line_work' : 'mypf_line_work_wait', { work: ctx.lang === 'ta' ? x.name_ta : x.name_en,
      about: [x.experience_years ? ctx.t('card_exp', { n: x.experience_years }) : '', x.about].filter(Boolean).join(', ') || '-' })).join('\n');
    const row = (what: string, key: TextKey, desc?: TextKey) => ({ id: `prof:${what}:${m.id}`, title: ctx.t(key), ...(desc ? { description: ctx.t(desc) } : {}) });
    await ctx.reply({ kind: 'list', text: `${ctx.t('mypf_head', { card: [card, works].filter(Boolean).join('\n') })}\n\n${ctx.t('mypf_ask')}`, buttonLabel: ctx.t('mypf_button'), sections: [{ rows: [
      row('photo', 'mypf_row_photo'),
      ...(m.role === 'broker' ? [] : [row('exp', 'mypf_row_exp'), row('about', 'mypf_row_about')]),
      ...(m.role === 'worker' ? [row('area', 'mypf_row_area'), row('work', 'trd_row', 'trd_row_d')] : []),
      row('other', 'mypf_row_other', 'mypf_row_other_d'), row('team', 'mypf_row_team', 'mypf_row_team_d')] }] });
  }
}

const prompt = (ctx: Ctx, m: Mine, step: string) => (step === 'area'
  ? ctx.reply({ kind: 'location_request', text: ctx.t('mypf_area') })
  : ctx.reply(ctx.t(step === 'exp' ? (m.role === 'shop' ? 'mypf_exp_shop' : 'ask_experience_worker') : m.role === 'shop' ? 'mypf_about_shop' : 'mypf_about')));

registerChoice('prof:', async (ctx, id) => {
  const [, what, memberId, tradeId] = id.split(':');
  if (what === 'show') return showProfile(ctx);
  const m = (await mine(ctx.phone, Number(memberId)))[0];
  if (!m) return showProfile(ctx);
  if (what === 'photo') return ctx.startFlow('photo');
  if (what === 'work' && m.role === 'worker') return startTrade(ctx);
  if (what === 'other' || what === 'team') return startSupport(ctx, what === 'other');
  if (what !== 'exp' && what !== 'about' && what !== 'area') return showProfile(ctx);
  if (m.role === 'broker' || (what === 'area' && m.role !== 'worker')) return showProfile(ctx);
  await ask(ctx, m, what, tradeId === undefined ? undefined : Number(tradeId));
});

const approved = async (m: Mine): Promise<Trade[]> => (await tradesOf(m.id)).filter((x) => x.status === 'verified');
/** Years or skills of one work: their first, or a further one. */
async function setWork(m: Mine, trade: number, v: { experience_years?: number; about?: string | null }): Promise<void> {
  if (!trade) return updateMember(m.id, v);
  const [col, value] = v.experience_years !== undefined ? ['experience_years', v.experience_years] : ['about', v.about ?? null];
  await (await getDb()).query(`update member_trades set ${col} = $3 where id = $1 and member_id = $2 and status = 'verified'`, [trade, m.id, value]);
}
/** The work they named ("my electrician experience is 5 years"); undefined: they do several and named none. */
async function workIn(m: Mine, words: string): Promise<number | undefined> {
  const more = m.role === 'worker' ? await approved(m) : [];
  if (!more.length) return 0;
  const named = tradesIn(words), hit = more.find((x) => named.includes(x.slug));
  return hit ? hit.id : named.length ? 0 : undefined;
}

/** Saves one thing about them, writes it to the log and says so. */
async function save(ctx: Ctx, m: Mine, field: 'experience' | 'about' | 'area', set: () => Promise<void>, key: TextKey, vars = {}): Promise<void> {
  await set();
  await audit({ actor: m.ref, action: 'member.profile_changed', subjectRef: m.ref, data: { field } });
  await ctx.clearState();
  await again(ctx, ctx.t(key, vars));
}
/** trade: 0 their first work, else a further one; left out and they do several: asked which. */
async function ask(ctx: Ctx, m: Mine, step: 'exp' | 'about' | 'area', trade?: number): Promise<void> {
  const more = step !== 'area' && m.role === 'worker' ? await approved(m) : [];
  if (more.length && trade === undefined) {
    await ctx.clearState();
    const title = (x: { name_en: string | null; name_ta: string | null }) => (ctx.lang === 'ta' ? x.name_ta : x.name_en) ?? '-';
    return ctx.reply({ kind: 'list', text: ctx.t('mypf_which'), buttonLabel: ctx.t('trd_btn'), sections: [{ rows: [{ id: `prof:${step}:${m.id}:0`, title: title({ name_en: m.cat_en, name_ta: m.cat_ta }) },
      ...more.map((x) => ({ id: `prof:${step}:${m.id}:${x.id}`, title: title(x) }))] }] });
  }
  await ctx.setState('profile', step, { memberId: m.id, trade: more.some((x) => x.id === trade) ? trade : 0 });
  await prompt(ctx, m, step);
}
const YEARS = /\d\s*\+?\s*(years?|yrs?|yr|varusham|varsham|varusam|ஆண்டு|வருட)|\bsince (19|20)\d\d\b/i;
/** Said in words: "my experience is 10 years", "area change to Padi", "my name is wrong". Straight to that one
 *  thing, and saved at once when the new value was said too; anything else shows the profile. */
const AREA = /\b(area|location|place|shifted|moved)\b|பகுதி|ஏரியா/i;
const newArea = (m: Mine, words: string) => (m.role === 'worker' && AREA.test(words) && !/\b(experience|skills?|photo|good at)\b/i.test(words) ? findPlace(words) : undefined);
async function fromWords(ctx: Ctx, words: string): Promise<void> {
  const m = (await mine(ctx.phone))[0];
  if (!m) return showProfile(ctx);
  const x = words.toLowerCase(), pro = m.role !== 'broker';
  if (/\b(photo|picture|pic|dp)\b|புகைப்பட|போட்டோ/.test(x)) return ctx.startFlow('photo');
  const years = pro && YEARS.test(x) ? readYears(x.slice(x.search(/\d|\bsince\b/))) : undefined;
  const work = pro ? await workIn(m, words) : 0;
  if (years !== undefined && work !== undefined) return save(ctx, m, 'experience', () => setWork(m, work, { experience_years: years }), 'mypf_saved');
  if (years !== undefined) return ask(ctx, m, 'exp');
  if (pro && /\b(experience|exp|anubavam|years?)\b|அனுபவ/.test(x)) return ask(ctx, m, 'exp', work);
  if (pro && /\b(good at|best at|skills?|speciali\w*|expert)\b|திறமை|திறன்/.test(x)) return ask(ctx, m, 'about', work);
  if (m.role === 'worker' && AREA.test(x)) {
    const p = newArea(m, words);
    return p ? save(ctx, m, 'area', () => setMemberLocation(m.id, p.lat, p.lng, p.name), 'mypf_area_saved', { area: p.name }) : ask(ctx, m, 'area');
  }
  if (/\b(name|number|phone|mobile|address|trade|category|kind of work|type of work)\b|பெயர்|எண்|முகவரி/.test(x)) return startSupport(ctx, true, ctx.inbound.kind === 'text' ? ctx.text.trim() : '');
  return showProfile(ctx);
}

const again = (ctx: Ctx, text: string) => ctx.reply({ kind: 'buttons', text, buttons: [{ id: 'prof:show', title: ctx.t('menu_profile') }, { id: 'nav:menu', title: ctx.t('btn_menu') }] });

registerFlow('profile', {
  start: showProfile,
  typedSteps: ['exp', 'about', 'area'],
  aiOnRetry: true, // "how do I ...?" in the middle is answered, not refused
  handle: async (ctx) => {
    const step = ctx.state.step, m = (await mine(ctx.phone, Number((ctx.state.data as any).memberId)))[0];
    if (!m) return showProfile(ctx);
    const text = ctx.inbound.kind === 'text' ? ctx.text.trim() : '', trade = Number((ctx.state.data as any).trade ?? 0);
    if (step === 'exp') {
      const n = text ? readYears(text) : undefined;
      if (n === undefined) return ctx.reply(ctx.t('bad_experience'));
      return save(ctx, m, 'experience', () => setWork(m, trade, { experience_years: n }), 'mypf_saved');
    }
    if (step === 'about') {
      const s = text === '-' ? null : cleanSkills(text);
      if (text !== '-' && !s) return ctx.reply(ctx.t('bad_about'));
      return save(ctx, m, 'about', () => setWork(m, trade, { about: s }), 'mypf_saved');
    }
    if (step === 'area' && ctx.inbound.kind === 'location') {
      const { lat, lng } = ctx.inbound, name = ctx.inbound.name ?? ctx.inbound.address;
      return save(ctx, m, 'area', () => setMemberLocation(m.id, lat, lng, name), name ? 'mypf_area_saved' : 'mypf_saved', { area: name ?? '' });
    }
    if (step === 'area') {
      const p = text ? findPlace(text) : undefined, out = p || !text ? undefined : outsideArea(text);
      if (out) return ctx.reply(ctx.t('area_out', { name: out, areas: areaNames() }));
      if (!p) return ctx.reply(ctx.t('need_area'));
      return save(ctx, m, 'area', () => setMemberLocation(m.id, p.lat, p.lng, p.name), 'mypf_area_saved', { area: p.name });
    }
    return showProfile(ctx);
  },
});

const WORDS = new Set(['my profile', 'profile', 'edit profile', 'edit my profile', 'update profile', 'update my profile', 'change profile', 'change my profile', 'my details', 'change my details',
  'update my details', 'edit my details', 'என் சுயவிவரம்', 'சுயவிவரம்', 'என் விவரங்கள்']);
registerCommand((x) => WORDS.has(norm(x)), showProfile);
const CHANGE = /\b(change|update|edit|correct|add|maath\w*|matha\w*)\b.{0,25}\b(my|en|ennoda)\b.{0,15}\b(experience|skills?|profile|details|work details|area of work|working area|name|number|phone number)\b|\b(my|en|ennoda|ennudaiya)\b.{0,15}\b(experience|skills?|profile|details|area|name|number)\b.{0,15}\b(change|update|edit|correct|maath\w*|matha\w*)\b|(அனுபவ|பகுதி|பெயர்|சுயவிவர)\S*.{0,12}மாற்ற/i;
registerAction({
  name: 'edit_profile',
  about: 'Members: see or change what customers see about them: photo, years of experience, what they are best at, the area they work in; also their name, kind of work or number. Value: what they want changed and the new value, in their words ("experience 10 years", "area Padi").',
  needs: 'text',
  rule: (x) => CHANGE.test(x),
  order: 34,
  plan: async (ctx, value) => {
    const m = (await mine(ctx.phone))[0];
    if (!m) return null;
    const area = value === PROBE ? undefined : newArea(m, `${ctx.inbound.kind === 'text' ? ctx.text : ''} ${value}`); // it decides which jobs they get: asked first
    return { arg: '', ...(area ? { question: ctx.t('mypf_area_q', { area: area.name }) } : {}) };
  },
  run: (ctx, _arg, value) => fromWords(ctx, `${ctx.inbound.kind === 'text' ? ctx.text : ''} ${value}`.trim()),
});
// said outright by a member: the same every time, without the AI. "change my area" from a customer is their request's.
registerSureText(async (ctx) => CHANGE.test(ctx.text) && !(await openRequestOf(ctx.phone)) && (await mine(ctx.phone)).length > 0 && offer(ctx, 'edit_profile', ctx.text), 12);
