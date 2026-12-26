// DPDP Act: a short consent notice in the person's language (Tamil or English) before anything else, with a link
// to the full policy and terms in that language, 18+ confirmation,
// DELETE MY DATA that really deletes, and the grievance officer's details (PDF p4).
// DRAFT wording: the lawyer reviews the notice before launch.
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { registerChoice, registerCommand, route, setConsentGate, norm, type Ctx } from '../conversation/router.js';
import { setLang } from '../messaging/contacts.js';
import { deleteContactData } from './delete.js';
import { CONSENT_VERSION, STILL_AGREED } from './policy.js';
import { t, type Lang } from '../i18n.js';
import { NO, registerTypedTap } from '../conversation/typedTap.js';
import { areaNames } from '../conversation/areas.js';
import { outsideArea } from '../services/outside.js';
import { findPlace } from '../services/places.js';
import { keywordUnderstander, notOffered } from '../services/understand.js';
import { LIMITS } from '../messaging/validate.js';
import { readPropertyText } from '../property/readText.js';
import { aiFirst } from '../services/ai.js';
import { siteBase } from '../website/siteBase.js';
import { firstLook } from '../conversation/firstLook.js';

const grievanceLine = (lang: 'en' | 'ta') => {
  const { name, email } = config.grievance;
  if (!name) return lang === 'en' ? 'send GRIEVANCE' : 'GRIEVANCE அனுப்பவும்';
  return email ? `${name} (${email})` : name;
};

/**
 * The short notice, in one language: what we keep and why, who sees it, the rights, and a link to the full
 * policy and terms in that language. The full text is on the website, never pasted into the chat.
 * local: the simulator. With no public site set, the link is this computer's own policy page (never sent to a
 * real phone, where it would not open).
 */
export function consentNotice(lang: Lang, local = false): string {
  const own = local && siteBase() ? `${siteBase()}/privacy${lang === 'ta' ? '/ta' : ''}` : '';
  const policy = (lang === 'ta' ? config.privacyUrlTa || config.privacyUrl : config.privacyUrl) || own;
  const lines = lang === 'en' ? [
    `*${config.agentName}: before we start*`,
    'To connect you with ID-verified workers, shops and house owners near you, we keep your phone number, your messages and any location you share. ' +
      'If you join as a member, also your name, year of birth, ID photo and selfie. We never store your Aadhaar number.',
    'Your details go only to the person you are matched with. We never sell your data.',
    `Send DELETE MY DATA anytime to erase your data. Questions or complaints: ${grievanceLine('en')}. You can also complain to the Data Protection Board of India.`,
    policy ? `Privacy policy and terms: ${policy}` : '',
    `If you are 18 or older and accept ${policy ? 'them' : 'this'}, tap I agree.`,
  ] : [
    `*${config.agentName}: தொடங்கும் முன்*`,
    'அருகிலுள்ள அடையாளம் சரிபார்க்கப்பட்ட வேலையாட்கள், கடைகள், வீட்டு உரிமையாளர்களுடன் உங்களை இணைக்க, உங்கள் தொலைபேசி எண், செய்திகள், நீங்கள் பகிரும் இருப்பிடம் ஆகியவற்றை நாங்கள் சேமிக்கிறோம். ' +
      'உறுப்பினராக சேர்ந்தால் உங்கள் பெயர், பிறந்த ஆண்டு, அடையாள அட்டை புகைப்படம், செல்ஃபி. உங்கள் ஆதார் எண்ணை நாங்கள் ஒருபோதும் சேமிப்பதில்லை.',
    'உங்கள் விவரங்கள் உங்களுடன் பொருத்தப்பட்டவருக்கு மட்டுமே பகிரப்படும். உங்கள் தரவை நாங்கள் ஒருபோதும் விற்பதில்லை.',
    `எப்போது வேண்டுமானாலும் DELETE MY DATA அனுப்பி உங்கள் தரவை நீக்கலாம். கேள்விகள் அல்லது புகார்கள்: ${grievanceLine('ta')}. இந்திய தரவு பாதுகாப்பு வாரியத்திடமும் புகார் செய்யலாம்.`,
    policy ? `தனியுரிமைக் கொள்கை மற்றும் விதிமுறைகள்: ${policy}` : '',
    `உங்களுக்கு 18 வயது அல்லது அதற்கு மேல் இருந்து, ${policy ? 'இவற்றை' : 'இதை'} ஏற்றுக்கொண்டால் ஒப்புக்கொள்கிறேன் என்பதைத் தட்டவும்.`,
  ];
  return lines.filter(Boolean).join('\n\n');
}

const AGREE: Record<Lang, [string, string]> = { en: ['I agree', "I don't agree"], ta: ['ஒப்புக்கொள்கிறேன்', 'வேண்டாம்'] };

/** Agree / Don't agree, and the other language when we could not be sure which they read best. */
const agreeButtons = (lang: Lang, other = false) => [
  { id: `consent:yes:${lang}`, title: AGREE[lang][0] }, { id: `consent:no:${lang}`, title: AGREE[lang][1] },
  ...(other ? [{ id: `consent:lang:${lang === 'en' ? 'ta' : 'en'}`, title: lang === 'en' ? 'தமிழ்' : 'English' }] : [])];

/** "I agree", "ok", "yes", "சரி" as the whole message, right after the notice: the same as tapping. Anything
 *  more ("I agree only if ...") is not a clear yes. */
const YES_WORDS = /^(yes[, ]*|ok(ay)?[, ]*|sari[, ]*|sure[, ]*)*(i ?(do |fully )?agree|agreed?|i ?accept|accept(ed)?|yes|ok(ay)?|sure|sari|seri|aama+|சரி|ஆம்|ஆமா|ஆமாம்|ஒப்புக்கொள்கிறேன்|ஏற்கிறேன்)( (sir|madam|anna|bro))?[\s.!]*$/iu;
const NO_WORDS = /^(no[, ]*)?(i ?(do ?n[o']?t|don'?t|dont|did not|disagree|will not|won'?t)( (want|like|wish) to)?( agree| accept)?|not agree|disagree|no|nope|no thanks|vendam|vendaam|வேண்டாம்|ஒப்புக்கொள்ளவில்லை|இல்லை)[\s.!]*$/iu;

/** "ok ok i agree. plumber today?": agreeing said outright inside a longer message. Not "if I agree", "why agree?", "I don't agree". */
function agreesInside(text: string): boolean {
  const m = /^(.*?)(?:\b(?:i|we) (?:do |fully )?agree\b|ஒப்புக்கொள்கிறேன்)(.*)$/isu.exec(text);
  if (!m) return false;
  const doubt = /\b(not|no|don'?t|dont|never|if|when|once|why|what|how|should|must|have to|need to|before|after|until|till|unless|cannot|can'?t)\b/i;
  // the sentence it is in must be a statement: "do i agree to share my id photo?" and "so i agree to the selfie?" are questions
  const before = m[1]!.split(/[.!?\n]/).at(-1)!, ends = /[.!?\n]/.exec(m[2]!)?.[0];
  if (ends === '?' || /^\s*(do|does|did|will|would|is|are|so|can|shall)\b/i.test(before) || /\b(mean|means|think|suppose|asking|saying)\b/i.test(before)) return false;
  return !doubt.test(before) && !/^\s*(\?|,?\s*(to what|what|if|only|when|once|but|or not|after|unless)\b)/i.test(m[2]!);
}

/** A question with a real need in it ("DOOR HINGE BROKEN IN AMBATTUR, CAN YOU DO IT OR NOT??"): the need is kept for after "I agree". */
/** "i am a painter i want to join", "support": answered or not, it is what they came for (seen live: forgotten after "I agree"). */
const WANTS_IN = /\b(want|like|ready|interested|wish|need|how|can)\b.{0,16}\b(join|register|sign ?up)\b|^\W*(join|register|sign ?up)\b/i;
const WANTS_TEAM = /^\W*(support|customer (care|support|service)|help ?line)\W*$|\b(talk|speak|connect|contact)\b.{0,20}\b(support|team|human|real person|someone|customer care)\b|^\W*(உதவிக் ?குழு)\W*$/i;
/** "i have a hardware shop, how to add it" */
const ADDS_SHOP = /\b(have|own|run|my)\b.{0,25}\b(shop|store|medicals?)\b.{0,40}\b(add|join|register|list|include)\b|\b(add|register|list|include)\b.{0,12}\b(my|our)\b.{0,20}\b(shop|store|medicals?)\b/i;
async function hasNeed(text: string): Promise<boolean> {
  if ((WANTS_IN.test(text) && !/\b(not|don'?t|dont)\b/i.test(text)) || WANTS_TEAM.test(text) || ADDS_SHOP.test(text)) return true;
  const home = readPropertyText(text)?.want; // "i have own house, want to give it for rent, how": carried on after they agree
  if (home === 'rent_out' || home === 'sell') return true;
  return /\b(need|want|broken|leak\w*|not working|not cooling|repair|urgent\w*|fix|venum|vendum|send)\b|வேண்டும்|வேணும்|ஓடவில்லை|உடைந்/i.test(text)
    && !!findPlace(text) && !!(await keywordUnderstander.understand(text));
}

/** The address of the privacy policy in their language, or '' when there is none yet. */
export const privacyLink = (ctx: Ctx, lang: Lang = ctx.lang): string => (lang === 'ta' ? config.privacyUrlTa || config.privacyUrl : config.privacyUrl) ||
  (ctx.inbound.channel === 'sim' && siteBase() ? `${siteBase()}/privacy${lang === 'ta' ? '/ta' : ''}` : '');
/** The full notice was just shown: only one line and the two buttons, never the whole notice again. */
async function sendShort(ctx: Ctx, lang: Lang): Promise<void> {
  const link = privacyLink(ctx, lang);
  await ctx.reply({ kind: 'buttons', text: t(lang, link ? 'agree_short_link' : 'agree_short', { link }), buttons: agreeButtons(lang) });
}

/** The notice with Agree / Don't agree, in one message when it fits WhatsApp's button-message limit. */
async function sendNotice(ctx: Ctx, lang: Lang, other = false): Promise<void> {
  const text = consentNotice(lang, ctx.inbound.channel === 'sim');
  const buttons = agreeButtons(lang, other);
  if ([...text].length <= LIMITS.interactiveBody) return ctx.reply({ kind: 'buttons', text, buttons });
  await ctx.reply(text);
  await ctx.reply({ kind: 'buttons', text: lang === 'en' ? 'Do you agree?' : 'ஒப்புக்கொள்கிறீர்களா?', buttons });
}

/** First step for a new person who only said hi: pick the language of everything that follows. */
async function askLanguage(ctx: Ctx): Promise<void> {
  await ctx.reply({
    kind: 'buttons',
    text: `*${config.agentName}*\nWelcome! Please choose your language.\nவணக்கம்! உங்கள் மொழியைத் தேர்ந்தெடுக்கவும்.\n\n` +
      `Or type what you need and the area in one message, like: plumber in ${config.launchArea} today\n` +
      `அல்லது தேவையையும் பகுதியையும் ஒரே செய்தியில் எழுதுங்கள்: அம்பத்தூரில் பிளம்பர் வேண்டும்`,
    buttons: [{ id: 'consent:lang:en', title: 'English' }, { id: 'consent:lang:ta', title: 'தமிழ்' }],
  });
}

const GREETINGS = ['hi', 'hii', 'hiii', 'hai', 'hello', 'helo', 'hey', 'menu', 'start', 'vanakkam', 'vanakam', 'good morning', 'good evening', 'வணக்கம்', 'மெனு'];
const isGreetingText = (text: string) => GREETINGS.includes(norm(text));
const isGreeting = (i: any) => i?.kind === 'text' && isGreetingText(String(i.text ?? ''));
/** Typed language names before consent pick the language, like the buttons. */
const LANG_WORDS: Record<string, Lang> = { english: 'en', ஆங்கிலம்: 'en', tamil: 'ta', 'தமிழ்': 'ta', thamizh: 'ta', tamizh: 'ta' };

// Common Tamil words written in English letters ("plumber venum", "fan odala"). Such a message could be read in
// either script, so the person is asked to pick rather than guessed for.
const TANGLISH = /\b(venum|venam|vendum|veenum|enaku|enakku|iruku|irukku|irukka|irukkaa|panna|pannanum|pannunga|panradhu|panrathu|odala|odalai|illa|illai|inniki|innaiku|naalaiki|naalaikku|evlo|evvalavu|kaasu|panam|veedu|veetla|vaadagai|vaadagaiku|sollunga|solunga|romba|konjam|unga|enga|epdi|eppadi|vaanganum|vaanga|kudunga|theriyuma|kadai|thanni|seri|vanakkam|nandri)\b/i;

/** The language a first real message was written in: Tamil script is Tamil; English words are English;
 *  Tanglish or no words at all: undefined (ask with the buttons). */
export function detectLang(text: string): Lang | undefined {
  if (/[஀-௿]/.test(text)) return 'ta';
  if (!/[a-z]{2}/i.test(text)) return undefined;
  if (TANGLISH.test(text)) return undefined;
  return 'en';
}

export const hasConsent = (ctx: Ctx) => ctx.contact.consent_version === CONSENT_VERSION || STILL_AGREED.includes(ctx.contact.consent_version ?? '');

/** Pre-consent language, kept in the conversation state while the notice waits for an answer. */
const CONSENT_FLOW = 'consent';
async function noticeIn(ctx: Ctx, lang: Lang, other = false): Promise<void> {
  await setLang(ctx.phone, lang);
  ctx.lang = lang;
  const at = clock.now().getTime(), shown = ctx.state.flow === CONSENT_FLOW && ctx.state.data.lang === lang ? Number(ctx.state.data.at) : 0;
  if (shown && at - shown < 24 * 3600_000) return sendShort(ctx, lang);
  await ctx.setState(CONSENT_FLOW, 'notice', { lang, at });
  await sendNotice(ctx, lang, other);
}

setConsentGate(async (ctx) => {
  if (hasConsent(ctx)) return false;
  const text = ctx.inbound.kind === 'text' ? ctx.text : '';
  const named = text ? LANG_WORDS[norm(text)] : undefined;
  if (text && ctx.state.flow === CONSENT_FLOW) { // the notice is on their screen: its answer in words
    const to = YES_WORDS.test(text.trim()) || agreesInside(text) ? 'yes' : NO_WORDS.test(text.trim()) ? 'no' : undefined;
    if (to) { await route({ phone: ctx.phone, channel: 'sim', kind: 'choice', id: `consent:${to}:${ctx.state.data.lang ?? 'en'}`, title: text.slice(0, 20) }); return true; }
  }
  // Real words are read by the AI before any fixed message goes out: it says it understood the need, or answers
  // the question, and the language buttons or the notice follow. Only the text is sent to the AI (no number or
  // name), nothing is started, and the reading is not saved. AI off, over a limit or failed: the notice alone.
  const real = !!text && !named && !isGreetingText(text);
  // something we do not have, or a place we do not cover: said now, so nobody agrees for nothing
  const thing = real ? notOffered(text) : undefined, out = real && !thing && !findPlace(text) ? outsideArea(text) : undefined;
  const say0 = thing || out ? detectLang(text) ?? 'en' : 'en';
  const cannot = thing ? t(say0, 'svc_not_offered', { thing }) : out ? t(say0, 'area_out', { name: out, areas: areaNames() }) : undefined;
  const read = real && !cannot ? await aiFirst(text, ctx.contact.ref) : null;
  // Keep what they sent (a need, an "Available" tap) to replay it after "I agree". A greeting, a language name
  // or a question just answered is not kept, so it never replaces a need that is already waiting.
  if (!named && !(text && isGreetingText(text)) && (read?.kind !== 'answered' || (await hasNeed(text))) && !cannot) {
    const { phone, channel, externalId, profileName, ...content } = ctx.inbound;
    const db = await getDb();
    await db.query('update contacts set pending_inbound = $2 where phone = $1',
      [ctx.phone, JSON.stringify({ at: clock.now().getTime(), inbound: { ...content, phone, channel } })]);
  }
  // Language: typed by name; else already picked for this notice; else known from an earlier consent;
  // else read from a real first message. Otherwise ask.
  const picked = ctx.state.flow === CONSENT_FLOW ? (ctx.state.data.lang as Lang | undefined) : undefined;
  let unsure = false;
  let lang = named ?? picked ?? (ctx.contact.consent_version ? ctx.contact.lang : undefined)
    ?? (text && !isGreetingText(text) ? detectLang(text) : undefined);
  // Tamil in English letters: straight to the notice, with Tamil one tap away
  if (!lang && real) { lang = 'en'; unsure = true; }
  // Everything said in one message ("plumber in Ambattur"): what there is near them, right away, with the AI's words.
  const look = cannot ? cannot : real && lang && read?.kind !== 'answered' ? await firstLook(text, lang, ctx.phone) : undefined;
  const say = [read?.reply, look].filter(Boolean).join('\n\n');
  if (say) await ctx.reply(say);
  if (lang) await noticeIn(ctx, lang, unsure);
  else await askLanguage(ctx);
  return true;
});

/** A question typed before consent is answered once they agree: kept for a day (retention deletes it after 2). */
const REPLAY_TEXT_MS = 24 * 60 * 60_000;
/** A tap (e.g. "Available" on a job alert) is time-bound: replayed only within 10 minutes. */
const REPLAY_TAP_MS = 10 * 60_000;

registerChoice('consent:', async (ctx, id) => {
  if (id.startsWith('consent:lang:')) {
    const lang: Lang = id === 'consent:lang:ta' ? 'ta' : 'en';
    if (hasConsent(ctx)) { await setLang(ctx.phone, lang); ctx.lang = lang; await ctx.showMenu(); return; }
    // They typed a complete need before picking the language: its result comes first, in that language.
    const kept = (await (await getDb()).query<{ p: any }>('select pending_inbound as p from contacts where phone = $1', [ctx.phone])).rows[0]?.p?.inbound;
    const look = kept?.kind === 'text' ? await firstLook(String(kept.text ?? ''), lang, ctx.phone) : undefined;
    if (look) await ctx.reply(look);
    return noticeIn(ctx, lang);
  }
  // An old notice tapped again after agreeing must not delete anyone: deletion is DELETE MY DATA (with a confirmation).
  if (hasConsent(ctx)) { await ctx.showMenu(); return; }
  // Someone who agreed to an EARLIER version and now says "No": that is a deletion, so confirm it first.
  if (id.startsWith('consent:no') && ctx.contact.consent_version) return askDelete(ctx);
  if (id.startsWith('consent:no')) {
    const lang = id.endsWith(':ta') ? 'ta' : id.endsWith(':en') ? 'en' : undefined;
    const en = 'Okay. We have not kept your details. Send hi anytime if you change your mind.';
    const ta = 'சரி. உங்கள் விவரங்களை நாங்கள் வைத்திருக்கவில்லை. மனம் மாறினால் எப்போது வேண்டுமானாலும் hi அனுப்பவும்.';
    await ctx.reply(lang === 'en' ? en : lang === 'ta' ? ta : `${en}\n\n${ta}`);
    await audit({ actor: ctx.contact.ref, action: 'consent.declined', subjectRef: ctx.contact.ref, data: { version: CONSENT_VERSION } });
    await deleteContactData(ctx.phone, { actor: 'system', reasonCode: 'consent_declined' });
    return;
  }
  const lang = id === 'consent:yes:ta' ? 'ta' : 'en';
  const db = await getDb();
  await db.query('update contacts set consent_version = $2, consented_at = $3 where phone = $1', [ctx.phone, CONSENT_VERSION, clock.now()]);
  await setLang(ctx.phone, lang);
  ctx.lang = lang;
  ctx.contact.consent_version = CONSENT_VERSION;
  await audit({ actor: ctx.contact.ref, action: 'consent.given', subjectRef: ctx.contact.ref, data: { version: CONSENT_VERSION, lang, age18Confirmed: true } });
  if (ctx.state.flow === CONSENT_FLOW) await ctx.clearState();
  const pending = (await db.query<{ p: any }>('select pending_inbound as p from contacts where phone = $1', [ctx.phone])).rows[0]?.p;
  await db.query('update contacts set pending_inbound = null where phone = $1', [ctx.phone]);
  const age = pending ? clock.now().getTime() - Number(pending.at) : Infinity;
  const replay = pending && !isGreeting(pending.inbound) && age < (pending.inbound?.kind === 'text' ? REPLAY_TEXT_MS : REPLAY_TAP_MS) ? pending.inbound : undefined;
  if (replay) return route(replay); // the first question, or the "Available" tap that the notice interrupted
  await ctx.showMenu();
}, { beforeConsent: true });

// DELETE MY DATA: works with or without consent, asks once, then really deletes.
const DELETE_WORDS = ['delete my data', 'delete data', 'delete my details', 'என் தரவை நீக்கு', 'தரவை நீக்கு'];
const DELETE_CONFIRM_MS = 10 * 60_000;

async function askDelete(ctx: Ctx): Promise<void> {
  await ctx.setState('delete', 'confirm', { askedAt: clock.now().getTime() });
  // Money first: a wallet balance or a paid plan is lost on deletion — say so before they confirm.
  const db = await getDb();
  const money = (await db.query<{ balance: number | null; paid_until: Date | null }>(
    `select (select w.balance_after from wallet_ledger w where w.member_ref = m.ref order by w.id desc limit 1) as balance,
            (select s.paid_until from memberships s where s.member_id = m.id and s.paid_until > $2) as paid_until
     from members m where m.phone = $1`, [ctx.phone, clock.now()])).rows;
  const bal = money.reduce((a, r) => a + Number(r.balance ?? 0), 0);
  const plan = money.find((r) => r.paid_until)?.paid_until;
  const warn = bal > 0 || plan ? `\n\n${ctx.t('del_money', { balance: `₹${bal}`, plan: plan ? ctx.t('del_plan', {
    date: new Date(plan).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) }) : '' })}` : '';
  await ctx.reply({ kind: 'buttons', text: ctx.t('delete_confirm') + warn, buttons: [
    { id: 'delete:yes', title: ctx.t('btn_delete_yes') }, { id: 'delete:no', title: ctx.t('btn_cancel') },
  ] });
}
registerCommand((text) => DELETE_WORDS.includes(norm(text)), askDelete, { beforeConsent: true });

registerTypedTap(async (ctx) => (ctx.state.flow === 'delete' && NO.test(ctx.text.trim()) ? { id: 'delete:no', title: ctx.text } : null));
registerChoice('delete:', async (ctx, id) => {
  // "Yes, delete" counts only right after the question (10 minutes), never from an old message.
  const asked = ctx.state.flow === 'delete' ? Number(ctx.state.data.askedAt) : 0;
  const fresh = asked && clock.now().getTime() - asked < DELETE_CONFIRM_MS;
  await ctx.clearState();
  if (id !== 'delete:yes' || !fresh) { await ctx.reply(ctx.t('delete_cancelled')); return; }
  await ctx.reply(ctx.t('deleted_done')); // before deleting: afterwards there is no contact to send to
  await deleteContactData(ctx.phone, { actor: ctx.contact.ref, reasonCode: 'user_request' });
}, { beforeConsent: true });

registerCommand((text) => ['grievance', 'complaint', 'குறை', 'புகார்'].includes(norm(text)), async (ctx) => {
  const { name, email } = config.grievance;
  await ctx.reply(name ? ctx.t('grievance', { name, email: email ? `, ${email}` : '' }) : ctx.t('grievance_missing'));
}, { beforeConsent: true });
