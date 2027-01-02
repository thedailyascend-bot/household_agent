// What a customer reads about a worker or shop: checked ID, stars and jobs, years of experience, what they are
// good at. Experience and "good at" are the member's own words (asked at joining, changed with MY PROFILE).
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { t, type Lang } from '../i18n.js';

const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
const TAMIL: Record<string, number> = { oru: 1, rendu: 2, moonu: 3, naalu: 4, anju: 5, aaru: 6, ezhu: 7, ettu: 8, onbathu: 9, pathu: 10 };
/** "8", "8 years", "since 2015", "fresher". undefined: not a number of years. */
export function readYears(text: string): number | undefined {
  if (/\b(fresher|no experience|none|nil|new|zero|illa|illai)\b|இல்லை|அனுபவம் இல்ல/i.test(text) && !/\d/.test(text)) return 0;
  const months = /\b(\d{1,2})\s*(?:months?|mths?|maasam|masam)\b|(\d{1,2})\s*மாத/i.exec(text); // "6 months" is not 6 years
  if (months && !/\b(years?|yrs?|varusham|varudam)\b|வருட|வருஷ|ஆண்டு/i.test(text)) return Math.floor(Number(months[1] ?? months[2]) / 12);
  if (!/\d/.test(text)) {
    const w = text.toLowerCase().match(/[a-z]+/g)?.find((x) => WORDS.includes(x) || TAMIL[x] !== undefined);
    if (w && text.split(/\s+/).length <= 6) return TAMIL[w] ?? WORDS.indexOf(w);
  }
  const since = /\b(19[6-9]\d|20\d\d)\b/.exec(text)?.[1];
  const n = since ? clock.now().getFullYear() - Number(since) : Number(text.match(/^\D{0,20}?(\d{1,2})(?!\d)/)?.[1] ?? NaN);
  return Number.isInteger(n) && n >= 0 && n <= 50 ? n : undefined;
}

const CONTACT = /(?:\+?\d[\s().-]*){7,}|\bhttps?:\/\/\S+|\bwww\.\S+|\S+@\S+/gi;
/** Claims only we may make, or nobody can prove. */
const CLAIM = /\b(police|verified|certified|guarantee[ds]?|government|govt|licen[cs]ed|no\.? ?1|best in)\b|போலீஸ்|அரசு/i;
/** The line "good at", made safe to show: no phone numbers or links. null: nothing left, or a claim we cannot show. */
export function cleanSkills(text: string): string | null {
  const s = text.replace(CONTACT, ' ').replace(/\s+/g, ' ').replace(/^[\s,.:;-]+|[\s,:;-]+$/g, '').slice(0, 120).trim();
  return s.length < 3 || CLAIM.test(s) ? null : s;
}

/** The lines under the badge, empty if they have told us nothing yet. categoryId: the work the customer asked
 *  for, when they do more than one: that work's own years and skills, and what else they do. */
export async function aboutLines(memberId: number, lang: Lang, categoryId?: number): Promise<string> {
  const db = await getDb();
  const m = (await db.query<{ role: string; experience_years: number | null; about: string | null }>(
    'select role, experience_years, about from members where id = $1', [memberId])).rows[0];
  if (!m) return '';
  const more = m.role !== 'worker' ? [] : (await db.query<{ category_id: number; name: string; experience_years: number | null; about: string | null; first: boolean }>(
    `select c.id as category_id, ${lang === 'ta' ? 'c.name_ta' : 'c.name_en'} as name, x.experience_years, x.about, false as first
     from member_trades x join categories c on c.id = x.category_id where x.member_id = $1 and x.status = 'verified'
     union all select c.id, ${lang === 'ta' ? 'c.name_ta' : 'c.name_en'}, null, null, true from members m join categories c on c.id = m.category_id where m.id = $1
     order by first desc, category_id`, [memberId])).rows;
  const asked = more.find((x) => !x.first && Number(x.category_id) === categoryId);
  if (asked) { m.experience_years = asked.experience_years; m.about = asked.about; }
  const others = more.filter((x) => (asked ? x !== asked : !x.first)).map((x) => x.name);
  const n = m.experience_years, shop = m.role === 'shop';
  return [n ? t(lang, shop ? 'card_exp_shop' : 'card_exp', { n }) : '', m.about ? t(lang, shop ? 'card_about_shop' : 'card_about', { about: m.about }) : '',
    others.length ? t(lang, 'card_also', { works: others.join(', ') }) : '']
    .filter(Boolean).join('\n');
}
