// The last resort when neither the rules nor the AI could use the words. Never "I did not understand": it looks
// at what is going on for this person and at the words themselves, and asks the one question that helps:
//   a common question (cost, safety, how it works) -> its answer
//   an open request or a fresh match -> what to do about it, as buttons
//   a house with no "rent" or "buy" -> rent or buy?
//   anything else -> what kind of help, keeping the words and the area they typed
import { clock } from '../clock.js';
import { config } from '../config.js';
import { getDb } from '../db/index.js';
import { workNow } from '../flows/workerSays.js';
import { privacyLink } from '../privacy/consent.js';
import { lastRequest, offer, openRequest, reqVars } from './actions.js';
import { registerFlow, setClarifier, startTyped, type Ctx } from './router.js';
import { startFromText as startProperty } from '../flows/property.js';
import type { TextKey } from '../i18n.js';
import { ABOUT_PERSON, NEW_NEED } from '../safety/complain.js';
import { openMatches, whichMatch } from '../safety/matches.js';
import { findPlace } from '../services/places.js';
import { oneLine } from '../services/understand.js';

const FAQ: Array<[TextKey, RegExp]> = [
  ['faq_cost', /\b(how much|costs?|charges?|fees?|price|(?<!\b(?:whenever|when|once|if|you|u|he|she|they|anyone|someone|worker|person|become|becomes|gets?) )free|commission|evlo|evvalavu)\b|எவ்வளவு|கட்டணம்|இலவச/i],
  ['faq_safe', /\b(safe|trust|genuine|verified|real people)\b|பாதுகாப்பு|நம்ப/i],
  ['faq_how', /\b(how (does|do|it|this|to)|what (can|do) you|who are you|what is this|what are you|epdi|eppadi|epadi)\b|எப்படி|யார் நீ|நீங்கள் யார்/i],
];
const HOUSE = /\b(house|home|flat|apartment|villa|room|rooms|plot|land|[1-9] ?bhk|veedu|vidu|manai)\b|வீடு|வீட்|மனை|அறை/i;
/** They want the place itself ("looking for a house"), not something done in or for their house ("decorate my house"). */
const WANTS_PLACE = /\b(need|want|looking|search\w*|find|shift\w*|move|moving|venum|venam|vendum|[1-9] ?bhk)\b|வேண்டும்|வேணும்|தேடு|தேவை/i;
const FOR_THE_HOUSE = /\b(decorat\w*|decarat\w*|clean\w*|paint\w*|repair\w*|broken|fix\w*|gift|birthday|function|suggest\w*|idea\w*)\b|அலங்க|சுத்த|யோசனை|பிறந்தநாள/i;
const FRESH_MS = 3 * 86400_000;

/** Questions people really asked that had only the menu as an answer when the AI is off or over its limit. */
const MONEY_BACK = /\b(money|amount|cash|payment|advance) (back|return)\b|\brefund\b|பணம்.{0,12}(திரும்ப|வேண்டும்)/i;
const MY_DATA = /\b(who|can (anyone|everyone|others|they|he)|why)\b.{0,30}\b(see|seen|get|given?|got|have|need|want|ask(ing)?|share\w*|took|take)\b.{0,20}\b(details?|number|address|photo|id|aadha?ar|data|info\w*)\b|(விவரங்கள்|நம்பர்|எண்).{0,20}(யார்|ஏன்)|(யார்|ஏன்).{0,20}(விவரங்கள்|நம்பர்|எண்|ஆதார்)/i;
const WHO_WE_ARE = /\bwho\b.{0,12}\b(owner|owns|runs|running|boss|made|behind|company)\b|\b(which|what) company\b|யார்.{0,10}(உரிமையாளர்|நடத்து)/i;
const MORE_WORK = /\b(no|not|any|more|get|want|less|why)\b.{0,18}\b(work|jobs?|orders?|customers?|requests?|enquir\w*)\b|வேலை.{0,10}(இல்ல|வரல|வேண்டும்)/i;
const STILL = /\b(nobody|no ?one|still|waiting|slow|response|reply|coming)\b|யாரும்|இன்னும்/i;
const OPEN_SHOP = /\b(open|start|add|put|register|list)\b.{0,14}\b(shop|store|kadai|business)\b/i;
const LIST_HOUSE = /\b(list|post|advertise|put|add)\b.{0,8}\b(my|our|own)\b/i;
const A_BOT = /\b(are|r) (you|u)\b.{0,12}\b(robot|bot|machine|computer|ai|human|real (person|human)|automated|automatic)\b|\b(is|am) (this|i|it)\b.{0,20}\b(robot|bot|ai|human|real person|machine)\b|ரோபோ|மனிதரா/i;
const BARE = /^\W*(yes|no|ya|yeah|s|aama|illa|ஆம்|இல்லை)\W*$/i;

/** A plain answer, or false. No AI. */
async function plainAnswer(ctx: Ctx): Promise<boolean> {
  const x = ctx.text;
  const menu = { id: 'nav:menu', title: ctx.t('btn_menu') }, team = { id: 'sup:start', title: ctx.t('menu_support') };
  const say = async (text: string, buttons: { id: string; title: string }[]) => { await ctx.clearState(); await ctx.reply({ kind: 'buttons', text, buttons }); return true; };
  const link = privacyLink(ctx);
  if (A_BOT.test(x)) { await ctx.reply({ kind: 'buttons', text: ctx.t('cl_bot', { agent: config.agentName }), buttons: [team, menu] }); return true; }
  if (/\b(change|switch|another|other|which|set)\b.{0,12}\blanguages?\b|^\W*language( change)?\W*$|மொழி/i.test(x)) { await ctx.reply({ kind: 'buttons', text: 'English / தமிழ்?', buttons: [{ id: 'lang:en', title: 'English' }, { id: 'lang:ta', title: 'தமிழ்' }] }); return true; }
  if (/\b(delete|erase|remove|clear)\b.{0,12}\bmy (data|account|details|info\w*|chats?|messages)\b/i.test(x) && (await offer(ctx, 'delete_my_data'))) return true; // it asks before anything is deleted
  if (MONEY_BACK.test(x)) return say(ctx.t('cl_money'), [team, menu]);
  if (MY_DATA.test(x)) return say(ctx.t('cl_data') + (link ? `\n${link}` : ''), [team, menu]);
  if (WHO_WE_ARE.test(x)) return say(ctx.t('cl_who', { agent: config.agentName }), [team, menu]);
  const member = (await (await getDb()).query("select 1 from members where phone = $1 and status = 'verified' and role in ('worker', 'shop') limit 1", [ctx.phone])).rows.length > 0;
  if (member && MORE_WORK.test(x)) return say(ctx.t('cl_more_work'), [team, menu]);
  const work = (await openRequest(ctx.phone)) ? undefined : await workNow(ctx); // a member looking for someone too: their own search first
  if (work) { await ctx.clearState(); await ctx.reply(work); return true; }
  if (OPEN_SHOP.test(x)) return say(ctx.t('cl_shop_join'), [{ id: 'menu:register', title: ctx.t('cl_btn_join') }, menu]);
  if (BARE.test(x) && !(await openMatches(ctx.phone)).length) { await ctx.clearState(); await ctx.reply(ctx.t('st_ok')); return true; }
  if (STILL.test(x) && !NEW_NEED.test(x.toLowerCase()) && (await lastRequest(ctx.phone)) && (await offer(ctx, 'request_status'))) return true;
  return false;
}

async function clarify(ctx: Ctx): Promise<void> {
  const text = ctx.text;
  if (await plainAnswer(ctx)) return;
  const faq = FAQ.find(([, re]) => re.test(text))?.[0];
  // the worker's price, not ours: "it is free" would be the wrong answer
  const asking = faq === 'faq_cost' ? await openRequest(ctx.phone) : undefined;
  if (faq === 'faq_cost' && (asking || (await openMatches(ctx.phone)).length) && !/\b(you|u|your|app|service|join\w*|regist\w*|commission|free)\b|இலவச/i.test(text)) {
    return ctx.reply({ kind: 'buttons', text: ctx.t('faq_price') + (asking ? `\n\n${ctx.t('faq_open', reqVars(ctx, asking))}` : ''), buttons: [{ id: 'nav:menu', title: ctx.t('btn_menu') }] });
  }
  if (faq) {
    await ctx.clearState();
    const open = await openRequest(ctx.phone); // already being looked for: not "tell me what you need"
    const say = open ? `${ctx.t(faq).split('\n\n')[0]}\n\n${ctx.t('faq_open', reqVars(ctx, open))}` : ctx.t(faq);
    return ctx.reply({ kind: 'buttons', text: say, buttons: [{ id: 'nav:menu', title: ctx.t('btn_menu') }] });
  }
  if (HOUSE.test(text) && (WANTS_PLACE.test(text) || LIST_HOUSE.test(text)) && !FOR_THE_HOUSE.test(text)) {
    await ctx.setState('clarify', 'house', { text });
    return ctx.reply({ kind: 'buttons', text: ctx.t('clr_house'), buttons: [
      { id: 'clr:rent', title: ctx.t('clr_rent') }, { id: 'clr:buy', title: ctx.t('clr_buy') }, { id: 'clr:list', title: ctx.t('clr_list') }] });
  }
  // the second time in a row: the kind of help, not the same question about the request
  const again = ctx.state.flow === 'clarify';
  // (while we search, though, the search is still the news, unless they tapped "Something else" or name a new need)
  const still = await openRequest(ctx.phone);
  const open = again && (!ctx.state.data.text || findPlace(text) || NEW_NEED.test(text.toLowerCase())) ? undefined : still;
  if (open) {
    await ctx.setState('clarify', 'need', { text });
    const key = `act_st_${(await lastRequest(ctx.phone))?.status ?? open.status}` as TextKey;
    return ctx.reply({ kind: 'buttons', text: `${ctx.t(key, reqVars(ctx, open))}\n\n${ctx.t('clr_open')}`, buttons: [
      ...(open.status === 'offered' ? [{ id: 'act:yes:change_person:' + open.id, title: ctx.t('chg_btn_other') }] : []),
      { id: `act:yes:cancel_request:${open.id}`, title: ctx.t('clr_btn_cancel') }, { id: 'clr:new', title: ctx.t('clr_btn_new') }] });
  }
  // asked "tell me in a few more words" and they did, about the person: never start over with "what do you need?"
  if (again && ABOUT_PERSON.test(` ${text.toLowerCase()} `) && !NEW_NEED.test(text.toLowerCase()) && !findPlace(text) && !(await openRequest(ctx.phone))) {
    const last = (await openMatches(ctx.phone))[0];
    if (last?.assigned_at && clock.now().getTime() - new Date(last.assigned_at).getTime() < FRESH_MS && (await offer(ctx, 'complain', 'other'))) return ctx.clearState();
  }
  const about = again ? {} : whichMatch(text, await openMatches(ctx.phone)); // the one they name, else the newest
  const match = about.one ?? about.many?.[0];
  if (match?.assigned_at && clock.now().getTime() - new Date(match.assigned_at).getTime() < FRESH_MS) {
    await ctx.setState('clarify', 'need', { text });
    return ctx.reply({ kind: 'buttons', text: ctx.t('clr_match', { ...reqVars(ctx, match), name: match.name }), buttons: [
      { id: 'act:yes:change_person:' + match.id, title: ctx.t('chg_btn_other') }, { id: `rep:${match.id}:start`, title: ctx.t('btn_report') },
      { id: 'clr:new', title: ctx.t('clr_btn_new') }] });
  }
  return askKind(ctx, text);
}

/** "i need some other person", "send someone": says that they want help, not what for, so it is never the job text. */
const SAYS_NOTHING = /^\W*((no|yes|ok|i|we|me|us|need|needs|want|send|find|get|give|arrange|help|a|an|the|some|any|new|other|another|else|different|person|people|one|body|someone|somebody|worker|workers|man|guy|for|to|please|pls|sir|madam|now|fast|urgent|urgently|venum|vendum|enaku|enakku|vera|veru|aal)\W*)+$/i;
async function askKind(ctx: Ctx, text: string): Promise<void> {
  const again = !!text && ctx.state.flow === 'clarify' && ctx.state.step === 'need';
  await ctx.setState('clarify', 'need', { text });
  const place = findPlace(text)?.name;
  await ctx.reply({ kind: 'buttons', text: place ? ctx.t('clr_need_in', { area: place }) : ctx.t(again ? 'clr_need_more' : 'clr_need'), buttons: [
    { id: 'clr:service', title: ctx.t('menu_service') }, { id: 'clr:shop', title: ctx.t('menu_shop') }, { id: 'menu:property', title: ctx.t('menu_property') }] });
}

registerFlow('clarify', {
  start: async (ctx) => { await ctx.clearState(); await ctx.showMenu(); },
  handle: async (ctx) => {
    const said = String(ctx.state.data.text ?? '');
    const id = ctx.inbound.kind === 'choice' ? ctx.inbound.id : '';
    if (id === 'clr:rent' || id === 'clr:buy') {
      const rent = id === 'clr:rent';
      await startProperty(ctx, `${said} ${rent ? 'for rent' : 'to buy'}`, rent ? 'rent' : 'buy');
      return;
    }
    if (id === 'clr:list') return ctx.startFlow('property');
    if (id === 'clr:new') return askKind(ctx, '');
    if (id === 'clr:service' || id === 'clr:shop') {
      const only = id === 'clr:service' ? 'service' : 'shop';
      // their words go with the request, so they never type them twice; a word or two says too little to keep
      if (oneLine(said).length >= 8 && !SAYS_NOTHING.test(said) && (await startTyped(ctx, said, only))) return;
      return ctx.startFlow(only);
    }
    return clarify(ctx);
  },
  typedSteps: [], // whatever they type next goes through the AI and the rules first, like any free message
});

setClarifier(clarify);
