// Danger first: a gas smell, a fire, a shock, someone hurt or in danger gets safety steps at once, before consent,
// the AI or any open question, and works when the AI is off. Written in Tamil, answered in Tamil.
// Numbers (India): 112 emergency, 101 fire, 108 ambulance, 1906 LPG leak, 181 women, 1098 children, 14416 Tele-MANAS.
import { registerCommand } from '../conversation/router.js';
import { t } from '../i18n.js';

export type Danger = 'selfharm' | 'violence' | 'breakin' | 'gas' | 'fire' | 'shock' | 'injury' | 'locked';

const SMELL = String.raw`(smell\w*|leak\w*|hiss\w*|vaasan\w*|vasan\w*|vaadai|kasiv\w*|adikk\w*|adikuth\w*)`;
const GAS = new RegExp(String.raw`\b(gas|lpg|cylinder)\b.{0,30}\b${SMELL}\b|\b(smell\w*|leak\w*|hiss\w*)\b.{0,25}\b(gas|lpg|cylinder)\b|\brotten eggs?\b|(கேஸ்|கியாஸ்|எரிவாயு|சிலிண்டர்).{0,25}(வாசனை|வாடை|கசி|லீக்)`, 'i');
const NOT_LPG = /\b(ac|a\/c|air ?con\w*|fridge|refrigerator|cooling|filling|refill)\b|ஏசி|ஃப்ரிட்ஜ்/i; // cooling gas: a normal AC job
const FIRE = /\b(house|home|kitchen|room|switch ?board|wire|wiring|cylinder|veedu|veetla)\b.{0,25}\b(on fire|caught fire|fire|burning|theepidi\w*|erin?j\w*|eriyuth\w*)\b|\b(there is a |there's a |big )?fire (in|at)\b|\b(theepidi\w*)\b|தீ ?(பிடி|விபத்து)|தீப்பிடி/i;
const NOT_FIRE = /\bfire ?(crackers?|extinguisher\w*|alarm\w*|safety|proof\w*|place|wood)\b|\bcrackers\b/i;
// a wire, a switch or a fan that sparks AND smokes; a tap or a machine that gives current; water on electricity
const SHOCK = /\b(touch\w*|thott\w*)\b.{0,40}\b(current|shock)\b|\b(get|gets|getting|got|gives?|giving|feel\w*)\s+((a|an|some|mild|small|big|electric|electrical|like|me)\s+){0,3}(shock|current)\b|\b(shock|current)\s+(adik\w*|adich\w*)|\bspark\w*\b.{0,30}\b(smok\w*|burn\w*|fire)\b|\b(smok\w*|burning smell)\b.{0,30}\b(spark\w*|switch\w*|socket|plug|board|wire|wiring|fan|meter|mcb|inverter)\b|\b(switch\w*|socket|plug|board|wires?|wiring|fan|meter|mcb|inverter)\b.{0,25}\b(smok\w*|burning smell|melting)\b|\bwater\b.{0,30}\b(on|in|into|inside|over|near|entering|entered|touching)\b.{0,15}\b(switch\w*|socket|plug|eb|meter|fuse|mcb|main board|wires?|wiring)\b|\bwire\b.{0,20}\b(in|into|on) (the )?water\b|ஷாக் அடி|கரண்ட் அடி|மின்சாரம் தாக்/i;
const NOT_SHOCK = /\b(not|no|never|isn'?t|doesn'?t|without|scared of|afraid of)\b.{0,20}\b(shock|current)\b|\bmosquito\b|\bcurrent (bill|illa\w*|varal\w*)\b/i;
const INJURY = /\bbleeding\b(?! gums)|\bblood\b.{0,15}\b(coming|everywhere|loss|flowing|varudh\w*)\b|\bunconscious\b|\b(not|cannot|can'?t|unable to) breath\w*\b|\bheart attack\b|\bfainted\b|\b(fell|fallen)\b.{0,45}\b(blood|hurt|injur\w*|head|bone|cannot get up|can'?t get up|not moving|broken (leg|hand|arm))\b|\b(badly|seriously) (hurt|injured|burnt|burned)\b|\bsnake ?(bite|bit)\b|\b(drank|swallowed) (poison|phenyl|acid|kerosene)\b|\bratham varudh\w*|இரத்தம் வ|ரத்தம் வ|மயங்கி/i;
const BREAK_IN = /\b(someone|some one|somebody|thief|thieves|robbers?|burglars?|strangers?|unknown (man|men|person|people))\b.{0,40}\b(break|breaking|enter|entering|entered|climb\w*|trying|came)\b.{0,30}\b(door|house|home|lock|gate|window|inside|in)\b|\b(thief|thieves|robbers?|burglars?|thirudan)\b.{0,20}\b(in|inside|veetla|vandh\w*)\b (my |the )?(house|home|room|now)?|திருடன்/i;
const NOT_NOW = /\b(yesterday|last (night|week|month|year)|before|already|broke|need (a |an )?(carpenter|new lock)|cctv|camera)\b/i;
const VIOLENCE = /\b(husband|father|mother ?in ?law|father ?in ?law|wife|son|brother|boyfriend|uncle|family|man|he|they)\b.{0,25}\b(beat\w*|hit|hits|hitting|slap\w*|tortur\w*|kick\w*|kill\w*|adik\w*)\b.{0,12}\b(me|my (mother|child|children|kids?|sister|daughter|wife|baby)|enna\w*)\b|(கணவர்|புருஷன்|வீட்டுக்காரர்).{0,25}அடி/i;
const SELF_HARM = /\b(want to|wanna|going to|feel like|plan(ning)? to) (die|dying|end (my|this) life)\b(?! (of|from|without|in this heat|because of (the )?heat))|\bsuicid\w*|\bkill(ing)? myself\b|\bend(ing)? my life\b|\b(no reason|don'?t want) to live\b|\bfinish my (life|problems?) forever\b|\b(saaga|saga|saava) ?(num|poren|pora\w*)\b|\btharkolai\b|தற்கொலை|சாக(ணும்|ப்போ| வேண்டும்)/i;
const LOCKED = /\b(child|children|kids?|baby|son|daughter|mother|father|grand ?\w+|old (man|woman|lady)|amma|appa|someone|people|he|she|i am|i'm|we are|am)\b.{0,25}\b(locked|stuck|trapped)\b.{0,15}\b(in|inside|lift|elevator)\b|\bstuck (in|inside) (the |a |our )?(lift|elevator)\b/i;

export function emergencyOf(text: string): Danger | null {
  if (SELF_HARM.test(text)) return 'selfharm';
  if (VIOLENCE.test(text)) return 'violence';
  if (BREAK_IN.test(text) && !NOT_NOW.test(text)) return 'breakin';
  if (GAS.test(text) && !NOT_LPG.test(text)) return 'gas';
  if (SHOCK.test(text) && !NOT_SHOCK.test(text)) return 'shock';
  if (FIRE.test(text) && !NOT_FIRE.test(text)) return 'fire';
  if (INJURY.test(text)) return 'injury';
  return LOCKED.test(text) ? 'locked' : null;
}

registerCommand((text) => !!emergencyOf(text), (ctx) =>
  ctx.reply(t(/[஀-௿]/.test(ctx.text) ? 'ta' : ctx.lang, `danger_${emergencyOf(ctx.text)!}`)), { beforeConsent: true });
