// Reads a free-text request into module (worker or shop item) + category + urgency + place.
// Works in English, Tanglish and Tamil. "2 metre PVC pipe venum" is an ITEM (hardware shop);
// "pipe leak, need plumber" is a JOB (plumber). When both fit equally, the person is asked.
// Today: keyword matching. When the Anthropic key is added, an AI reader replaces this behind the
// same interface (setUnderstander); it is deliberately not written until it can be tested.
import { findPlace, type Place } from './places.js';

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
  plumber: ['plumber', 'plumbing', 'pipe', 'pipes', 'leak', 'leaking', 'leakage', 'tap', 'drainage', 'drain', 'blockage',
    'sink', 'flush', 'toilet', 'tank', 'water tank', 'thanni', 'kuzhai', 'pipe odanchidchu', 'leak aaguthu',
    'motor', 'water motor', 'pump', 'motor pump', 'borewell', 'overflow', 'shower', 'wash basin', 'washbasin', 'commode',
    'மோட்டார்', 'பம்ப்', 'கழிப்பறை', 'தொட்டி',
    'பிளம்பர்', 'குழாய்', 'கசிவு', 'பைப்', 'தண்ணீர் கசி', 'கழிவுநீர்', 'அடைப்பு'],
  electrician: ['electrician', 'electrical work', 'electric', 'wiring', 'switch', 'switchboard', 'fan', 'light', 'lights', 'power',
    'current', 'short circuit', 'mcb', 'fuse', 'socket', 'inverter', 'current illa', 'light eriyala', 'fan odala',
    'geyser', 'water heater', 'heater', 'tubelight', 'tube light', 'doorbell', 'calling bell', 'eb', 'sparking', 'shock',
    'கீசர்', 'ஹீட்டர்', 'ஷாக்',
    'எலக்ட்ரீஷியன்', 'மின்சாரம்', 'கரண்ட்', 'சுவிட்ச்', 'மின்விசிறி', 'ஃபேன்', 'விளக்கு', 'வயரிங்', 'மின்'],
  ac: ['ac', 'a/c', 'air conditioner', 'aircon', 'air con', 'ac service', 'ac repair', 'cooling', 'gas filling', 'fridge', 'refrigerator', 'freezer', 'ஏசி', 'ஃப்ரிட்ஜ்', 'குளிர்சாதன'],
  carpenter: ['carpenter', 'carpentry', 'wood', 'wooden', 'door', 'furniture', 'cupboard', 'wardrobe', 'cot', 'bed', 'hinge',
    'shelf', 'kathavu', 'thachar', 'தச்சர்', 'கதவு', 'மரம்', 'அலமாரி', 'கட்டில்', 'மரச்சாமான்'],
  painter: ['painter', 'paint', 'painting', 'whitewash', 'wall colour', 'wall color', 'paint adikka', 'பெயிண்டர்', 'பெயிண்ட்', 'வண்ணம்', 'வர்ணம்'],
};

const SHOP_WORDS: Record<string, string[]> = {
  hardware: ['hardware', 'pvc', 'pipe', 'pipes', 'elbow', 'tee', 'valve', 'tap', 'screw', 'screws', 'nail', 'nails', 'bolt', 'nut',
    'cement', 'putty', 'brush', 'tape', 'hammer', 'drill bit', 'hinge', 'lock', 'padlock', 'glue', 'm-seal', 'mseal', 'sandpaper',
    'paint', 'primer', 'ஹார்டுவேர்', 'பைப்', 'ஸ்க்ரூ', 'ஆணி', 'சிமெண்ட்', 'பூட்டு', 'பசை'],
  electrical: ['bulb', 'led', 'led bulb', 'tube light', 'tubelight', 'switch', 'socket', 'wire', 'wires', 'cable', 'extension box',
    'extension', 'mcb', 'fuse', 'plug', 'holder', 'regulator', 'battery', 'batteries', 'பல்பு', 'வயர்', 'சுவிட்ச்', 'பிளக்', 'பேட்டரி'],
  stationery: ['pen', 'pens', 'pencil', 'notebook', 'note book', 'paper', 'a4', 'a4 sheet', 'xerox', 'printout', 'file', 'stapler',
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
  'burnt', 'burned', 'burning', 'trip', 'tripping', 'sparking', 'shock', 'blocked', 'not cooling', 'replace', 'fitting', 'aaguthu', 'pochu',
  'work', 'worker', 'plumber', 'electrician', 'carpenter', 'painter', 'mechanic', 'odala', 'eriyala', 'velai', 'ரிப்பேர்', 'பழுது',
  'சரி செய்', 'வேலை'];

const URGENCY_WORDS: Record<Urgency, string[]> = {
  now: ['urgent', 'urgently', 'emergency', 'now', 'right now', 'immediately', 'asap', 'quick', 'quickly', 'udane', 'udanae',
    'avasaram', 'seekiram', 'அவசரம்', 'உடனே', 'இப்போ', 'இப்போதே', 'சீக்கிரம்'],
  today: ['today', 'tonight', 'this evening', 'inniki', 'innaiku', 'indru', 'இன்று', 'இன்னைக்கு', 'இன்றைக்கு'],
  flexible: ['tomorrow', 'this week', 'weekend', 'any day', 'later', 'naalaiku', 'naalai', 'நாளை', 'நாளைக்கு', 'இந்த வாரம்'],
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

/** One line, at most 120 characters (it goes into alert messages and template parameters). */
export function oneLine(text: string, max = 300): string {
  const s = text.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  return [...s].length > max ? `${[...s].slice(0, max - 1).join('')}…` : s;
}

/** Clear winner among categories, or undefined (nothing, or a tie). */
function best(text: string, table: Record<string, string[]>): string | undefined {
  const s = Object.entries(table).map(([slug, w]) => ({ slug, n: hits(text, w) })).sort((a, b) => b.n - a.n);
  return s[0].n && s[0].n !== s[1].n ? s[0].slug : undefined;
}

export const keywordUnderstander: Understander = {
  async understand(text, only) {
    const urgency = (['now', 'today', 'flexible'] as Urgency[]).find((u) => hits(text, URGENCY_WORDS[u]) > 0);
    const common = { urgency, place: findPlace(text), description: oneLine(text) };
    const svc = only === 'shop' ? undefined : best(text, SERVICE_WORDS);
    const shop = only === 'service' ? undefined : best(text, SHOP_WORDS);
    const asService: Understanding | undefined = svc ? { module: 'service', categorySlug: svc, ...common } : undefined;
    const asShop: Understanding | undefined = shop ? { module: 'shop', categorySlug: shop, ...common } : undefined;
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

// Jobs we do not offer yet (appliances, cleaning...). Answered with a fixed line, no AI. Checked only when no
// trade or shop item was found, so "screw driver" or "drain cleaning" are not caught here.
const NOT_OFFERED: Array<[string, string[]]> = [
  ['washing machine repair', ['washing machine']],
  ['TV repair', ['tv', 'television', 'டிவி']],
  ['RO / water purifier service', ['ro', 'water purifier', 'purifier', 'aquaguard']],
  ['mixie and grinder repair', ['mixie', 'mixer grinder', 'grinder', 'wet grinder', 'மிக்ஸி']],
  ['microwave and oven repair', ['microwave', 'oven']],
  ['kitchen chimney service', ['chimney']],
  ['mobile and laptop repair', ['mobile repair', 'phone repair', 'mobile service', 'laptop', 'computer repair']],
  ['pest control', ['pest control', 'pest', 'termite', 'cockroach', 'rats', 'கரையான்']],
  ['house cleaning', ['house cleaning', 'deep cleaning', 'sofa cleaning', 'bathroom cleaning']],
  ['cooks and maids', ['cook', 'maid', 'servant', 'house keeping', 'housekeeping']],
];
/** What they asked for that we do not offer, in plain words, or undefined. */
export function notOffered(text: string): string | undefined {
  return NOT_OFFERED.find(([, w]) => hits(text, w) > 0)?.[0];
}
