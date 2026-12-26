// ADD WORK: a verified worker adds another kind of work (a plumber who is also an electrician). No ID check again:
// which work, how many years, what they can do in it, and a proof. The team checks it in Worker support.
import { clock } from '../clock.js';
import { audit } from '../audit.js';
import type { TextKey } from '../i18n.js';
import { offer, PROBE, registerAction } from '../conversation/actions.js';
import { joinOrMenu, norm, registerCommand, registerFlow, registerSureText, route, type Ctx } from '../conversation/router.js';
import { keywordUnderstander, tradesIn } from '../services/understand.js';
import { cleanSkills, readYears } from './card.js';
import { categories, getMember, getMemberFor } from './members.js';
import { noteForTeam } from './support.js';
import { addProof, addTrade, MAX_PROOFS, tradesOf } from './tradeStore.js';

/** Photos sent in one go all belong to the proof; much later, a photo is about something else. */
const MORE_MS = 30 * 60_000;
type Category = Awaited<ReturnType<typeof categories>>[number];
interface Data { memberId: number; catId?: number; years?: number; about?: string; tradeId?: number; at?: number }
const label = (ctx: Ctx, c: { name_en: string; name_ta: string }) => (ctx.lang === 'ta' ? c.name_ta : c.name_en);
const menu = (ctx: Ctx) => ({ id: 'nav:menu', title: ctx.t('btn_menu') });

/** slug: the work they already named. */
export async function startTrade(ctx: Ctx, slug = ''): Promise<void> {
  await ctx.clearState();
  const say = (text: string) => ctx.reply({ kind: 'buttons', text, buttons: [{ id: 'prof:show', title: ctx.t('menu_profile') }, menu(ctx)] });
  const m = await getMemberFor(ctx.phone, 'worker');
  if (!m || m.status === 'draft' || m.status === 'rejected') return ctx.reply(joinOrMenu(ctx.lang, ctx.t('trd_none')));
  if (m.status === 'pending_review') return say(ctx.t('trd_first'));
  if (m.status !== 'verified') return say(ctx.t('reg_suspended'));
  const cats = await categories('service'), have = await tradesOf(Number(m.id));
  const waiting = have.find((x) => x.status === 'pending');
  if (waiting) return say(ctx.t('trd_pending', { work: label(ctx, waiting) }));
  const mine = new Set([Number(m.category_id), ...have.map((x) => x.category_id)]);
  const left = cats.filter((c) => !mine.has(Number(c.id)));
  if (!left.length) return say(ctx.t('trd_all'));
  const named = cats.find((c) => c.slug === slug);
  if (named && mine.has(Number(named.id))) return say(ctx.t('trd_have', { work: label(ctx, named) }));
  const d: Data = { memberId: Number(m.id) };
  if (named) return toYears(ctx, d, named);
  await ctx.setState('trade', 'pick', d);
  await pick(ctx, left);
}
const pick = (ctx: Ctx, left: Category[]) => ctx.reply({ kind: 'list', text: ctx.t('trd_pick'), buttonLabel: ctx.t('trd_btn'),
  sections: [{ rows: left.map((c) => ({ id: `trd:cat:${c.id}`, title: label(ctx, c) })) }] });
async function toYears(ctx: Ctx, d: Data, c: Category): Promise<void> {
  await ctx.setState('trade', 'years', { ...d, catId: Number(c.id) });
  await ctx.reply(ctx.t('trd_years', { work: label(ctx, c) }));
}

registerFlow('trade', {
  start: (ctx) => startTrade(ctx),
  typedSteps: ['pick', 'years', 'about', 'proof'],
  aiOnRetry: true,
  handle: async (ctx) => {
    const d = ctx.state.data as unknown as Data, step = ctx.state.step;
    const text = ctx.inbound.kind === 'text' ? ctx.text.trim() : '', id = ctx.inbound.kind === 'choice' ? ctx.inbound.id : '';
    const file = ctx.inbound.kind === 'image' || ctx.inbound.kind === 'document' ? ctx.inbound.file : '';
    const cats = await categories('service');
    if (step === 'pick') {
      const slug = text ? await named(text) : '';
      const c = cats.find((x) => (slug ? x.slug === slug : id === `trd:cat:${x.id}`));
      return startTrade(ctx, c?.slug);
    }
    const c = cats.find((x) => Number(x.id) === d.catId);
    if (!c) return startTrade(ctx);
    if (step === 'years') {
      const n = text ? readYears(text) : undefined;
      if (n === undefined) return ctx.reply(ctx.t('bad_experience'));
      await ctx.setState('trade', 'about', { ...d, years: n });
      return ctx.reply(ctx.t('trd_about', { work: label(ctx, c), ex: ctx.t(`trd_ex_${c.slug}` as TextKey) }));
    }
    if (step === 'about') {
      const s = text ? cleanSkills(text) : null;
      if (!s) return ctx.reply(ctx.t('trd_about', { work: label(ctx, c), ex: ctx.t(`trd_ex_${c.slug}` as TextKey) }));
      await ctx.setState('trade', 'proof', { ...d, about: s });
      return ctx.reply(ctx.t('trd_proof', { work: label(ctx, c) }));
    }
    if (step === 'proof') {
      if (!file) return ctx.reply({ kind: 'buttons', text: ctx.t('trd_need_proof'), buttons: [{ id: 'sup:start', title: ctx.t('mypf_row_team') }, menu(ctx)] });
      const m = await getMember(d.memberId);
      if (m?.status !== 'verified') return startTrade(ctx);
      const tradeId = await addTrade(d.memberId, d.catId!, d.years ?? 0, d.about ?? '');
      if (!tradeId) return startTrade(ctx, c.slug);
      await addProof(tradeId, ctx.phone, file);
      await audit({ actor: m.ref, action: 'member.trade_asked', subjectRef: m.ref, data: { trade: c.slug } });
      await noteForTeam(ctx.phone, `Wants to add another work: ${c.name_en}. Experience: ${d.years ?? 0} years. Can do: ${d.about}. Proof sent.`);
      await ctx.setState('trade', 'more', { ...d, tradeId, at: clock.now().getTime() });
      return ctx.reply({ kind: 'buttons', text: ctx.t('trd_got', { work: label(ctx, c), n: MAX_PROOFS - 1 }), buttons: [{ id: 'trd:end', title: ctx.t('sup_btn_end') }] });
    }
    // 'more': it is with the team already; further photos are added to it
    if (file && clock.now().getTime() - (d.at ?? 0) < MORE_MS) { // a certificate is never offered as a profile photo
      const n = await addProof(d.tradeId!, ctx.phone, file);
      if (n && n < MAX_PROOFS) return ctx.reply({ kind: 'buttons', text: ctx.t('trd_more', { n, max: MAX_PROOFS }), buttons: [{ id: 'trd:end', title: ctx.t('sup_btn_end') }] });
      return ctx.reply({ kind: 'buttons', text: ctx.t('trd_full'), buttons: [{ id: 'trd:end', title: ctx.t('sup_btn_end') }] });
    }
    await ctx.clearState();
    if (id !== 'trd:end' && !/^\W*(ok|okay|done|yes|no|thanks?|thank you|that is all|சரி|நன்றி)\W*$/i.test(text)) return route(ctx.inbound);
    await ctx.reply({ kind: 'buttons', text: ctx.t('trd_end'), buttons: [menu(ctx)] });
  },
});

/** The work named in their words, that they do not have yet if there are two ("plumber and electrician"). */
async function named(text: string, own = ''): Promise<string> {
  const all = tradesIn(text), other = all.find((s) => s !== own);
  if (other ?? all[0]) return (other ?? all[0])!;
  const u = await keywordUnderstander.understand(text, 'service');
  return u && 'categorySlug' in u ? u.categorySlug : '';
}

const WORDS = new Set(['add work', 'add another work', 'add job', 'add trade', 'add skill', 'another work', 'second work', 'வேலை சேர்', 'இன்னொரு வேலை']);
const NEEDS = /\b(need|needed|looking for|send (a|an|some|me a)|find|venum|vendum|want (a|an)|hire|my (house|home))\b|வேண்டும்|வேணும்/i;
const TRADE = /\b(pl[uo]m\w*|electri\w*|ac|carp\w*|paint\w*|wiring)\b|பிளம்ப|எலக்ட்ரீ|தச்ச|பெயிண்ட|ஏசி/i;
/** The trade is what THEY do ("i know electrical work"), not just a word near "i am" ("no electricity and i am at home"). */
const I_DO = new RegExp(`\\b(i|i'?m|im|naan)\\s+((also|can|am|even|too)\\s+){0,3}((do|know|learnt|learned|work as)\\s+)?((also|a|an|the|some)\\s+){0,2}${TRADE.source.split('|பிளம்ப')[0]}`, 'i');
/** "i also do electrician work", "add electrician also", "can i register for one more job": said by a worker. */
const ASKS = (x: string) => !NEEDS.test(x) && (
  /\b(add|register|join|apply)\b.{0,30}\b(another|other|second|2nd|one more|extra|new|more|also|too)\b.{0,20}\b(work|works|job|trade|skill|category|profession)\b/i.test(x)
  || (TRADE.test(x) && /\b(get|give me|want|send me|take)\b.{0,25}\b(jobs?|orders?|works)\b.{0,12}\b(also|too|as well|kooda)\b/i.test(x))
  || (TRADE.test(x) && /\b(add|register|join|apply)\b.{0,25}\b(as|also|too|work)\b/i.test(x))
  || (/\b(also|too|both|and|but|kooda|as well|velaiyum)\b|மேலும்|கூட|ும்/i.test(x) && (I_DO.test(x) || (TRADE.test(x) && /\b(theriyum|seiven|seyven|panren|pannuven)\b|தெரியும்|செய்வேன்/i.test(x)))));
registerCommand((x) => WORDS.has(norm(x)), (ctx) => startTrade(ctx));

const isWorker = async (phone: string) => ['verified', 'pending_review', 'suspended'].includes((await getMemberFor(phone, 'worker'))?.status ?? '');
registerAction({
  name: 'add_work',
  about: 'Workers only: they can also do another kind of work and want jobs for it too (a plumber who is also an electrician). NOT when they need someone to do that work for them. Value: the other work they named.',
  needs: 'text',
  rule: ASKS,
  order: 11,
  plan: async (ctx, value) => {
    if (ctx.state.flow === 'trade' || !(await isWorker(ctx.phone))) return null; // in the middle of it: never from the start again
    if (value === PROBE || ASKS(ctx.text)) return { arg: '' };
    const c = (await categories('service')).find((x) => x.slug === tradesIn(`${ctx.text} ${value}`)[0]); // understood, not said outright: asked first
    return { arg: '', question: c ? ctx.t('trd_ask', { work: label(ctx, c) }) : ctx.t('trd_ask_any') };
  },
  run: async (ctx, _arg, value) => {
    const m = await getMemberFor(ctx.phone, 'worker');
    const own = (await categories('service')).find((c) => Number(c.id) === Number(m?.category_id))?.slug;
    await startTrade(ctx, await named(`${ctx.inbound.kind === 'text' ? ctx.text : ''} ${value}`, own));
  },
});
registerSureText(async (ctx) => ASKS(ctx.text) && (await isWorker(ctx.phone)) && offer(ctx, 'add_work', ctx.text), 11);

// "how to get more jobs?" from a worker who is in already: not a job seeker's question
const MORE_JOBS = /\b(more|enough|any|no)\b.{0,12}\b(jobs|orders|customers)\b.{0,20}$|\b(jobs?|velai|orders?)\b.{0,15}\b(varala|varavillai|not coming)\b|\bno (work|jobs?|orders?|calls?|customers?)\b.{0,12}\b(coming|came|for me|yet|now|getting)\b|\bany (work|jobs?|orders?)( for me| now| today| available)*\W*$/i;
registerSureText(async (ctx) => {
  if (!MORE_JOBS.test(ctx.text) || NEEDS.test(ctx.text) || (await getMemberFor(ctx.phone, 'worker'))?.status !== 'verified') return false;
  await ctx.reply({ kind: 'buttons', text: ctx.t('trd_more_jobs'), buttons: [{ id: 'prof:show', title: ctx.t('menu_profile') }, { id: `prof:work:${(await getMemberFor(ctx.phone, 'worker'))!.id}`, title: ctx.t('trd_row') }, menu(ctx)] });
  return true;
}, 13);
