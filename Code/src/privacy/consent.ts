// DPDP Act: a short consent notice in the person's language (Tamil or English), asked as the next step once they have
// said what they need and before anything is done with it (nobody is asked, no name, ID or location taken), with a link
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
import { NO, registerTypedTap, YES } from '../conversation/typedTap.js';
import { smallTalkOf } from '../conversation/smallTalk.js';
import { areaNames } from '../conversation/areas.js';
import { outsideArea } from '../services/outside.js';
import { findPlace } from '../services/places.js';
import { keywordUnderstander, notOffered } from '../services/understand.js';
import { LIMITS } from '../messaging/validate.js';
import { readPropertyText } from '../property/readText.js';
import { aiFirst, looksLikeQuestion } from '../services/ai.js';
import { siteBase } from '../website/siteBase.js';
import { firstLook } from '../conversation/firstLook.js';
import { hello } from '../conversation/brain.js';
import { detectTanglish } from '../conversation/writing.js';

const grievanceLine = (lang: 'en' | 'ta') => {
  const { name, email } = config.grievance;
  if (!name) return lang === 'en' ? 'send GRIEVANCE' : 'GRIEVANCE அனுப்பவும்';
  return email ? `${name} (${email})` : name;
};

/**
 * The full notice, behind "Read more" (the chat first shows shortNotice), in one language: what we keep and why, who sees it, the rights, and a link to the full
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

/** What the chat shows first: two lines. Everything else is one tap away, under "Read more". */
const shortNotice = (lang: Lang): string => (lang === 'en'
  ? 'Before we start: to connect you with people near you, we keep your number, your messages and any location you share. We never sell your data.\n\nIf you are 18 or older and okay with this, tap I agree.'
  : 'தொடங்கும் முன்: அருகில் உள்ளவர்களுடன் உங்களை இணைக்க, உங்கள் எண், செய்திகள், நீங்கள் பகிரும் இருப்பிடத்தை வைத்திருக்கிறோம். உங்கள் தரவை ஒருபோதும் விற்பதில்லை.\n\nஉங்களுக்கு 18 வயது நிறைந்து, இது சரி என்றால் ஒப்புக்கொள்கிறேன் என்பதைத் தட்டவும்.');
const MORE: Record<Lang, string> = { en: 'Read more', ta: 'மேலும் படிக்க' };
const POLICY: Record<Lang, string> = { en: 'Privacy policy', ta: 'தனியுரிமைக் கொள்கை' };
const MORE_WORDS = /^\W*(read more|more|see more|full notice|details|மேலும்( படிக்க)?)\W*$/iu;

/** Agree / Don't agree, and the other language when we could not be sure which they read best, or else "Read more"
 *  (WhatsApp allows three buttons). */
const agreeButtons = (lang: Lang, other = false, more = true) => [
  { id: `consent:yes:${lang}`, title: AGREE[lang][0] }, { id: `consent:no:${lang}`, title: AGREE[lang][1] },
  ...(other ? [{ id: `consent:lang:${lang === 'en' ? 'ta' : 'en'}`, title: lang === 'en' ? 'தமிழ்' : 'English' }] : more ? [{ id: `consent:more:${lang}`, title: MORE[lang] }] : [])];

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
/** "any driver job for me?", "want to hire 2 cooks" */
const WANTS_JOB = /\b(any|need|want|looking for|give me|get|find)\b.{0,20}\b(jobs?|velai)\b|\b(hire|hiring|recruit)\b|வேலை (வேண்டும்|வேணும்|இருக்கா)/i;
async function hasNeed(text: string): Promise<boolean> {
  if (WANTS_JOB.test(text) || (WANTS_IN.test(text) && !/\b(not|don'?t|dont)\b/i.test(text)) || WANTS_TEAM.test(text) || ADDS_SHOP.test(text)) return true;
  const home = readPropertyText(text)?.want; // "i have own house, want to give it for rent, how": carried on after they agree
  if (home === 'rent_out' || home === 'sell') return true;
  return /\b(need|want|broken|leak\w*|not working|not cooling|repair|urgent\w*|fix|venum|vendum|send)\b|வேண்டும்|வேணும்|ஓடவில்லை|உடைந்/i.test(text)
    && !!findPlace(text) && !!(await keywordUnderstander.understand(text));
}

/** The address of the privacy policy in their language, or '' when there is none yet. */
export const privacyLink = (ctx: Ctx, lang: Lang = ctx.lang): string => (lang === 'ta' ? config.privacyUrlTa || config.privacyUrl : config.privacyUrl) ||
  (ctx.inbound.channel === 'sim' && siteBase() ? `${siteBase()}/privacy${lang === 'ta' ? '/ta' : ''}` : '');
/** The notice was just shown: only one line and the buttons, never the same notice again. */
async function sendShort(ctx: Ctx, lang: Lang): Promise<void> {
  await ctx.reply({ kind: 'buttons', text: t(lang, 'agree_short'), buttons: agreeButtons(lang) });
}

/** The short notice, always with the link to the privacy policy. With the other language as the third button there is no
 *  "Read more" button: with no link to give either, the full notice goes out, so the details are always within reach. */
async function sendNotice(ctx: Ctx, lang: Lang, other = false): Promise<void> {
  const link = privacyLink(ctx, lang);
  if (other && !link) return sendFull(ctx, lang, true);
  await ctx.reply({ kind: 'buttons', text: shortNotice(lang) + (link ? `\n\n${POLICY[lang]}: ${link}` : ''), buttons: agreeButtons(lang, other) });
}

/** "Read more": the full notice with Agree / Don't agree, in one message when it fits WhatsApp's button-message limit. */
async function sendFull(ctx: Ctx, lang: Lang, other = false): Promise<void> {
  const text = consentNotice(lang, ctx.inbound.channel === 'sim');
  if (hasConsent(ctx)) return ctx.reply(text); // read again later: nothing to agree to
  const buttons = agreeButtons(lang, other, false);
  if ([...text].length <= LIMITS.interactiveBody) return ctx.reply({ kind: 'buttons', text, buttons });
  await ctx.reply(text);
  await ctx.reply({ kind: 'buttons', text: lang === 'en' ? 'Do you agree?' : 'ஒப்புக்கொள்கிறீர்களா?', buttons });
}

/** First step for a new person who only said hi: pick the language of everything that follows. */
async function askLanguage(ctx: Ctx): Promise<void> {
  await ctx.reply({
    kind: 'buttons',
    text: `${hello('en')}! ${hello('ta')}! 🙏\nThis is *${config.agentName}*, here for your home.\n\n` +
      `What can we take care of for you today? Just tell us, the way you would tell a neighbour: "my kitchen tap is leaking".\n` +
      `இன்று உங்களுக்கு என்ன உதவி வேண்டும்? பக்கத்து வீட்டுக்காரரிடம் சொல்வது போல எழுதுங்கள்: "குழாய் கசிகிறது".\n\n` +
      `Which language do you like to chat in? எந்த மொழியில் பேசலாம்?`,
    buttons: [{ id: 'consent:lang:en', title: 'English' }, { id: 'consent:lang:ta', title: 'தமிழ்' }],
  });
}

const GREETINGS = ['hi', 'hii', 'hiii', 'hai', 'hello', 'helo', 'hey', 'menu', 'start', 'vanakkam', 'vanakam', 'good morning', 'good evening', 'வணக்கம்', 'மெனு'];
const isGreetingText = (text: string) => GREETINGS.includes(norm(text));
const isGreeting = (i: any) => i?.kind === 'text' && isGreetingText(String(i.text ?? ''));
/** Typed language names before consent pick the language, like the buttons. */
const LANG_WORDS: Record<string, Lang> = { english: 'en', ஆங்கிலம்: 'en', tamil: 'ta', 'தமிழ்': 'ta', thamizh: 'ta', tamizh: 'ta' };

// "plumber venum" could be read in either script, so the person is asked to pick rather than guessed for.
/** The language a first real message was written in: Tamil script is Tamil; English words are English;
 *  Tanglish or no words at all: undefined (ask with the buttons). */
export function detectLang(text: string): Lang | undefined {
  if (/[஀-௿]/.test(text)) return 'ta';
  if (!/[a-z]{2}/i.test(text)) return undefined;
  if (detectTanglish(text)) return undefined;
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
  // the question they were answering ("What item do you need?") is taken up again after "I agree"
  const back = ctx.state.flow === CONSENT_FLOW ? ctx.state.data.back : ctx.state.flow ? { flow: ctx.state.flow, step: ctx.state.step, data: ctx.state.data } : undefined;
  await ctx.setState(CONSENT_FLOW, 'notice', { lang, at, ...(back ? { back } : {}) });
  await sendNotice(ctx, lang, other);
}

/** No need said yet: "What do you need?" with the menu. The notice is the step after their answer. */
async function askNeed(ctx: Ctx, lang: Lang): Promise<void> {
  await setLang(ctx.phone, lang);
  ctx.lang = lang;
  await ctx.showMenu();
  await ctx.setState(CONSENT_FLOW, 'need', { lang });
}
/** Menu choices that only open one more question ("Which worker?"): that is asked first, then the notice. */
const OPENS = /^menu:(service|shop|property|jobs|register)$/;
const pendingOf = async (phone: string) => (await (await getDb()).query<{ p: any }>('select pending_inbound as p from contacts where phone = $1', [phone])).rows[0]?.p;

const saysNeed = async (text: string) => !!readPropertyText(text) || !!(await keywordUnderstander.understand(text)) || (await hasNeed(text));
/** They wrote again under the notice while a need already waits for "I agree" (seen: "need PVC pipe", then "Ambattur",
 *  and the pipe was forgotten). A new need takes its place; an area is added to it, or corrects the one it had; anything
 *  else (a question, a remark, a voice note, a photo) leaves it waiting. 'old', 'new', or the need with the area in it. */
async function withWaiting(ctx: Ctx, old: string, aiNeed: boolean): Promise<string> {
  if (ctx.inbound.kind === 'choice') { // "Find a worker" while a plumber waits is that same need; "Find an item" is another
    const go = ctx.inbound.id, u = await keywordUnderstander.understand(old);
    const same = readPropertyText(old) ? 'menu:property' : u && 'module' in u ? `menu:${u.module}` : '';
    return go === 'nav:menu' || go === same ? 'old' : 'new';
  }
  if (ctx.inbound.kind !== 'text') return 'old';
  const text = ctx.text, asks = looksLikeQuestion(text), need = await saysNeed(text);
  if (!(await saysNeed(old))) return !need && asks && !looksLikeQuestion(old) ? 'old' : 'new';
  const area = need || asks || text.split(/\s+/).length > 5 ? undefined : findPlace(text), was = area && findPlace(old);
  if (area && !was) return `${old}, ${text}`;
  if (area && was && was.name !== area.name) {
    const at = [was.name, ...was.aliases].sort((a, b) => b.length - a.length).map((a) => ({ a, i: old.toLowerCase().indexOf(a.toLowerCase()) })).find((x) => x.i >= 0);
    return at ? old.slice(0, at.i) + area.name + old.slice(at.i + at.a.length) : `${old}, ${text}`;
  }
  if (area) return 'old';
  return (need && !asks) || (await hasNeed(text)) || (aiNeed && !asks && text.split(/\s+/).length >= 4) ? 'new' : 'old';
}

setConsentGate(async (ctx) => {
  if (hasConsent(ctx)) return false;
  const del = deleteWords(ctx); // asked before they agreed to anything
  if (del) { await route({ phone: ctx.phone, channel: 'sim', kind: 'choice', id: del, title: ctx.text.slice(0, 20) }); return true; }
  const known = ctx.contact.consent_version ? true : false; // agreed to an earlier notice: the new one comes at once, as before
  const noticeUp = ctx.state.flow === CONSENT_FLOW && ctx.state.step === 'notice';
  // the language they picked, also while one of the first questions is open
  const chosen = ctx.state.flow === CONSENT_FLOW ? (ctx.state.data.lang as Lang | undefined) : ctx.state.flow ? ctx.contact.lang as Lang : undefined;
  if (!known && !noticeUp && ctx.inbound.kind === 'choice') {
    const id = ctx.inbound.id, lang = chosen ?? ctx.contact.lang as Lang;
    if (id === 'nav:menu' || id === 'lang:en' || id === 'lang:ta') { await askNeed(ctx, id === 'lang:ta' ? 'ta' : id === 'lang:en' ? 'en' : lang); return true; }
    if (/^prop:go:(rent|sale)$/.test(id)) { ctx.lang = lang; return false; } // only opens "what are you looking for?"
    if (OPENS.test(id)) { ctx.lang = lang; 
      await ctx.startFlow(id.slice(5));
      if (!ctx.state.flow) await ctx.setState(CONSENT_FLOW, 'need', { lang }); // a question that keeps no state of its own (Jobs)
      return true;
    }
  }
  const text = ctx.inbound.kind === 'text' ? ctx.text : '';
  const named = text ? LANG_WORDS[norm(text)] : undefined;
  if (text && noticeUp) { // the notice is on their screen: its answer in words
    if (MORE_WORDS.test(text)) { await sendFull(ctx, ctx.state.data.lang ?? 'en'); return true; }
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
  // a short answer to the question on their screen ("plumber", "2 metre PVC pipe") is the need itself
  const inQuestion = !!ctx.state.flow && ctx.state.flow !== CONSENT_FLOW;
  const chat = !!text && (!!smallTalkOf(text) || YES_WORDS.test(text.trim()) || NO_WORDS.test(text.trim())); // "ok", "thanks", "yes"
  const plainAnswer = inQuestion && !chat && text.split(/\s+/).length <= 4 && !/[?？]/.test(text);
  // "yes" to our answer to "do you have plumbers?": that question is the need
  const yesTo = !known && !noticeUp && chat && YES_WORDS.test(text.trim()) ? (await pendingOf(ctx.phone))?.inbound : undefined;
  const read = real && !cannot && !plainAnswer && !yesTo && (known || noticeUp || !chat) ? await aiFirst(text, ctx.contact.ref) : null;
  const need = !!text && read?.kind === 'answered' && (await hasNeed(text));
  const about = !!text && read?.kind === 'answered' && !need ? await keywordUnderstander.understand(text) : null; // asked about something we do
  // Keep what they sent (a need, an "Available" tap) to replay it after "I agree". A greeting, a language name
  // or a question just answered is not kept, so it never replaces a need that is already waiting.
  let whole = text; // what is kept for after "I agree": this message, or the need that waited with the area just typed
  if (!named && !(text && isGreetingText(text)) && (known || noticeUp || !chat) && (read?.kind !== 'answered' || need || (!noticeUp && about) || (noticeUp && !!findPlace(text))) && !cannot) {
    const { phone, channel, externalId, profileName, ...content } = ctx.inbound;
    const waits = noticeUp ? await pendingOf(ctx.phone) : undefined;
    const keep = waits?.inbound?.kind === 'text' ? await withWaiting(ctx, String(waits.inbound.text ?? ''), read?.kind === 'need')
      : read?.kind === 'answered' && !need && noticeUp ? 'old' : 'new';
    if (keep !== 'old') {
      if (keep !== 'new') whole = keep;
      const db = await getDb();
      await db.query('update contacts set pending_inbound = $2 where phone = $1',
        [ctx.phone, JSON.stringify({ at: clock.now().getTime(), said: waits?.said || !!ctx.state.flow, inbound: { ...(keep === 'new' ? content : { ...waits.inbound, text: keep }), phone, channel } })]);
    }
  }
  // Language: typed by name; else already picked for this notice; else known from an earlier consent;
  // else read from a real first message. Otherwise ask.
  let unsure = false;
  let lang = named ?? chosen ?? (ctx.contact.consent_version ? ctx.contact.lang : undefined)
    ?? (text && !isGreetingText(text) ? detectLang(text) : undefined);
  // Tamil in English letters: straight to the notice, with Tamil one tap away
  if (!lang && real) { lang = 'en'; unsure = true; }
  // Everything said in one message ("plumber in Ambattur"): what there is near them, right away, with the AI's words.
  const look = cannot ? cannot : yesTo?.kind === 'text' && lang ? await firstLook(String(yesTo.text ?? ''), lang, ctx.phone)
    : real && lang && (read?.kind !== 'answered' || whole !== text) ? await firstLook(whole, lang, ctx.phone) : undefined;
  const say = [read?.reply, look].filter(Boolean).join('\n\n');
  if (!known && !noticeUp && !yesTo && (cannot || (text && (named || chat || isGreetingText(text))) || (read?.kind === 'answered' && !need))) {
    // nothing they need yet (a hello, a question, something we do not have): no notice
    if (!lang) await askLanguage(ctx);
    else if (!say) await askNeed(ctx, lang);
    else {
      await setLang(ctx.phone, lang);
      if (!inQuestion) await ctx.setState(CONSENT_FLOW, 'need', { lang });
      await ctx.reply({ kind: 'buttons', text: say, buttons: [{ id: 'nav:menu', title: t(lang, 'btn_menu') }] });
    }
    return true;
  }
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
  if (id.startsWith('consent:more:')) return sendFull(ctx, id.endsWith(':ta') ? 'ta' : 'en');
  if (id.startsWith('consent:lang:')) {
    const lang: Lang = id === 'consent:lang:ta' ? 'ta' : 'en';
    if (hasConsent(ctx)) { await setLang(ctx.phone, lang); ctx.lang = lang; await ctx.showMenu(); return; }
    // They typed a complete need before picking the language: its result comes first, in that language.
    const kept = (await (await getDb()).query<{ p: any }>('select pending_inbound as p from contacts where phone = $1', [ctx.phone])).rows[0]?.p?.inbound;
    const look = kept?.kind === 'text' ? await firstLook(String(kept.text ?? ''), lang, ctx.phone) : undefined;
    if (look) await ctx.reply(look);
    if (!kept && !ctx.contact.consent_version && !(ctx.state.flow === CONSENT_FLOW && ctx.state.step === 'notice')) return askNeed(ctx, lang);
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
  const back = ctx.state.flow === CONSENT_FLOW ? ctx.state.data.back as { flow: string; step: string; data: Record<string, unknown> } | undefined : undefined;
  if (ctx.state.flow === CONSENT_FLOW) await ctx.clearState();
  const pending = (await db.query<{ p: any }>('select pending_inbound as p from contacts where phone = $1', [ctx.phone])).rows[0]?.p;
  await db.query('update contacts set pending_inbound = null where phone = $1', [ctx.phone]);
  const age = pending ? clock.now().getTime() - Number(pending.at) : Infinity;
  const replay = pending && !isGreeting(pending.inbound) && age < (pending.inbound?.kind === 'text' || pending.inbound?.kind === 'audio' || pending.said ? REPLAY_TEXT_MS : REPLAY_TAP_MS) ? pending.inbound : undefined;
  if (replay && back) await ctx.setState(back.flow, back.step, back.data);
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

/** "Delete now?" answered in words. A clear "yes" deletes, like the button; "ok" or "s" is asked once more, as it cannot be undone. */
const CLEAR_YES = /^\W*(yes|yes yes|yes please|(yes[, ]*)?(please )?delete( it| now| everything| my data)*|ஆம்|ஆமாம்|ஆமா|aama+m?)\W*$/i;
const deleteWords = (ctx: Ctx): string | undefined => {
  const x = ctx.state.flow === 'delete' && ctx.inbound.kind === 'text' ? ctx.text.trim() : '';
  return !x ? undefined : CLEAR_YES.test(x) ? 'delete:yes' : NO.test(x) ? 'delete:no' : YES.test(x) ? 'delete:ask' : undefined;
};
registerTypedTap(async (ctx) => { const id = deleteWords(ctx); return id ? { id, title: ctx.text } : null; });
registerChoice('delete:', async (ctx, id) => {
  if (id === 'delete:ask') return askDelete(ctx);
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
