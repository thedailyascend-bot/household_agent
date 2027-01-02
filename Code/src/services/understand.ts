// Reads a free-text request into module (worker or shop item) + category + urgency + place.
// Works in English, Tanglish and Tamil. "2 metre PVC pipe venum" is an ITEM (hardware shop);
// "pipe leak, need plumber" is a JOB (plumber). When both fit equally, the person is asked.
// Today: keyword matching. When the Anthropic key is added, an AI reader replaces this behind the
// same interface (setUnderstander); it is deliberately not written until it can be tested.
import { distance, findPlace, type Place } from './places.js';
import { wantedTime } from './when.js';

export type Urgency = 'now' | 'today' | 'flexible';
export type Module = 'service' | 'shop';

export interface Understanding {
  module: Module;
  categorySlug: string;
  urgency?: Urgency;          // undefined = not said
  place?: Place;
  description: string;        // one line, capped, for the alert
}

/** null = nothing recognised; ambiguous = could be a worker OR a shop item: ask. */
/** property: the AI read it as a property request (rent, buy, rent out, sell). */
export type ReadResult = Understanding | { ambiguous: Understanding[] } | { property: 'rent' | 'buy' | 'rent_out' | 'sell' } | null;

export interface Understander {
  /** only: restrict to one module (e.g. the person already chose "Find an item"). */
  /** who: the asker's contact ref, for the AI's per-person daily limit (never sent to the AI). */
  understand(text: string, only?: Module, who?: string): Promise<ReadResult>;
}

// Latin words match whole words only ("ac" must not match "back"); Tamil matches as substrings.
const SERVICE_WORDS: Record<string, string[]> = {
  plumber: ['no water', 'water not coming', 'water is not coming', 'water problem', 'water dripping', 'dripping', 'drip', 'seepage', 'choked', 'clogged', 'water supply',
    'plumber', 'plumbers', 'plumbing', 'pipe', 'pipes', 'leak', 'leaking', 'leakage', 'tap', 'drainage', 'drain', 'blockage',
    'sink', 'flush', 'toilet', 'tank', 'water tank', 'thanni', 'kuzhai', 'pipe odanchidchu', 'leak aaguthu',
    'motor', 'water motor', 'pump', 'motor pump', 'borewell', 'overflow', 'shower', 'wash basin', 'washbasin', 'commode',
    'மோட்டார்', 'பம்ப்', 'கழிப்பறை', 'தொட்டி',
    'பிளம்பர்', 'குழாய்', 'குழாயில்', 'குழாயில', 'தண்ணீர் வர', 'தண்ணி வர', 'கசிவு', 'பைப்', 'தண்ணீர் கசி', 'கழிவுநீர்', 'அடைப்பு'],
  electrician: ['plug point', 'plug points', 'switch board', 'no power', 'electric board', 'electrician', 'electricians', 'electrical work', 'electric', 'wiring', 'switch', 'switchboard', 'fan', 'light', 'lights', 'power',
    'current', 'short circuit', 'mcb', 'fuse', 'socket', 'inverter', 'current illa', 'light eriyala', 'fan odala',
    'geyser', 'water heater', 'heater', 'tubelight', 'tube light', 'doorbell', 'calling bell', 'eb', 'sparking', 'shock',
    'கீசர்', 'ஹீட்டர்', 'ஷாக்',
    'எலக்ட்ரீஷியன்', 'மின்சாரம்', 'கரண்ட்', 'சுவிட்ச்', 'மின்விசிறி', 'ஃபேன்', 'விளக்கு', 'வயரிங்', 'மின்'],
  ac: ['ac', 'a/c', 'air conditioner', 'aircon', 'air con', 'ac service', 'ac repair', 'cooling', 'gas filling', 'fridge', 'refrigerator', 'freezer', 'ஏசி', 'ஃப்ரிட்ஜ்', 'குளிர்சாதன'],
  carpenter: ['lock broken', 'lock repair', 'lock not working', 'window', 'carpenter', 'carpenters', 'carpentry', 'wood', 'wooden', 'door', 'furniture', 'cupboard', 'wardrobe', 'cot', 'bed', 'hinge',
    'shelf', 'kathavu', 'thachar', 'தச்சர்', 'கதவு', 'மரம்', 'அலமாரி', 'கட்டில்', 'மரச்சாமான்'],
  painter: ['painter', 'painters', 'paint', 'painting', 'whitewash', 'wall colour', 'wall color', 'paint adikka', 'பெயிண்டர்', 'பெயிண்ட்', 'வண்ணம்', 'வர்ணம்'],
};

const SHOP_WORDS: Record<string, string[]> = {
  hardware: ['hardware', 'pvc', 'pipe', 'pipes', 'elbow', 'tee', 'valve', 'tap', 'screw', 'screws', 'nail', 'nails', 'bolt', 'nut',
    'cement', 'putty', 'brush', 'tape', 'hammer', 'drill bit', 'hinge', 'lock', 'padlock', 'glue', 'm-seal', 'mseal', 'sandpaper',
    'paint', 'primer', 'ஹார்டுவேர்', 'பைப்', 'ஸ்க்ரூ', 'ஆணி', 'சிமெண்ட்', 'பூட்டு', 'பசை'],
  electrical: ['bulb', 'led', 'led bulb', 'tube light', 'tubelight', 'switch', 'socket', 'wire', 'wires', 'cable', 'extension box',
    'extension', 'mcb', 'fuse', 'plug', 'holder', 'regulator', 'battery', 'batteries', 'பல்பு', 'வயர்', 'சுவிட்ச்', 'பிளக்', 'பேட்டரி'],
  stationery: ['books', 'stationery', 'pen', 'pens', 'pencil', 'notebook', 'note book', 'paper', 'a4', 'a4 sheet', 'xerox', 'printout', 'file', 'stapler',
    'glue stick', 'chart', 'eraser', 'scale', 'ஸ்டேஷனரி', 'பேனா', 'பென்சில்', 'நோட்டு', 'பேப்பர்', 'காகிதம்'],
  medical: ['medicine', 'medicines', 'tablet', 'tablets', 'paracetamol', 'dolo', 'crocin', 'syrup', 'bandage', 'band-aid', 'plaster',
    'ointment', 'mask', 'masks', 'sanitizer', 'thermometer', 'pharmacy', 'chemist', 'மருந்து', 'மாத்திரை', 'கட்டு', 'மருந்தகம்'],
};

/** Words that say "I want to buy/get a thing". */
const BUY_WORDS = ['buy', 'purchase', 'have', 'in stock', 'stock', 'available', 'price', 'shop', 'store', 'venum', 'vendum', 'vaanganum',
  'kidaikuma', 'irukka', 'irukkaa', 'metre', 'meter', 'metres', 'meters', 'mtr', 'kg', 'packet', 'packets', 'piece', 'pieces', 'pcs',
  'litre', 'liter', 'box', 'roll', 'strip', 'வாங்க', 'கிடைக்குமா', 'இருக்கா', 'கடை', 'மீட்டர்', 'கிலோ'];
/** A number with a unit: "3 meter", "2.5m", "10 pcs", "1 kg", "5 litre", "2 rolls". */
const QUANTITY = /(^|[^a-z0-9])\d+(\.\d+)?\s*(m|mtr|mtrs|metres?|meters?|ft|feet|kg|kgs|g|grams?|l|ltr|litres?|liters?|pcs|pieces?|nos|packets?|boxe?s?|rolls?|bags?|sheets?)([^a-z0-9]|$)/i;
/** Words that say "I need someone to do work". */
const JOB_WORDS = ['repair', 'fix', 'fixing', 'leak', 'leaking', 'not working', 'broken', 'install', 'installation', 'service',
  'burnt', 'burned', 'burning', 'dripping', 'drip', 'overflow', 'overflowing', 'jammed', 'stuck', 'trip', 'tripping', 'sparking', 'shock', 'blocked', 'not cooling', 'replace', 'fitting', 'aaguthu', 'pochu',
  'work', 'worker', 'plumber', 'electrician', 'carpenter', 'painter', 'mechanic', 'odala', 'eriyala', 'velai', 'ரிப்பேர்', 'பழுது',
  'சரி செய்', 'வேலை'];

const URGENCY_WORDS: Record<Urgency, string[]> = {
  now: ['urgent', 'urgently', 'emergency', 'now', 'right now', 'immediately', 'asap', 'quick', 'quickly', 'udane', 'udanae',
    'avasaram', 'seekiram', 'அவசரம்', 'உடனே', 'இப்போ', 'இப்போதே', 'சீக்கிரம்'],
  today: ['today', 'tonight', 'this evening', 'inniki', 'innaiku', 'indru', 'இன்று', 'இன்னைக்கு', 'இன்றைக்கு'],
  flexible: ['any time', 'anytime', 'whenever', 'when he is free', 'when free', 'no hurry', 'not urgent', 'eppo venalum', 'eppa venalum', 'எப்போது வேண்டுமானாலும்', 'அவசரம் இல்லை', 'tomorrow', 'this week', 'weekend', 'any day', 'later', 'naalaiku', 'naalai', 'நாளை', 'நாளைக்கு', 'இந்த வாரம்'],
};

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isLatin = (w: string) => /^[a-z0-9 /.-]+$/.test(w);

function hits(text: string, words: string[]): number {
  const lower = text.toLowerCase();
  let n = 0;
  for (const w of words) {
    if (isLatin(w) ? new RegExp(`(^|[^a-z0-9])${escape(w)}([^a-z0-9]|$)`).test(lower) : lower.includes(w)) n++;
  }
  return n;
}

/** Do the words speak of this trade's work or this shop's items ("the tap", "fan")? */
export const mentionsWork = (text: string, module: Module, slug: string): boolean => hits(text, (module === 'shop' ? SHOP_WORDS : SERVICE_WORDS)[slug] ?? []) > 0;

/** How soon, from typed words; undefined if they do not say. "not urgent" is any day, not now. */
export function urgencyOf(text: string): Urgency | undefined {
  if (/\b(not urgent|no hurry|no rush)\b|அவசரம் இல்லை/i.test(text)) return 'flexible';
  const said = wantedTime(text); // "from morning", "not today" are not when they want it
  return (['now', 'today', 'flexible'] as Urgency[]).find((u) => hits(said, URGENCY_WORDS[u]) > 0);
}

/** One line, at most 120 characters (it goes into alert messages and template parameters). */
export function oneLine(text: string, max = 300): string {
  const s = text.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  return [...s].length > max ? `${[...s].slice(0, max - 1).join('')}…` : s;
}

// Trade names typed with a slip ("pulumber", "electrision", "carpentar") read as the trade.
const TRADES: Array<[string, number]> = [['plumber', 1], ['plumbing', 1], ['electrician', 2], ['carpenter', 2], ['painter', 1]];
const REAL_WORDS = /^(electrical|electricals|electricity|electronic|electronics|printer|printers|pointer|planter|plumbers|painters|painted)$/;
export function fixTrades(text: string): string {
  return text.replace(/[a-z]{6,}/gi, (w) => {
    const l = w.toLowerCase();
    return REAL_WORDS.test(l) ? w : TRADES.find(([t, max]) => l[0] === t[0] && l !== t && distance(l, t) <= max)?.[0] ?? w;
  });
}

/** Clear winner among categories, or undefined (nothing, or a tie). */
function best(text: string, table: Record<string, string[]>): string | undefined {
  // "AC water leaking", "AC switch": the machine they name decides, not the leak
  if (table === SERVICE_WORDS && /\b(ac|a\/c|air ?con\w*|fridge|refrigerator)\b(?! (point|socket|plug|box))|ஏசி|ஃப்ரிட்ஜ்/i.test(text) && !tradesIn(text).some((x) => x !== 'ac')) return 'ac';
  const s = Object.entries(table).map(([slug, w]) => ({ slug, n: hits(text, w) })).sort((a, b) => b.n - a.n);
  return s[0].n && s[0].n !== s[1].n ? s[0].slug : undefined;
}

const NOT_THIS = /\b(?:(?:i |we )?(?:do ?n[o']?t|don'?t|dont|no longer|no) (?:need|want)|no need(?: for| of)?|not|instead of|cancel)\s+(?:a |an |the |any )?(?:plumber|electrician|carpenter|painter|(?:ac )?mechanic)s?\b/gi;
const MYSELF = /\b(i|we)('ll| will| can| am going to)? (fix|do|repair|change|replace|install)\b.{0,20}\b(my ?self|our ?selves|on my own)\b|\bnaane\b|நானே/i;
const UNWANTED = /^\W*(?:(?:ok|sorry|no|now|sir|madam|thanks)\W+)*(?:i |we )?(?:do not|don'?t|dont|no longer) (?:need|want) (?:a |an |the |any )?(?:plumber|electrician|carpenter|painter|(?:ac )?mechanic)s?(?: (?:now|today|any ?more|sir|madam|thanks|thank you|please))*\W*$/i;
export const keywordUnderstander: Understander = {
  async understand(typed, only) {
    // for finding the trade; the person's own words are kept as the description. "Not a plumber, I need an electrician": only the second
    let text = fixTrades(typed);
    const wanted = text.replace(NOT_THIS, ' ');
    if (wanted !== text && best(wanted, SERVICE_WORDS)) text = wanted;
    else if (UNWANTED.test(text)) return null; // "i don't need a plumber" asks for nobody
    const urgency = urgencyOf(text);
    const common = { urgency, place: findPlace(text), description: oneLine(typed) };
    const svc = only === 'shop' ? undefined : best(text, SERVICE_WORDS);
    const shop = only === 'service' ? undefined : best(text, SHOP_WORDS);
    const asService: Understanding | undefined = svc ? { module: 'service', categorySlug: svc, ...common } : undefined;
    const asShop: Understanding | undefined = shop ? { module: 'shop', categorySlug: shop, ...common } : undefined;
    // "I will fix it myself, just need a new tap": the thing, not a worker
    if (only !== 'service' && svc && MYSELF.test(typed) && /\b(need|want|buy|get|venum|vendum)\b/i.test(typed)) return asShop ?? { module: 'shop', categorySlug: svc === 'electrician' || svc === 'ac' ? 'electrical' : 'hardware', ...common };
    if (asService && asShop) {
      // A measured amount ("3 meter", "2 kg", "10 pcs") is a strong sign of an item to buy: it counts once more.
      const buy = hits(text, BUY_WORDS) + (QUANTITY.test(text) ? 1 : 0), job = hits(text, JOB_WORDS);
      if (buy > job) return asShop;
      if (job > buy) return asService;
      return { ambiguous: [asService, asShop] };
    }
    return asService ?? asShop ?? null;
  },
};

let current: Understander = keywordUnderstander;
export const understander = () => current;
export function setUnderstander(u: Understander): void { current = u; }

// Services and items we do not offer yet. Named outright, they get a kind "not yet" at once: never a plumber for a
// washing machine, or a medical shop for a cake. Checked before the AI and again on what the AI picks.
const NOT_OFFERED: Array<[string, RegExp]> = [
  ['washing machine repair', /\bwashing ?machines?\b|வாஷிங் ?மெஷின்/],
  ['TV repair', /\b(tv|television)s?\b(?! (stand|unit|cabinet|table|shelf|showcase|point|cable|remote))|டிவி/],
  ['RO / water purifier service', /\b(ro (water|service|repair|purifier|filter|machine|not)|water purifiers?|purifiers?|aqua ?guard)\b|\bro\b(?=[^a-z]*$)/],
  ['mixie and grinder repair', /\b(mixie|mixi|mixer|wet grinder|grinder)\b|மிக்ஸி|கிரைண்டர்/],
  ['microwave and oven repair', /\b(microwave|oven)\b/],
  ['kitchen chimney service', /\bchimney\b/],
  ['mobile and laptop repair', /\b(mobile|phone|laptop|computer|pc|printer) ?(repair|service|screen|display|battery|not working|broken)\b|\blaptops?\b|\bcomputers?\b/],
  ['masons and building work', /\b(masons?|masonry|kothanar|kottanar|construction work|house construction|tiles? (work|laying|fixing)|civil work|plastering|compound wall)\b|கொத்தனார்/],
  ['welders', /\b(welders?|welding)\b|வெல்டிங்|வெல்டர்/],
  ['drivers and cabs', /(?<!screw )(?<!screw-)\b(drivers?|acting driver|cab|taxi|call taxi|auto ?rickshaw|share auto)\b|டிரைவர்/],
  ['bike and car repair', /\b((bike|scooter|scooty|two ?wheeler|motor ?cycle|car|cycle|tyre|auto) ?(repair|service|servicing|mechanic|puncture|puncher|wash|not starting|breakdown|battery)|puncture)\b|\b(repair|service|fix) (my |the )?(bike|scooter|scooty|car|motor ?cycle|cycle)\b|\b(bike|scooter|scooty|car)\b.{0,15}\b(not start\w*|broke ?down|repair|mechanic)\b/],
  ['CCTV and camera work', /\b(cctv|security camera|camera install\w*|cc camera)\b/],
  ['lift service', /\b(elevator|lift (is )?(not|repair|service|problem|stopped|mechanic|maintenance))\b/],
  ['borewell digging', /\b(bore ?well|bore) ?(digging|drilling|dig|drill|new|point)\b|\b(dig|drill|new) (a )?bore ?well\b/],
  ['tailors', /\b(tailors?|tailoring|stitching|blouse|alteration)\b|தையல்/],
  ['gardeners and tree cutting', /\b(gardeners?|gardening|lawn|tree cutting|cut (the |a |my )?(tree|grass)|trees? (cut|trim)\w*|grass cutting)\b|தோட்டக்காரர்/],
  ['house shifting', /\b(packers?( and| &)? movers?|house shifting|shifting (the |my )?house|tempo|mini truck)\b/],
  ['pest control', /\b(pest( control)?|termites?|cockroach(es)?|rats?|bed ?bugs?|snakes?)\b(?! poison)|கரையான்|பாம்பு/],
  ['house cleaning', /\b((house|home|deep|sofa|bathroom|toilet|floor|office|window|kitchen|full) cleaning( work| service)?|cleaning (work|lady|service|person|staff)|cleaners?)\b|வீடு சுத்தம்/],
  ['cooks and maids', /\b(maids?|servants?|house ?keeping|house ?keepers?|cooks? (needed|wanted|required|for|venum)|(send|lady|home|veg)( me)?( a)?( lady| good)? cooks?|lady cooks?|(need|want|looking for)( a| an| one| good)? cooks?|samayal ?kaar\w*|vela ?kaari|velakaari|nanny|baby ?sitters?)\b|வேலைக்காரி|சமையல்காரர்/],
  ['nurses and care at home', /\b(nurses?|home nurse|care ?takers?|physio\w*|patient care)\b/],
  ['tuition and teachers', /\b(tuitions?|tutors?|home teacher|teachers?|tution)\b/],
  ['beauty, salon and massage', /\b(beauty ?(parlou?r|service)|beautician|make ?up|mehendi|mehandi|massage|spa|barber|hair ?cut|salon)\b/],
  ['laundry and ironing', /\b(laundry|dry ?clean\w*|iron(ing)? (clothes|shop|man|person)|dhobi)\b/],
  ['photographers and event work', /\b(photographers?|videographers?|catering|caterers?|stage decoration|event (planner|decor\w*)|dj|function hall)\b/],
  ['food and cakes', /\b(biryani|biriyani|cakes?|pizza|burger|parotta|dosa|idli|tiffin|meals|sweets|snacks|ice ?cream|juice|tea|coffee)\b|பிரியாணி|கேக்/],
  ['groceries, milk and water cans', /\b(water ?cans?|can water|milk|rice(?! cooker)|vegetables?|tomato\w*|onions?|potato\w*|fruits?|eggs?|chicken|mutton|fish(?! ?tank)|atta|dal|grocer(y|ies)|maligai|provisions?)\b|பால்(?=\s|$)|அரிசி|மளிகை|தக்காளி|காய்கறி/],
  ['clothes and jewellery', /\b(sarees?|saris|a sari|(silk|cotton|new|pattu) sari|sari (shop|blouse|kadai)|dress(es)?|shirts?|churidars?|kurtis?|jeans|shoes?|chappals?|slippers?|jewell?er?y|gold (chain|ring)|clothes(?! ?(line|hanger|drying|rope|stand|hook)))\b|புடவை|சேலை/],
  ['alcohol and tobacco', /\b(beers?|wine|whisk(e)?y|brandy|rum|vodka|liquor|alcohol|cigarettes?|tobacco|gutk\w*|hans|beedi\w*|sarakku)\b|சாராயம்|சிகரெட்/],
  ['petrol and diesel', /\b(petrol|diesel|kerosene)\b|பெட்ரோல்/],
  ['gas cylinders', /\b(gas|lpg|indane|hp gas|bharat gas) ?(cylinder )?(booking|refill|delivery)\b|\b(new|book|need|want)( a)? (gas )?cylinder\b/],
  ['gas stove repair', /\b(gas )?stoves?\b|\bburners?\b|கேஸ் அடுப்பு/],
  ['internet and phone recharge', /\b(wi-?fi|broadband|internet|router|recharge|dth|sun direct)\b(?! ?(cable|wire))/],
  ['loans and insurance', /\b(loans?|insurance|credit card)\b/],
];
export const NOT_OFFERED_NAMES = new Set(NOT_OFFERED.map(([name]) => name));
/** Looking for a job or staff (the Jobs part), or for a place to live. */
const JOBS_OR_HOUSE = /\b(jobs?|velai|vacancy|salary|hire|hiring|staffs?|employees?|bhk|for rent|to let|lease)\b|வேலை தேடு/i;
/** One of our five trades, named outright ("washing machine tap leaking, need plumber"): that worker is found. */
const OUR_TRADE = /\b(pl[uo]mm?ber\w*|electrician|electrision|carpenter|carpentar|painter|ac (mechanic|repair|service))\b|பிளம்ப|எலக்ட்ரீ|தச்ச|பெயிண்ட/i;
/** The part around the machine is ours: its tap, hose, plug point or shelf. */
const OUR_PART = /\b(tap|pipe|hose|inlet|outlet|plug|socket|switch|point|wire|wiring|cable|bulb|screws?|stand|shelf|drain)\b/i;

/** What they asked for that we do not offer, in plain words, or undefined. */
export function notOffered(text: string): string | undefined {
  if (JOBS_OR_HOUSE.test(text)) return undefined;
  const t = text.toLowerCase();
  const hit = NOT_OFFERED.find(([, re]) => re.test(t));
  if (!hit || OUR_TRADE.test(text)) return undefined;
  return OUR_PART.test(t.replace(hit[1], ' ')) ? undefined : hit[0];
}

/** Two clear needs of different kinds in one message ("tap leaking need plumber, and also 2 led bulbs"), or undefined.
 *  "bulb fused, need electrician" is one: an item counts by itself only when they ask to get it. */
export async function splitNeeds(text: string): Promise<{ u: Understanding; part: string }[] | undefined> {
  if (/\b(tell me|what (does|is|the)|can i (read|see))\b/i.test(text) || JOBS_OR_HOUSE.test(text) || /\b(not(?! (work|cool|heat|clos|open|start|flush|drain|runn|com|turn|glow|on\b))|don'?t|dont|cancel|instead|or)\b|வேண்டாம்|அல்லது/i.test(text)) return undefined;
  const place = findPlace(text);
  const parts = text.split(/\s*[;\n]\s*|\s*,\s*(?:and |also )*|\s+(?:and also|and then|also|and|then|plus)\s+|\s*[&+]\s*|\s+(?:apparam|appuram|piragu|kooda)\s+|\s+(?:மற்றும்|அப்புறம்|பிறகு)\s+/i).map((p) => p.trim()).filter((p) => p.length > 2);
  const found: { u: Understanding; part: string }[] = [];
  for (const part of parts) {
    const u = await keywordUnderstander.understand(part);
    if (!u || 'ambiguous' in u || 'property' in u) { if (found.length && !u) found.at(-1)!.part += `, ${part}`; continue; }
    if (u.module === 'shop' && !hits(part, [...BUY_WORDS, 'need', 'want']) && !QUANTITY.test(part) && !/\b\d+\b/.test(part)) continue;
    const same = found.find((f) => f.u.module === u.module && f.u.categorySlug === u.categorySlug);
    if (same) same.part += `, ${part}`;
    else found.push({ u, part });
  }
  if (found.length < 2 || found.length > 3) return undefined;
  for (const f of found) f.u = { ...f.u, place: f.u.place ?? place };
  return found;
}

/** One of our five trades named as a word ("plumber", "electrician work"), or undefined. */
export const tradeIn = (text: string): string | undefined => tradesIn(text)[0];
/** All of them ("plumber and electrician"). */
export function tradesIn(text: string): string[] {
  const TRADES: Array<[string, RegExp]> = [['plumber', /\bpl[uo]mm?b\w*|பிளம்ப/i], ['electrician', /\belectric(ian|al work|ion)\w*|\belectrision\b|எலக்ட்ரீ/i], ['ac', /\b(ac|a\/c|air ?con\w*|fridge) ?(mechanic|technician|service|repair|work)\w*|ஏசி மெக்கானிக்/i],
    ['carpenter', /\bcarp[ea]nt\w*|\bthachar\b|தச்ச/i], ['painter', /\bpaint(er|ing)\b|பெயிண்ட/i]];
  return TRADES.filter(([, re]) => re.test(text)).map(([slug]) => slug);
}
