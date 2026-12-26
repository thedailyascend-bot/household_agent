// Two questions about places, answered at once by plain rules: "do you cover Padi?" (yes, or which areas we have;
// it is a question, so no search starts), and a need in a place we do not serve ("plumber in Velachery").
import { registerSureText, type Ctx } from './router.js';
import { offer } from './actions.js';
import { openRequestOf } from '../services/engine.js';
import { openMatches } from '../safety/matches.js';
import { readPropertyText } from '../property/readText.js';
import { findPlace, PLACES } from '../services/places.js';
import { outsideArea } from '../services/outside.js';
import { keywordUnderstander } from '../services/understand.js';

export const areaNames = () => PLACES.map((p) => p.name).filter((n) => n !== 'Ambattur').join(', ');
const COVER = /\b((do|does|will|can|are|is) )?(you|u|your|ur|this|the|it) ?(guys |people |team |service |app )?(also )?(cover|serve|service|servicing|operat\w*|work|works|come|comes|available|there|active)\b.{0,25}\b(in|to|at|for|near|around)?\b|\b(service|services) (is |are )?(available|there|irukk?a\w*)\b|\bwhich (areas?|places?|locations?)\b|\bareas? (covered|you cover)\b|சேவை (இருக்கா|உண்டா)|எந்த (பகுதி|ஏரியா)/i;
const ASKS = /[?？]|^\s*(do|does|will|can|are|is|which)\b|\birukk?a\w*\b|இருக்கா|உண்டா|எந்த/i;
const NEED = /\b(need|want|send|find|looking for|broken|leak\w*|not working|repair|fix|venum|vendum)\b/i;

export async function sayOutside(ctx: Ctx, name: string): Promise<void> {
  await ctx.reply(ctx.t('area_out', { name, areas: areaNames() }));
}

registerSureText(async (ctx) => {
  const text = ctx.text;
  if (!COVER.test(text) || !ASKS.test(text) || NEED.test(text) || text.split(/\s+/).length > 12) return false;
  const place = findPlace(text), out = place ? undefined : outsideArea(text);
  if (!place && !out && !/\b(which|areas?|places?|locations?)\b|எந்த/i.test(text)) return false; // "are you available?" is not about a place
  if (out) { await sayOutside(ctx, out); return true; }
  if (!place) { await ctx.reply(ctx.t('area_list', { areas: areaNames() })); return true; }
  const waiting = ctx.state.flow === 'service' && ctx.state.step === 'where';
  await ctx.reply(ctx.t(waiting ? 'area_yes_waiting' : 'area_yes', { name: place.name }));
  return true;
}, 20);

// "?" or "??" on its own: they wait for an answer
registerSureText(async (ctx) => {
  if (!/^[?？!.\s]+$/.test(ctx.text)) return false;
  if ((await openRequestOf(ctx.phone)) || (await openMatches(ctx.phone)).length) return offer(ctx, 'request_status');
  await ctx.reply(ctx.t('we_are_here'));
  return true;
}, 1);

// a woman, or someone who speaks Tamil: who comes is seen on the card, and the language is passed on
const TRADE_WORD = String.raw`(plumbers?|electricians?|carpenters?|painters?|mechanics?|technicians?|workers?|persons?|guys?|someone|aal|staff)`;
const LADY = new RegExp(String.raw`\b(lady|ladies|female|woman|women)\b.{0,12}\b${TRADE_WORD}\b`, 'i');
const SPEAKS = new RegExp(String.raw`\b(tamil|english|hindi|telugu|malayalam|kannada)\b[ -]?(speak\w*|know\w*|language)?\s*\b${TRADE_WORD}\b|\b(speaks?|knows?|talks?) (tamil|english|hindi|telugu|malayalam|kannada)\b`, 'i');
registerSureText(async (ctx) => {
  const open = await openRequestOf(ctx.phone);
  if (LADY.test(ctx.text) && (open || /[?？]|\bavailable\b/i.test(ctx.text))) { await ctx.reply(ctx.t('lady_worker')); return true; }
  if (!open || !SPEAKS.test(ctx.text) || /\b(speak|talk|reply|chat) to me\b/i.test(ctx.text)) return false;
  return offer(ctx, 'add_details', ctx.text.replace(/[?？]/g, ''));
}, 14);

// "just asking", "already fixed": nothing more is wanted
registerSureText(async (ctx) => {
  const t = ctx.text.toLowerCase();
  if (t.split(/\s+/).length > 12) return false;
  const asking = /\b(just|only|simply|chumma|summa) (asking|asked|checking|checked|enquir\w*|inquir\w*|testing|ketten|kekkuren)\b|சும்மா (கேட்ட|கேக்)/.test(t);
  const fixed = /\b(already|it'?s|it is|problem|issue|now|got it) (is |got |has been |was |now )*(fixed|solved|repaired|sorted|working( now| fine)?|resolved|done by)\b|சரியாகிவிட்டது|சரி ஆயிடுச்சு/.test(t) && !/\bnot\b/.test(t);
  if (!asking && !fixed) return false;
  if (await openRequestOf(ctx.phone)) return offer(ctx, 'cancel_request');
  if (!asking && !ctx.state.flow && (await openMatches(ctx.phone)).length) return false; // the work of someone they booked: read as usual
  if (ctx.state.flow) await ctx.clearState();
  await ctx.reply(ctx.t(asking ? 'just_asking' : 'glad_fixed'));
  return true;
}, 15);

registerSureText(async (ctx) => {
  const out = findPlace(ctx.text) ? undefined : outsideArea(ctx.text);
  if (!out) return false;
  const waiting = ctx.state.flow === 'service' && ctx.state.step === 'where';
  // only when the place is where they want the help: a need, or the answer to "which area?"
  if (!waiting && !readPropertyText(ctx.text) && !(await keywordUnderstander.understand(ctx.text)) && !(NEED.test(ctx.text) && ctx.text.split(/\s+/).length <= 8)) return false;
  await sayOutside(ctx, out);
  return true;
}, 30);
