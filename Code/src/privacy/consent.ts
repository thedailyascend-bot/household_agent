// DPDP Act: consent notice in plain Tamil and English before anything else, 18+ confirmation,
// DELETE MY DATA that really deletes, and the grievance officer's details (PDF p4).
// DRAFT wording: the lawyer reviews the notice before launch.
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { registerChoice, registerCommand, route, setConsentGate, norm, type Ctx } from '../conversation/router.js';
import { setLang } from '../messaging/contacts.js';
import { deleteContactData } from './delete.js';
import { CONSENT_VERSION, RETENTION } from './policy.js';
import { NOTICE_DAYS } from '../billing/rules.js';

const grievanceLine = (lang: 'en' | 'ta') => {
  const { name, email } = config.grievance;
  if (!name) return lang === 'en' ? 'send GRIEVANCE' : 'GRIEVANCE அனுப்பவும்';
  return email ? `${name} (${email})` : name;
};

/** English and Tamil, sent as two messages so each stays well under WhatsApp's 4,096-character limit. */
export function consentNoticeParts(): [string, string] {
  const policy = config.privacyUrl;
  const en = [
    `*${config.agentName}: before we start*`,
    'We keep: your phone number, your messages and any location you share. If you join as a worker, shop, broker or owner, also your name, year of birth, ID photo and selfie. ' +
      `ID photos are deleted ${RETENTION.idPhotosAfterDecisionDays} days after checking; only the result is kept. We never store your Aadhaar number.`,
    'Why: to connect you with ID-verified workers, shops and property owners near you. Before a match, others see only your area. After a match, your name, number and location are shared with the other side of that match only (the worker, shop or owner who takes your request, or the customer if you are a member). We never sell your data.',
    'If you are a member: customers rate you and can report problems; this sets your score and can lead to warnings, strikes or a pause. If your number is paused and you delete your data, a coded record (not your number) keeps it from rejoining until the pause would have ended.',
    `Payments: customers never pay. Members pay only after ${NOTICE_DAYS} days' notice. We record what you paid and your wallet balance; card and UPI details stay with the payment company, never with us. Payment records are kept as tax law requires, even after you delete your data, but without your name or number.`,
    `Your rights: send DELETE MY DATA anytime to erase your data. Questions or complaints: ${grievanceLine('en')}. You can also complain to the Data Protection Board of India.`,
    policy ? `Full policy: ${policy}` : '',
    'By tapping I agree, you confirm you are 18 or older.',
  ];
  const ta = [
    `*${config.agentName}: தொடங்கும் முன்*`,
    'நாங்கள் சேமிப்பவை: உங்கள் தொலைபேசி எண், செய்திகள், நீங்கள் பகிரும் இருப்பிடம். வேலையாள், கடை, புரோக்கர் அல்லது உரிமையாளராக சேர்ந்தால் உங்கள் பெயர், பிறந்த ஆண்டு, அடையாள அட்டை புகைப்படம், செல்ஃபி. ' +
      `அடையாள புகைப்படங்கள் சரிபார்த்த ${RETENTION.idPhotosAfterDecisionDays} நாட்களில் நீக்கப்படும்; முடிவு மட்டுமே வைக்கப்படும். உங்கள் ஆதார் எண்ணை நாங்கள் ஒருபோதும் சேமிப்பதில்லை.`,
    'ஏன்: அருகிலுள்ள அடையாளம் சரிபார்க்கப்பட்ட வேலையாட்கள், கடைகள், வீட்டு உரிமையாளர்களுடன் உங்களை இணைக்க. பொருத்தம் ஆகும் முன் மற்றவர்களுக்கு உங்கள் பகுதி மட்டுமே தெரியும். பொருத்தம் ஆன பிறகு, உங்கள் பெயர், எண், இருப்பிடம் அந்தப் பொருத்தத்தின் மறுபக்கத்துடன் மட்டுமே பகிரப்படும் (உங்கள் கோரிக்கையை ஏற்கும் வேலையாள், கடை அல்லது உரிமையாளர்; நீங்கள் உறுப்பினர் என்றால் வாடிக்கையாளர்). உங்கள் தரவை நாங்கள் ஒருபோதும் விற்பதில்லை.',
    'நீங்கள் உறுப்பினர் என்றால்: வாடிக்கையாளர்கள் உங்களை மதிப்பிடுவார்கள், பிரச்சனைகளைப் புகார் செய்யலாம்; இது உங்கள் மதிப்பெண்ணை அமைக்கும், எச்சரிக்கை, ஸ்ட்ரைக் அல்லது இடைநிறுத்தத்திற்கு வழிவகுக்கலாம். இடைநிறுத்தப்பட்ட எண்ணின் தரவை நீக்கினாலும், இடைநிறுத்தம் முடியும் வரை மீண்டும் சேர முடியாதபடி ஒரு குறியீட்டுப் பதிவு (உங்கள் எண் அல்ல) வைக்கப்படும்.',
    `கட்டணம்: வாடிக்கையாளர்கள் ஒருபோதும் பணம் செலுத்துவதில்லை. உறுப்பினர்கள் ${NOTICE_DAYS} நாள் முன்னறிவிப்புக்குப் பிறகே செலுத்துவார்கள். நீங்கள் செலுத்தியதையும் உங்கள் வாலட் இருப்பையும் பதிவு செய்கிறோம்; கார்டு, UPI விவரங்கள் பணம் செலுத்தும் நிறுவனத்திடம் மட்டுமே இருக்கும், எங்களிடம் இல்லை. உங்கள் தரவை நீக்கிய பிறகும், வரிச் சட்டப்படி கட்டணப் பதிவுகள் வைக்கப்படும், ஆனால் உங்கள் பெயர் அல்லது எண் இல்லாமல்.`,
    `உங்கள் உரிமைகள்: எப்போது வேண்டுமானாலும் DELETE MY DATA அனுப்பி உங்கள் தரவை நீக்கலாம். கேள்விகள் அல்லது புகார்கள்: ${grievanceLine('ta')}. இந்திய தரவு பாதுகாப்பு வாரியத்திடமும் புகார் செய்யலாம்.`,
    policy ? `முழு கொள்கை: ${policy}` : '',
    'ஒப்புக்கொள்கிறேன் என்பதைத் தட்டினால், உங்களுக்கு 18 வயது அல்லது அதற்கு மேல் என்பதை உறுதிப்படுத்துகிறீர்கள்.',
  ];
  return [en.filter(Boolean).join('\n\n'), ta.filter(Boolean).join('\n\n')];
}
export const consentNotice = (): string => consentNoticeParts().join('\n\n———\n\n');

async function sendNotice(ctx: Ctx): Promise<void> {
  for (const part of consentNoticeParts()) await ctx.reply(part);
  await ctx.reply({
    kind: 'buttons',
    text: 'Do you agree? / ஒப்புக்கொள்கிறீர்களா?',
    buttons: [
      { id: 'consent:yes:en', title: 'I agree' },
      { id: 'consent:yes:ta', title: 'ஒப்புக்கொள்கிறேன்' },
      { id: 'consent:no', title: 'No / வேண்டாம்' },
    ],
  });
}

export const hasConsent = (ctx: Ctx) => ctx.contact.consent_version === CONSENT_VERSION;

setConsentGate(async (ctx) => {
  if (hasConsent(ctx)) return false;
  // Keep what they sent (e.g. an "Available" tap) for a few minutes, to replay it after "I agree".
  const { phone, channel, externalId, profileName, ...content } = ctx.inbound;
  const db = await getDb();
  await db.query('update contacts set pending_inbound = $2 where phone = $1',
    [ctx.phone, JSON.stringify({ at: clock.now().getTime(), inbound: { ...content, phone, channel } })]);
  await sendNotice(ctx);
  return true;
});

const REPLAY_MS = 10 * 60_000;

registerChoice('consent:', async (ctx, id) => {
  // An old notice tapped again after agreeing must not delete anyone: deletion is DELETE MY DATA (with a confirmation).
  if (hasConsent(ctx)) { await ctx.showMenu(); return; }
  // Someone who agreed to an EARLIER version and now says "No": that is a deletion, so confirm it first.
  if (id === 'consent:no' && ctx.contact.consent_version) return askDelete(ctx);
  if (id === 'consent:no') {
    await ctx.reply('Okay. We have not kept your details. Send hi anytime if you change your mind.\n\nசரி. உங்கள் விவரங்களை நாங்கள் வைத்திருக்கவில்லை. மனம் மாறினால் எப்போது வேண்டுமானாலும் hi அனுப்பவும்.');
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
  const pending = (await db.query<{ p: any }>('select pending_inbound as p from contacts where phone = $1', [ctx.phone])).rows[0]?.p;
  await db.query('update contacts set pending_inbound = null where phone = $1', [ctx.phone]);
  const replay = pending && clock.now().getTime() - Number(pending.at) < REPLAY_MS && !isGreeting(pending.inbound) ? pending.inbound : undefined;
  if (replay) return route(replay); // e.g. the "Available" tap that the notice interrupted
  await ctx.showMenu();
}, { beforeConsent: true });

const isGreeting = (i: any) => i?.kind === 'text' && ['hi', 'hello', 'hey', 'menu', 'start', 'vanakkam', 'வணக்கம்'].includes(norm(String(i.text ?? '')));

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
