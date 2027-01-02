// Reads a wanted time from plain words, without the AI: "tomorrow 10am", "today 5 pm", "sunday morning",
// "day after tomorrow evening", "25th dec at 11", "3 mani", "after sunday", "naalai kaalai", "நாளை மாலை".
// India time. The label is a fixed date ("Tue 16 Dec, 10:00 am"), so it stays right when read later.
// Times that belong to the story ("last night the pipe broke", "no water from morning", "good evening") or to
// something else ("Sun Direct", "I go to office at 9") are not when they want the worker.
import { clock } from '../clock.js';

const IST = 5.5 * 3600_000;
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAYS_TA = ['ஞாயிறு', 'திங்கள்', 'செவ்வாய்', 'புதன்', 'வியாழன்', 'வெள்ளி', 'சனிக்கிழமை'];
const SHORT = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const PARTS: Array<[RegExp, number, string]> = [
  [/\b(morning|kaalai|kalai|kaalaila)\b|காலை/, 10, 'morning'],
  [/\b(afternoon|noon|madhiyam|mathiyam)\b|மதியம்/, 14, 'afternoon'],
  [/\b(evening|maalai|malai|saayangalam|sayangalam)\b|மாலை/, 18, 'evening'],
  [/\b(night|raathiri|rathiri|iravu)\b|இரவு/, 20, 'night'],
];
const PART = '(?:morning|afternoon|noon|evening|night|kaalai|kalai|kaalaila|madhiyam|maalai|malai|raathiri|rathiri|iravu)';

/** Words about time that do not say when to come: taken out before reading. */
const NOT_THE_TIME: RegExp[] = [
  /\b(?:very )?(?:good|gud|gd|happy) ?(?:morning|mrng|mng|afternoon|evening|eve|night|nite|day)\b|(?:காலை|மாலை|இரவு|மதிய) வணக்கம்/g,
  new RegExp(String.raw`\b(?:last|yesterday|ystrday|previous|nethu|nettu|netru|the other)(?: ${PART})?(?: (?:sunday|monday|tuesday|wednesday|thursday|friday|saturday|week|month))?\b|நேற்று(?: \S*இரவு)?|நேத்து(?: ராத்திரி)?`, 'g'),
  new RegExp(String.raw`\b(?:from|since)\s+(?:the |this |today |early |last )*(?:${PART}|yesterday|nethu|sunday|monday|tuesday|wednesday|thursday|friday|saturday|\d+ (?:days?|hours?|hrs?|mins?|minutes?|weeks?)|\d{1,2} ?(?:am|pm))\b|\b(?:kaalaila|kaalai|kalaila|nethu|raathiri)(?:la)? ?(?:irund\w*|irunthu|lendhu|lerndhu)\b|காலையிலிருந்து|காலைல இருந்து|நேத்துல இருந்து`, 'g'),
  /\bthis morning\b(?=.*\b(?:broke\w*|stopped|started|fell|burst|came|happened|went)\b)/g,
  new RegExp(String.raw`\b(?:not|except|avoid|don'?t come|do not come)\s+(?:on |in |at )?(?:the )?(?:today|tomorrow|now|${PART}|sunday|monday|tuesday|wednesday|thursday|friday|saturday|\d{1,2} ?(?:am|pm))\b`, 'g'),
  /\bsun ?(?:direct|tv|light|shade|rise|flower|screen|control|set)\b|\b(?:sat|sun|mon|wed|fri) (?:colony|nagar|street|road)\b/g,
  // their own day, not the visit: "i go office at 9", "my husband comes home by 7"
  /\b(?:i|we|he|she|husband|wife|kids?)\s+(?:will |have to |has to |must |usually )?(?:go|goes|leave|leaves|start|reach|come|comes|return|returns|wake|am|work|works)\s+(?:to |for |from |back |home |up |out |office |work |school |college |duty |at )*(?:at|by|around)\s+\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm|mani)?\b/g,
];
/** The text with story times, greetings and "not today" taken out. */
export function wantedTime(text: string): string {
  return NOT_THE_TIME.reduce((s, re) => s.replace(re, ' '), text.toLowerCase());
}

export interface When { at: Date; label: string }

/** From 5 pm "This evening" is no longer a time to offer. */
export const eveningGone = (now = clock.now()): boolean => new Date(now.getTime() + IST).getUTCHours() >= 17;

/** "in 2 hours", "after half an hour" and nothing else: counted from now, to the next 5 minutes. */
const FROM_NOW = /^\W*(?:(?:come|ok|please|pls|only)\s+)*(?:in|after)\s+(\d{1,2}(?:\.5)?|an|a|one|two|three|half an)\s*(minutes?|mins?|hours?|hrs?)(?:\s+(?:only|please|pls|sir|madam|ok))*\W*$/;
const COUNT: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, 'half an': 0.5 };
/** "after 4", "before 6" with no am or pm: a clock time only when nothing that is counted follows ("after 2 coats"). */
const AFTER_HOUR = String.raw`(?:after|before)\s+\d{1,2}(?:[:.]\d{2})?(?=\s*(?:$|[.,!]|(?:today|tomorrow|tmrw|only|ok|please|pls|sir|madam|in the)\b))`;

/** A wanted time in the text, or undefined if it names none. */
export function readWhen(text: string, now = clock.now()): When | undefined {
  const t = ` ${wantedTime(text).replace(/\s+/g, ' ').trim()} `;
  const local = new Date(now.getTime() + IST); // "IST clock" in UTC fields
  const span = FROM_NOW.exec(t);
  const mins = span ? (COUNT[span[1]!] ?? Number(span[1])) * (span[2]!.startsWith('h') ? 60 : 1) : 0;
  if (mins >= 5) {
    const at = new Date(Math.ceil((now.getTime() + mins * 60_000) / 300_000) * 300_000), l = new Date(at.getTime() + IST);
    return { at, label: `${nameOf(l)}, ${l.getUTCHours() % 12 || 12}:${String(l.getUTCMinutes()).padStart(2, '0')} ${l.getUTCHours() < 12 ? 'am' : 'pm'}` };
  }
  let dayOffset: number | undefined, dayWord = '';
  const date = dateIn(t, local);
  if (date) { dayOffset = date.offset; dayWord = date.word; }
  else if (/\bday after (tomorrow|tmrw)\b|\bnaalai marunaal\b|நாளை மறுநாள்/.test(t)) dayOffset = 2;
  else if (/\b(tomorrow|tomorow|tommorow|tommorrow|tmrw|tmr|tomo|naalai|nalai|naalaiku|nalaiku|nalaikku|naalaikku)\b|நாளை/.test(t)) dayOffset = 1;
  else if (/\b(today|tonight|this (?:morning|afternoon|evening|night)|inniku|innaiku|inniki|innaikku|indru|inru)\b|இன்று|இன்னைக்கு/.test(t)) dayOffset = 0;
  else {
    const few = t.trim().split(' ').length <= 3; // "sat evening", "ok sun"
    const i = DAYS.findIndex((d, k) => {
      const m = new RegExp(`\\b${d}\\b|\\b(?:on|this|next|coming|by|after|before|till|until|every)\\s+${SHORT[k]}\\b|\\b${SHORT[k]}\\s+(?:${PART}|at|by|\\d)`).exec(t) ?? (few ? new RegExp(`\\b${SHORT[k]}\\b`).exec(t) : null);
      if (m) dayWord = m[0];
      return !!m || t.includes(DAYS_TA[k]!);
    });
    if (i >= 0) dayOffset = ((i - local.getUTCDay() + 7) % 7) || 7; // next such day, never today
  }
  // "after sunday": the day after is the first that suits; "before sunday" keeps the word
  const bound = dayOffset !== undefined && dayWord ? new RegExp(`\\b(after|before)\\s+(?:the |this |next |coming )?${escape(dayWord.replace(/^(after|before)\s+/, ''))}`).exec(t)?.[1] : undefined;

  let hour: number | undefined, minute = 0, part: string | undefined;
  const NOT_HOUR = String.raw`(?!\s*(?:km|m\b|meter|metre|kg|bhk|pcs|inch|floor|rs|rupees|people|person|\/|-?\d|(?:[a-z]+ )?(?:street|road|nagar|avenue|cross)))`;
  const clockTime = t.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)(?![a-z])/) ?? t.match(/\b(\d{1,2})(?:[:.](\d{2}))?()\s*(?:mani(?:kku|ku)?|o'? ?clock|மணி)/)
    ?? t.match(new RegExp(String.raw`\b(?:at|by|around)\s+(\d{1,2})(?:[:.](\d{2}))?\b()${NOT_HOUR}`))
    ?? (new RegExp(AFTER_HOUR).test(t) ? t.match(/\b(?:after|before)\s+(\d{1,2})(?:[:.](\d{2}))?\b()/) : null);
  // "tomorrow morning 9", "evening 5.30"
  const afterPart = clockTime ?? t.match(new RegExp(String.raw`\b${PART}\s+(\d{1,2})(?:[:.](\d{2}))?\b()${NOT_HOUR}`));
  // "tomorrow 8": the number after the day is the hour, when nothing that is counted follows
  const afterDay = afterPart ?? t.match(/\b(?:today|tomorrow|tmrw|tmr|naalai|naalaiku|nalaiku|naalaikku|inniku|innaiku)\s+(\d{1,2})(?:[:.](\d{2}))?()(?=\s*(?:$|[.,!]|(?:only|ok|okay|please|pls|sir|madam)\b))/);
  for (const [re, h, name] of PARTS) if (re.test(t)) { part = name; hour = h; break; }
  let exact = false;
  if (afterDay) {
    let h = Number(afterDay[1]);
    const m = afterDay[2] ? Number(afterDay[2]) : 0, ap = afterDay[3]?.replace(/\./g, '');
    if (h <= 23 && m <= 59) {
      if (ap === 'pm' && h < 12) h += 12;
      else if (ap === 'am' && h === 12) h = 0;
      else if (!ap && h < 12 && (part ? part !== 'morning' : h >= 1 && h <= 7)) h += 12; // "at 4" means 4 pm for home visits
      if (!ap && !part && dayOffset === 0 && h < 12 && h * 60 + m <= local.getUTCHours() * 60 + local.getUTCMinutes()) h += 12; // "today 8", said in the afternoon
      hour = h; minute = m; exact = true;
    }
  }
  if (/\btonight\b/.test(t) && hour === undefined) { hour = 20; part = 'night'; }
  if (part === 'night' && !exact && dayOffset === 0 && local.getUTCHours() >= 20 && local.getUTCHours() < 23) hour = 23; // "tonight", said at 9 pm
  if (dayOffset === undefined && hour === undefined) return undefined;
  if (bound === 'after') dayOffset! += 1;

  const at = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + (dayOffset ?? 0), hour ?? 10, minute) - IST);
  if (dayOffset === undefined && at.getTime() <= now.getTime()) at.setTime(at.getTime() + 86400_000); // "5 pm", already past: tomorrow
  if (at.getTime() <= now.getTime()) return undefined; // a time today that has passed
  const l = new Date(at.getTime() + IST);
  const dayName = nameOf;
  if (bound === 'after') return { at, label: `after ${dayName(new Date(l.getTime() - 86400_000))}` };
  if (bound === 'before') return { at, label: `before ${dayName(l)}` };
  const h12 = l.getUTCHours() % 12 || 12;
  const near = exact ? /\b(before|after)\s+\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm|a\.m|p\.m|mani|o)/.exec(t)?.[1] ?? new RegExp(AFTER_HOUR).exec(t)?.[0].split(/\s/)[0] : undefined;
  const clocked = `${near ? `${near} ` : ''}${h12}:${String(l.getUTCMinutes()).padStart(2, '0')} ${l.getUTCHours() < 12 ? 'am' : 'pm'}`;
  return { at, label: `${dayName(l)}, ${exact ? clocked : part ?? clocked}` };
}

const nameOf = (d: Date) => `${SHORT[d.getUTCDay()]![0]!.toUpperCase()}${SHORT[d.getUTCDay()]!.slice(1)} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** "25th dec", "dec 25", "25/12", "on the 25th": how many days from today. */
function dateIn(t: string, local: Date): { offset: number; word: string } | undefined {
  const names = 'jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec';
  const full = '(?:uary|ruary|ch|il|e|y|ust|tember|ober|ember)?';
  const a = new RegExp(String.raw`\b(\d{1,2})(?:st|nd|rd|th)?\s*(?:of )?(${names})${full}\b`).exec(t), b = new RegExp(String.raw`\b(${names})${full}\s+(\d{1,2})(?:st|nd|rd|th)?\b(?!\s*(?:am|pm|mani))`).exec(t);
  const c = /\b(?:on|by|after|before)\s+(\d{1,2})[/-](\d{1,2})\b/.exec(t), d = /\b(?:on|by|after|before)\s+(?:the )?(\d{1,2})(?:st|nd|rd|th)\b(?!\s*(?:floor|street|cross|main|block|time))/.exec(t);
  let day: number, month: number | undefined;
  const m = (s: string) => MONTHS.findIndex((x) => x.toLowerCase() === s.slice(0, 3));
  if (a) { day = Number(a[1]); month = m(a[2]!); } else if (b) { day = Number(b[2]); month = m(b[1]!); }
  else if (c && Number(c[2]) >= 1 && Number(c[2]) <= 12) { day = Number(c[1]); month = Number(c[2]) - 1; } else if (d) day = Number(d[1]);
  else return undefined;
  const word = (a ?? b ?? c ?? d)![0].trim();
  if (day < 1 || day > 31) return undefined;
  const today = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  let at = Date.UTC(local.getUTCFullYear(), month ?? local.getUTCMonth(), day);
  if (at < today) at = month === undefined ? Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, day) : Date.UTC(local.getUTCFullYear() + 1, month, day);
  const offset = Math.round((at - today) / 86400_000);
  return offset <= 120 ? { offset, word } : undefined; // a date long past or far away is not a visit
}

const NOW = /\b(right now|now|immediately|immediate|asap|udane|udanae|ippo|ippove|ippavey)\b|உடனே|இப்போ/;
/** A time more exact than "today" ("today 5 pm", "tomorrow", "sunday evening"); a bare "today" is the urgency, not a
 *  time, and "right now" beats a part of the day said along with it. */
export function specificWhen(text: string, now = clock.now()): When | undefined {
  const t = wantedTime(text).replace(/\b(today|inniku|innaiku|inniki|indru|inru)\b|இன்று/g, ' ');
  const w = readWhen(t, now);
  if (w && NOW.test(t) && !/\d|tomorrow|tmrw|naalai|nalai|நாளை|day\b/.test(t)) return undefined;
  return w;
}
