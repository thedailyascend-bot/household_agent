// What the customer types is shown to every worker or shop asked, before anyone is chosen. So the job text is
// cleaned first, by plain rules, in one place (services/engine.ts: createRequest):
//   phone, Aadhaar and card numbers, links      -> taken out
//   the door number and street                  -> kept apart, given only to the worker they choose
//   "pay first", "VIP bonus" and other promises -> taken out (a stranger could use the chat to cheat a worker)
//   insults                                     -> taken out
//   "only this caste / religion / state"        -> taken out, and the customer is told we send everyone
export interface Clean { text: string; address?: string; fair: boolean; hid: boolean }

const LINK = /\b(?:https?:\/\/|www\.)\S+|\b[\w-]+\.(?:com|in|xyz|net|org|co|link|app)(?:\/\S*)?\b/gi;
const NUMBER = /\+?\d[\d\s-]{6,}\d/g;
const digits = (s: string) => s.replace(/\D/g, '').length;
/** The words around a number that was taken out: "call my wife", "my aadhaar is". */
const AROUND = /\b((please )?(call|contact|ring|whatsapp|phone)( (me|us|him|her|my \w+))?( (at|on))?|my (phone|mobile|whatsapp|contact)?( ?(no|number))?( is)?|(aadhaar|aadhar|adhar|pan|card|account|otp)( (no|number|card))?( is)?)\s*[:.]?\s*(?=#)/gi;
const DOOR = /\b(?:door|flat|house|plot|block|shop|d|h|f)\s*\.?\s*(?:no|number|num)\b\s*[.:]?\s*[\w/-]+/gi;
/** "gate code is 4521", "key is under the mat": what lets a stranger in goes only to the person they choose. */
const WAY_IN = /\b(?:gate|door|lock|lift|security|entry|intercom|main door)\s*(?:code|pin|password)\b\s*(?:is|no|:)?\s*[\w#*-]*|\b(?:the )?(?:spare )?keys? (?:is|are|will be) [^,.;]{3,40}/gi;
const STREET = /(?:\b\d+[\w/-]*\s*,?\s+)?((?:\b[\p{L}.]+\s+){1,3})(?:street|st|road|rd|avenue|lane|cross street|salai|theru)\b\.?/giu;
const NOT_A_NAME = new Set(['the', 'in', 'on', 'at', 'near', 'by', 'to', 'from', 'of', 'my', 'our', 'this', 'that', 'same', 'main', 'opposite', 'behind', 'and', 'is', 'for', 'a', 'water', 'leaking', 'leak', 'needed', 'need']);
const MONEY = /\b(first|before|then|must|should|has to|have to) (\w+ ){0,3}(pay|send|give|transfer|deposit)\b|\b(pay|send|give|transfer|deposit)\b.{0,30}\b(first|before|advance|to (this|my|the) (number|account|upi)|to #|to get (this|the) job)\b|\b(app|company|agent|household agent|you people)\b.{0,20}\b(pay|give)s?\b|\b(bonus|reward|vip|lottery|prize|cash ?back)\b/i;
const INSULT = /\b(idiots?|stupid|fools?|foolish|useless|bloody|bastards?|rascals?|dogs? like|donkey|moron|dumb|shit|fuck\w*|naaye|loosu|muttaal\w*|porukki)\b|முட்டாள்|நாயே|லூசு/i;
const GROUP = String.raw`(?:brahmins?|iyers?|iyengars?|mudaliars?|nadars?|thevars?|gounders?|vanniyars?|naidus?|chettiars?|dalits?|sc(?:\/st)?|obc|bc|mbc|hindus?|muslims?|christians?|jains?|sikhs?|upper caste|lower caste|(?:same|other|our|my|any)? ?(?:caste|religion|community)|north ?indians?|south ?indians?|hindi (?:guys?|people|walas?)|biharis?|bengalis?|malayalis?|telugus?|outsiders?)`;
const WHO = String.raw`(?:people|persons?|guys?|man|men|workers?|fellows?|candidates?|caste|community|plumbers?|electricians?|carpenters?|painters?|mechanics?|tenants?|only)`;
const DEMAND = new RegExp(String.raw`\b(?:but |and |should be |must be |i want |want |prefer |need )?(?:(?:only|no|not|without|except|avoid|strictly|pure)\s+(?:a |an |any |from )?${GROUP}(?:\s+(?:${WHO}|please))*|${GROUP}\s+${WHO}(?:\s+please)?)\b`, 'gi');
const TRADE = /\b(plumber|electrician|carpenter|painter|mechanic)s?\b/i;
const DEMAND_TA = /சாதி|ஜாதி|(இந்து|முஸ்லிம்|கிறிஸ்தவ|பிராமண|வட இந்திய)\S*.{0,12}(மட்டும்|வேண்டாம்|ஆள்)/;

/** "only brahmin", "no north indian": a demand about who a person is, not about the work. */
export const unfairDemand = (text: string): boolean => { DEMAND.lastIndex = 0; return DEMAND.test(text) || DEMAND_TA.test(text); };

/** "Hi, good morning sir, my fridge ...", "also my daughter needs ...": the words before the job. */
const LEAD = /^(?:[\s,.!]*(?:hi+|hello|hey|dear|vanakkam|good (?:morning|afternoon|evening|night)|sir|madam|and|also|வணக்கம்)(?=[\s,.!]))+[\s,.!]*/iu;
export const noLead = (s: string): string => { const x = s.replace(LEAD, ''); return x.trim().length >= 4 ? x : s; };

export function cleanJob(said: string): Clean {
  let s = noLead(said);
  const address: string[] = [];
  let hid = false;
  const fair = unfairDemand(s);
  s = s.replace(LINK, () => { hid = true; return ' '; });
  s = s.replace(NUMBER, (m) => { if (digits(m) < 8) return m; hid = true; return ' # '; }).replace(AROUND, ' ');
  // the trade in "only hindu electrician" stays: that is the job
  if (fair) s = s.replace(DEMAND, (m) => ` ${TRADE.exec(m)?.[0] ?? ''} `);
  // whole parts that are a promise, a money demand, an insult or a caste demand go; the rest stays
  const parts = s.split(/(?<=[.!?;\n])\s+|\s*[,;\n]\s*|\s+(?=tell (?:the |him|worker))/);
  const kept = parts.filter((p) => { const bad = MONEY.test(p) || INSULT.test(p) || (fair && DEMAND_TA.test(p)); if (bad) hid = true; return !bad; });
  // the need itself was in a dropped part ("stupid tap leaking"): only the bad word goes
  if (kept.length < parts.length) s = kept.join(', ').replace(/#/g, ' ').trim().length >= 4 ? kept.join(', ') : s.replace(new RegExp(INSULT.source, 'gi'), ' ');
  s = s.replace(WAY_IN, (m) => { address.push(m.trim()); return ' '; });
  s = s.replace(DOOR, (m) => { address.push(m.trim()); return ' '; });
  s = s.replace(STREET, (m, names: string) => {
    const words = names.trim().split(/\s+/);
    const from = words.map((w) => NOT_A_NAME.has(w.toLowerCase())).lastIndexOf(true);
    const name = words.slice(from + 1);
    if (!name.length) return m; // "on the main road": a place anyone could say, not an address
    const cut = m.slice(from < 0 ? 0 : m.toLowerCase().indexOf(name[0]!.toLowerCase()));
    address.push(cut.trim());
    return from < 0 ? ' ' : `${m.slice(0, m.length - cut.length)} `;
  });
  s = s.replace(/#/g, ' ').replace(/\s+([,.;!?])/g, '$1').replace(/([,;])(\s*[,;.])+/g, '$1').replace(/\s{2,}/g, ' ')
    .replace(/^[\s,.;:-]+|[\s,;:-]+$/g, '').replace(/[\s,]+(in|at|and|but|on|is|near)$/i, '').trim();
  return { text: s, address: address.length ? address.join(', ').slice(0, 160) : undefined, fair, hid: hid || address.length > 0 };
}

/** Sizes, amounts and times in their words that a shorter version of the job left out ("1/2 inch", "after 6 pm"). */
const FACT = /\b\d+(?:[./]\d+)?\s*(?:"|inch(?:es)?|mm|cm|ft|feet|sq ?ft|m|mtrs?|met(?:er|re)s?|l|ltrs?|lit(?:er|re)s?|kgs?|g|gms?|grams?|watts?|w|hp|tons?|amps?|pcs|pieces?|nos|packets?|rolls?|boxes|bags?|sheets?)(?![a-z])|\b(?:before|after|by|between|from) \d{1,2}(?:[:.]\d{2})?\s*(?:am|pm|mani|o'?clock)?(?:\s*(?:and|to|-)\s*\d{1,2}\s*(?:am|pm)?)?\b|\b(?:\d+(?:st|nd|rd|th)|ground|first|second|third|top) floor\b/gi;
export function keepFacts(short: string, said: string): string {
  const bare = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}./"]/gu, '');
  const missing = [...new Set((said.match(FACT) ?? []).map((x) => x.trim()))].filter((x) => !bare(short).includes(bare(x)));
  return missing.length ? `${short} (${missing.slice(0, 5).join(', ')})` : short;
}
