// "I need a driver job", "enaku velai venum", "need 2 security guards for my company", "I am a plumber, I want to
// join": typed in words, the right steps start at once, with what they said already filled in. Plain rules, no AI.
import { registerSureText, type Ctx } from '../conversation/router.js';
import { offer } from '../conversation/actions.js';
import { chooseRole, continueJoining } from '../flows/register.js';
import { categories, getMemberFor, updateMember } from '../members/members.js';
import { tradeIn } from '../services/understand.js';
import { employerOf, seekerOf } from './hire.js';
import { readRoles } from './roles.js';

const HIRE = /\b(hire|hiring|recruit\w*)\b|\b(need|want|require|looking for|venum|vendum)\b.{0,40}\b(staffs?|employees?|candidates?|(for|in) (my|our) (company|factory|office|business|unit|godown|warehouse|showroom))\b|\b(my|our) (company|factory|office|business|unit|godown|warehouse|showroom)\b.{0,30}\b(need|want|require|venum|vendum)\b/i;
const JOB = /\b(need|want|looking for|look for|searching( for)?|search|find|get|give|any|is there|enaku|enakku|venum|vendum|available|vacancy|apply)\b.{0,40}\b(jobs?|vacancy|vacancies|employment)\b|\b(jobs?|vacancy) (venum|vendum|irukk?a|available|needed|wanted|kidaikkuma)\b|\b(enaku|enakku)\b.{0,20}\bvelai\b|\bvelai (thedu\w*|kidaikk?um\w*|irukk?a)\b|\blooking for (some |any )?work\b|வேலை (தேடு|வேண்டும்|வேணும்|கிடைக்கு)|வேலைக்கு\s*(சேர|வர)/i;
/** The job is work at their home, or a job already going on. */
const HOME_JOB = /\b(done|finish\w*|repair|fix\w*|complete\w*|this job|the job|that job|my job|job profile|at (my )?(home|house)|in my (home|house)|aal|person to|someone to|cancel\w*|police|gold|loan)\b/i;
/** "want to join as electrician", "நான் பிளம்பர், சேர வேண்டும்". */
const WANTS_JOIN = /\b(want|like|ready|interested|wish)\b.{0,12}\b(join|register|sign ?up)\b|சேர(ணும்|லாமா|\s*(வேண்டும்|வேணும்|விருப்ப|விரும்ப))|\b(join|sera?) (pannanum|venum|virumb\w*)\b/i;
const JOINING = /\b(join|register|sign ?up|become a|work with you|work for you|get (more )?(work|customers|orders))\b/i;
/** "i am a plumber, i want work from you": their trade and that they want work; not "i need work done". */
const I_WORK = /\b(?:i am|i'?m|iam|naan)\s+(?:a |an |the |oru |good |experienced )*(?:\w+ )?(?:pl[uo]mm?b\w*|electric\w*|ac mechanic|ac technician|carpenter|painter)\b.*\b(?:want|need|give me|looking for|searching for|get|any|send me|venum|vendum)\s+(?:(?:some|more|any|daily|regular)\s+)*(?:work|jobs?|orders?|velai|customers?)\b(?!\s+(?:done|on |at my|in my|to be))/i;
/** "join as painter", "register me as a plumber". */
const JOIN_AS = /^\W*(?:please |pls )?(?:join|register|sign ?up|add)(?: me)? as (?:an? )?(?:\w+ )?\w+\W*$/i;
const I_AM = /\b(i am|i'?m|iam|naan|myself)\b/i;

/** Their age, when they say it ("i am 14 years old", "age 15"). */
export function saidAge(text: string): number | undefined {
  const m = /\b(\d{1,2})\s*(?:years?|yrs?)?[\s-]*(?:old|vayasu|vayathu)\b|\bage(?:d)?\s*(?:is\s*)?:?\s*(\d{1,2})\b|\b(?:i am|i'?m)\s+(\d{1,2})\b(?!\s*(?:years?|yrs?)?\s*(?:exp|of|in|km|min|hour))/i.exec(text);
  const n = m && Number(m[1] ?? m[2] ?? m[3]);
  return n || undefined;
}

/** Joins as a worker with the trade they named already filled in. */
export async function joinAs(ctx: Ctx, slug: string): Promise<void> {
  await chooseRole(ctx, 'worker');
  const m = await getMemberFor(ctx.phone, 'worker');
  const c = (await categories('service')).find((x) => x.slug === slug);
  if (m?.status === 'draft' && c) await updateMember(Number(m.id), { category_id: c.id });
}

// work for a child: refused, whatever else the message says
export const childWork = (t: string): boolean => {
  const age = Number(/\b(\d{1,2})[ -]*(?:years?|yrs?|yr|vayasu)\b/i.exec(t)?.[1] ?? 99);
  const kid = Number(/\b(?:son|daughter|boy|girl|brother|sister|nephew|niece|paiyan|ponnu)\b.{0,12}?\b(\d{1,2})\b/i.exec(t)?.[1] ?? 99);
  const child = /\bchild (labou?r|worker)s?\b/i.test(t) || (kid >= 5 && kid < 18) || (age < 18 && /\b(boys?|girls?|child|children|kids?|paiyan|ponnu)\b/i.test(t));
  if (!child || !/\b(needs?|wants?|hire|venum|vendum|looking|find|send|get)\b/i.test(t) || !/\b(work|job|helper|salary|staff|shop|cleaning|labou?r|servant|maid)\b/i.test(t) || /\b(tuition|tutor|teacher|school|class|book|doctor)\b/i.test(t)) return false;
  return true;
};
registerSureText(async (ctx) => {
  if (!childWork(ctx.text)) return false;
  if (ctx.state.flow) await ctx.clearState();
  await ctx.reply(ctx.t('no_child_work'));
  return true;
}, 3);

registerSureText(async (ctx) => {
  const text = ctx.text;
  if (text.split(/\s+/).length > 30) return false;
  const hire = HIRE.test(text), job = !hire && JOB.test(text) && !HOME_JOB.test(text);
  const trade = tradeIn(text);
  const joins = !hire && !!trade && (WANTS_JOIN.test(text) || JOIN_AS.test(text) || (I_AM.test(text) && (JOINING.test(text) || job)) || I_WORK.test(text));
  if (!hire && !job && !joins) {
    // "I want to join", "I have a hardware shop, how to add it"
    if (/\b(i|we)\b.{0,12}\b(have|own|run)\b.{0,25}\b(shop|store|medicals?)\b.{0,40}\b(add|join|register|list|include)\b|\b(add|register|list|include)\b.{0,12}\b(my|our)\b.{0,20}\b(shop|store|medicals?)\b/i.test(text)) { await chooseRole(ctx, 'shop'); return true; }
    if (/^(join|register|sign ?up)( now| please| here)?[.!]*$/i.test(text.trim()) || /\b(want|like|ready|interested|wish)\b.{0,12}\b(join|register|sign ?up)\b/i.test(text) && !/\b(not|don'?t|dont)\b/i.test(text)
      || /\bhow (can|do|to|shall)\b.{0,8}\b(join|register|sign ?up)( with (you|us)| here| now| as (a |an )?[a-z ]{3,24}| in (this|your \w+))?\W*$/i.test(text)) { await ctx.startFlow('register'); return true; }
    return false;
  }
  const age = saidAge(text);
  if (age && age < 18) { if (ctx.state.flow) await ctx.clearState(); await ctx.reply(ctx.t('under_18')); return true; }
  if (hire) {
    const e = await employerOf(ctx.phone);
    // "I want to hire a plumber for my house" is a worker they need, not staff
    if (!e && trade && !/\b(staffs?|employees?|company|factory|office|business|unit|salary|full ?time|permanent)\b/i.test(text)) return false;
    if (e?.status === 'verified') return offer(ctx, 'find_employee', text);
    if (e && e.status !== 'draft' && e.status !== 'rejected') { await ctx.reply(ctx.t('hire_pending')); return true; }
    await ctx.reply(ctx.t('hire_first'));
    await chooseRole(ctx, 'employer');
    return true;
  }
  // "I need a plumber job": our own kind of work, so they join as a plumber and get customers' jobs
  if (trade && (joins || job)) { await ctx.reply(ctx.t('join_trade')); await joinAs(ctx, trade); return true; }
  // "how do i get more jobs" from a worker or shop, also one still joining: about the work they have here, not a second sign-up
  const own = (await getMemberFor(ctx.phone, 'worker')) ?? (await getMemberFor(ctx.phone, 'shop'));
  if (own && /\b(more|enough|not getting|no)\b/i.test(text) && !(await readRoles(text.replace(/\b(jobs?|velai|work|vacancy)\b/gi, ' '))).roles.length) {
    if (own.status === 'verified') { await ctx.reply(ctx.t('cl_more_work')); return true; }
    if (await continueJoining(ctx, Number(own.id))) return true;
    if (own.status === 'pending_review') { await chooseRole(ctx, own.role); return true; }
  }
  const s = await seekerOf(ctx.phone);
  if (s && s.status !== 'draft' && s.status !== 'rejected') return offer(ctx, 'my_job_profile');
  const { roles } = await readRoles(text.replace(/\b(jobs?|velai|work|vacancy)\b/gi, ' '));
  await ctx.reply(ctx.t(roles.length ? 'job_first_role' : 'job_first', { role: roles.map((r) => (ctx.lang === 'ta' ? r.name_ta : r.name_en)).join(', ') }));
  return offer(ctx, 'join_jobs', `seeker: ${roles.map((r) => r.name_en).join(', ')}`);
}, 40);
