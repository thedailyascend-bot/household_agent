// Reads a typed property request without the AI ("need house for rent", "2bhk flat vaadagaiku Padi la 15k",
// "plot vaanganum Avadi", "I want to rent out my house"), so the chat can go straight to the right step.
// Free: plain word matching. Anything it is not sure about is left to the normal reader.
import { findPlace, type Place } from '../services/places.js';
import { parsePrice, type PType } from './listings.js';

export type PropertyWant = 'rent' | 'buy' | 'rent_out' | 'sell';

export interface PropertyRead {
  /** A change to the search whose results they are looking at (the AI read it so): the rest of it is kept. */
  change?: boolean;
  want: PropertyWant;
  ptype?: PType;
  bhk?: number;
  budget?: number;
  place?: Place;
}

const RENT = /\b(rent|rental|renting|lease|leasing|to[- ]?let|tolet|vaadagai\w*|vadagai\w*|vaadakai\w*|vadakai\w*)\b|வாடகை|லீஸ்|ஒத்தி/i;
const BUY = /\b(buy|buying|purchase|for sale|on sale|vaang\w*|vang\w*|kirayam)\b|வாங்க|கிரயம்|விற்பனைக்கு/i;
const RENT_OUT = /\b(rent out|renting out|let out|lease out|lease (?:my|our)|give (it |my \w+ )?(on|for) rent|tenant (wanted|needed)|vaadagaiku vida\w*|vadagaiku vida\w*|vaadagaiku vidu\w*)\b|வாடகைக்கு விட/i;
const SELL = /\b(sell|selling|sale of my|vikka\w*|vikkanum|virk\w*)\b|விற்க|விற்கணும்|விற்க வேண்டும்/i;
const MINE = /\b(my|our|en|enga|engaloda|ennoda)\b|என்|எங்கள்|எங்க/i;
/** "i have own house in padi, need to sell it": theirs, without "my" (seen live: taken as another search). */
const OWNS = /\b(i|we) (have|own|got|want to sell|need to sell|wish to sell|am selling|are selling)\b|\bown (house|flat|home|plot|land|property|villa|apartment)\b/i;
const NOUN = /\b(property|properties|house|houses|flat|flats|apartment|apartments|villa|plot|plots|land|site|veedu|veedu\w*|vidu|bhk|portion|office space|shop space|(?:shop|office) (?:for|on) (?:rent|lease|sale)|godown|warehouse|manai)\b|வீடு|வீட்டை|மனை|நிலம்|சொத்து|ஃப்ளாட்|ஃபிளாட்/i;
// "buy house paint", "house wiring": a job or an item, not property (unless rent or BHK is said)
const JOBBY = /\b(paint|painting|painter|wiring|wire|clean\w*|repair\w*|service|servicing|leak\w*|pipe|pipes|plumb\w*|electric\w*|switch|fan|ac|carpent\w*|door|window|tap|medicine|tablet)\b/i;
const RENT_ONLY_NOUN = /\b(home|room|rooms|pg|hostel)\b|அறை/i; // "room for rent" is property; "buy room freshener" is not

const TYPES: Array<[PType, RegExp]> = [
  ['flat', /\b(flat|flats|apartment|apartments|appartment|apt)\b|ஃப்ளாட்|ஃபிளாட்|அபார்ட்மெண்ட்/i],
  ['plot', /\b(plot|plots|land|site|manai|nilam)\b|மனை|நிலம்/i],
  ['commercial', /\b(commercial|office|shop space|shop (?:for|on) (?:rent|lease|sale)|godown|warehouse|showroom)\b|அலுவலக|குடோன்/i],
  ['house', /\b(house|houses|villa|independent|individual|veedu\w*|vidu|portion)\b|வீடு|வீட்டை/i],
];
const BHK = /\b([1-9])\s*(?:bhk|b\.h\.k|bed ?rooms?|bedroom)\b/i;
// "15k", "15,000", "under 20000", "budget 45 lakh", "1.2 cr", "₹12000"
const MONEY = /(?:₹|rs\.?\s*)?(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|l|lakh|lakhs|lac|lacs|cr|crore|crores)?\b/gi;

/** A property request, or null if the text is not clearly about property. */
export function readPropertyText(text: string): PropertyRead | null {
  const s = ` ${text.trim()} `;
  if (s.length > 400) return null;
  const rentOut = RENT_OUT.test(s);
  const sell = SELL.test(s) && (MINE.test(s) || OWNS.test(s));
  const rent = RENT.test(s);
  const buy = BUY.test(s);
  const noun = NOUN.test(s);
  const bhkHit = BHK.exec(s);
  const isProperty = (noun && (rent || buy || rentOut || sell)) || (rent && RENT_ONLY_NOUN.test(s)) || (!!bhkHit && (rent || buy || noun));
  if (!isProperty) return null;
  if (!rent && !rentOut && !bhkHit && JOBBY.test(s)) return null;

  // "2bhk house in Padi": neither rent nor buy is said. The budget tells (15k is a rent), else the chat asks.
  const said = budgetOf(s.replace(BHK, ' '));
  if (!rentOut && !sell && !rent && !buy && said === undefined) return null;
  const want: PropertyWant = rentOut ? 'rent_out' : sell ? 'sell' : rent || (!buy && said! < 200_000) ? 'rent' : 'buy';
  const ptype = TYPES.find(([, re]) => re.test(s))?.[0];
  const bhk = bhkHit ? Math.min(4, Number(bhkHit[1])) : undefined;
  return { want, ptype, bhk, budget: budgetOf(s.replace(BHK, ' ')), place: findPlace(text) };
}

/** Numbers that are a size, a deposit or a phone number, not the rent or price: "1000 sqft", "advance 50000". */
const NOT_PRICE = /\d[\d,]*(?:\.\d+)?\s*(?:sq\.?\s*(?:ft|feet|foot|m|yards?)|sqft|sft|square\s*(?:feet|foot|ft)|cents?|grounds?|acres?|feet|ft)\b|\b(?:advance|deposit)\b\W*(?:(?:is|of|rs|amount)\W*)*\d[\d,]*(?:\.\d+)?\s*(?:k|lakhs?|lacs?|l)?\b|\d[\d,]*(?:\.\d+)?\s*(?:k|lakhs?|lacs?|l)?\s*(?:as\s+)?(?:advance|deposit)\b(?!\W*(?:(?:is|of|rs|amount)\W*)*\d)|\b\d{10}\b/gi;
/** A price in the text: one with a unit (15k, 45 lakh), a ₹/Rs sign, or a plain number of 1000 or more. */
function budgetOf(s: string): number | undefined {
  for (const m of s.replace(NOT_PRICE, ' ').matchAll(MONEY)) {
    const raw = m[0].trim();
    const plain = Number(m[1].replace(/,/g, ''));
    if (!m[2] && !/₹|rs/i.test(raw) && !(plain >= 1000)) continue;
    if (!m[2] && /^6\d{5}$/.test(m[1])) continue; // a Chennai PIN code, not a price
    const v = parsePrice(raw);
    if (v) return v;
  }
  return undefined;
}

/** What a follow-up changes in the last search ("same house around Chennai", "2bhk instead", "cheaper ones",
 *  "show in Padi", "under 15k"). Plain words, no AI. */
export interface SearchChange {
  place?: Place; anywhere?: boolean; bhk?: number; budget?: number; ptype?: PType; purpose?: 'rent' | 'sale';
  cheaper?: boolean; bigger?: boolean; smaller?: boolean; anyBudget?: boolean;
}
const ANYWHERE = /\b(chennai|madras|any ?where|any area|any place|all areas|all over|whole city|full city|nearby areas|near ?by areas|other areas|surrounding areas|around (here|me|the city))\b|சென்னை|எங்கேயும்/i;
const CHEAPER = /\b(cheaper|cheap|low(er)? (price|rent|budget|cost)|less (price|rent|costly|expensive)|budget friendly|affordable|kammi|korachu|kuraivana)\b|குறைந்த விலை|மலிவான/i;
const BIGGER = /\b(bigger|larger|more (rooms|bedrooms|space)|spacious)\b|பெரிய/i;
const SMALLER = /\b(smaller|less rooms|fewer rooms|compact)\b|சின்ன/i;
const ANY_BUDGET = /\b(any (budget|price|rent)|no budget|no limit|without budget|any amount)\b/i;
export function readSearchChange(text: string): SearchChange {
  const s = ` ${text.trim()} `;
  const c: SearchChange = {};
  if (ANYWHERE.test(s)) c.anywhere = true;
  else { const p = findPlace(text); if (p) c.place = p; }
  const bhk = BHK.exec(s);
  if (bhk) c.bhk = Math.min(4, Number(bhk[1]));
  const t = TYPES.find(([, re]) => re.test(s))?.[0];
  if (t) c.ptype = t;
  if (RENT.test(s) && !RENT_OUT.test(s)) c.purpose = 'rent'; else if (BUY.test(s)) c.purpose = 'sale';
  if (ANY_BUDGET.test(s)) c.anyBudget = true;
  else { const b = budgetOf(s.replace(BHK, ' ')); if (b) c.budget = b; }
  if (CHEAPER.test(s)) c.cheaper = true;
  if (BIGGER.test(s)) c.bigger = true;
  if (SMALLER.test(s)) c.smaller = true;
  return c;
}
export const changesSomething = (c: SearchChange) => Object.keys(c).length > 0;
