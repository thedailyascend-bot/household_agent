// Reads a wanted time from plain words, without the AI: "tomorrow 10am", "today 5 pm", "sunday morning",
// "day after tomorrow evening", "4:30 pm", "naalai kaalai", "நாளை மாலை". India time. The label is a fixed
// date ("Tue 16 Dec, 10:00 am"), so it stays right when read later ("tomorrow" would not).
import { clock } from '../clock.js';

const IST = 5.5 * 3600_000;
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const SHORT = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const PARTS: Array<[RegExp, number, string]> = [
  [/\b(morning|kaalai|kalai|kaalaila)\b|காலை/, 10, 'morning'],
  [/\b(afternoon|noon|madhiyam|mathiyam)\b|மதியம்/, 14, 'afternoon'],
  [/\b(evening|maalai|malai|saayangalam|sayangalam)\b|மாலை/, 18, 'evening'],
  [/\b(night|raathiri|rathiri|iravu)\b|இரவு/, 20, 'night'],
];

export interface When { at: Date; label: string }

/** A wanted time in the text, or undefined if it names none. */
export function readWhen(text: string, now = clock.now()): When | undefined {
  const t = ` ${text.toLowerCase()} `;
  const local = new Date(now.getTime() + IST); // "IST clock" in UTC fields
  let dayOffset: number | undefined;
  if (/\bday after (tomorrow|tmrw)\b|\bnaalai marunaal\b|நாளை மறுநாள்/.test(t)) dayOffset = 2;
  else if (/\b(tomorrow|tmrw|tmr|tomo|naalai|nalai|naalaiku|nalaiku|nalaikku)\b|நாளை/.test(t)) dayOffset = 1;
  else if (/\b(today|tonight|inniku|innaiku|indru|inru)\b|இன்று/.test(t)) dayOffset = 0;
  else {
    const i = DAYS.findIndex((d, k) => new RegExp(`\\b(${d}|${SHORT[k]})\\b`).test(t));
    if (i >= 0) dayOffset = ((i - local.getUTCDay() + 7) % 7) || 7; // next such day, never today
  }

  let hour: number | undefined, minute = 0, part: string | undefined;
  const clockTime = t.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)\b/) ?? t.match(/\b(?:at|by|around)\s+(\d{1,2})(?:[:.](\d{2}))?\b(?!\s*(?:km|m\b|meter|metre|kg|bhk|pcs))/);
  if (clockTime) {
    hour = Number(clockTime[1]);
    minute = clockTime[2] ? Number(clockTime[2]) : 0;
    const ap = clockTime[3]?.replace(/\./g, '');
    if (hour > 23 || minute > 59) hour = undefined;
    else if (ap === 'pm' && hour < 12) hour += 12;
    else if (ap === 'am' && hour === 12) hour = 0;
    else if (!ap && hour >= 1 && hour <= 7) hour += 12; // "at 4" means 4 pm for home visits
  }
  for (const [re, h, name] of PARTS) if (re.test(t)) { part = name; if (hour === undefined) hour = h; break; }
  if (/\btonight\b/.test(t) && hour === undefined) { hour = 20; part = 'night'; }
  if (dayOffset === undefined && hour === undefined) return undefined;

  const at = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + (dayOffset ?? 0), hour ?? 10, minute) - IST);
  if (dayOffset === undefined && at.getTime() <= now.getTime()) at.setTime(at.getTime() + 86400_000); // "5 pm", already past: tomorrow
  if (at.getTime() <= now.getTime()) return undefined; // a time today that has passed
  const l = new Date(at.getTime() + IST);
  const day = `${SHORT[l.getUTCDay()]![0]!.toUpperCase()}${SHORT[l.getUTCDay()]!.slice(1)} ${l.getUTCDate()} ${MONTHS[l.getUTCMonth()]}`;
  const h12 = l.getUTCHours() % 12 || 12;
  const time = clockTime && hour !== undefined ? `${h12}:${String(l.getUTCMinutes()).padStart(2, '0')} ${l.getUTCHours() < 12 ? 'am' : 'pm'}` : part ?? `${h12}:00 ${l.getUTCHours() < 12 ? 'am' : 'pm'}`;
  return { at, label: `${day}, ${time}` };
}

/** A time more exact than "today" ("today 5 pm", "tomorrow", "sunday evening"); a bare "today" is the urgency, not a time. */
export function specificWhen(text: string, now = clock.now()): When | undefined {
  return readWhen(text.toLowerCase().replace(/\b(today|inniku|innaiku|indru|inru)\b|இன்று/g, ' '), now);
}
