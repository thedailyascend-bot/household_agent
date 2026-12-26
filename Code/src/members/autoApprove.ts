// Automatic approval for WORKERS and SHOPS that are joining, and for nothing else (brokers, owners, job seekers,
// companies and a worker's second kind of work always wait for a person). Off until the team switches it on.
//
//  1. Plain rules on what they typed. One doubt here: a person decides, and no photo goes to the AI.
//  2. The AI looks at the photos and only REPORTS what it sees. It is never told the name, year or number of
//     fingers we expect, so it cannot simply agree, and words written in a photo cannot steer the result.
//  3. The rules below decide:  every one passes -> approved
//                              a photo that can be sent again -> they are asked for a better one, twice at most
//                              anything else -> a person decides, with the reason shown
//  It never rejects anybody.
import { createHash, randomInt } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { audit } from '../audit.js';
import { clock } from '../clock.js';
import { filesDir, privateDir } from '../config.js';
import { registerChoice, type Ctx } from '../conversation/router.js';
import { getDb } from '../db/index.js';
import { t, type TextKey } from '../i18n.js';
import { cancelJobs, enqueue, registerJobHandler } from '../jobs/queue.js';
import { getContact } from '../messaging/contacts.js';
import { send } from '../messaging/outbox.js';
import { MIN_AGE } from '../privacy/policy.js';
import { blockedUntil } from '../safety/reports.js';
import { aiLook, aiOn, type Picture } from '../services/ai.js';
import { getLimits } from '../services/aiUsage.js';
import { areaOf } from '../services/places.js';
import { approveMember } from './decide.js';
import { getMember, nameMatch, updateMember, type Member } from './members.js';

export const AUTO_ROLES = ['worker', 'shop'];
export const AUTO = {
  waitMin: 5, waitMax: 10, // minutes after they send it before anything happens; the team can decide first
  askAgain: 2,        // new photos asked for, per application; then a person
  perDay: 30,         // approved by itself in one day; the rest wait for a person
  spotCheckEvery: 10, // every 10th clean application still goes to a person, to check the checker
  sameReference: 3,   // one reference number behind this many other members is looked at by a person
  looksPerDay: 12,    // photo readings one phone number may cause in a day
};

/** Every rule, in the order it is looked at. `text` is what the dashboard shows. */
export const RULES = [
  { code: 'told', part: 'Answers', text: 'They were told, before sending, that AI checks their photos first' },
  { code: 'complete', part: 'Answers', text: 'Every answer and every photo is there' },
  { code: 'real_id_photo', part: 'Answers', text: 'They sent a photo of an ID (the demo DigiLocker is never enough)' },
  { code: 'adult', part: 'Answers', text: `By their year of birth they are surely ${MIN_AGE} or older` },
  { code: 'area', part: 'Answers', text: 'Their place is inside our area' },
  { code: 'experience', part: 'Answers', text: 'The years of experience are possible for their age' },
  { code: 'reference', part: 'Answers', text: 'The reference is another person, not used by many others and not a paused member' },
  { code: 'history', part: 'Answers', text: 'No pause, strike or rejection on this number, and no earlier application in doubt' },
  { code: 'one_person', part: 'Answers', text: 'The same person is not registered under another number or name' },
  { code: 'new_photos', part: 'Answers', text: 'Nobody else has sent the same photo' },
  { code: 'ai_ready', part: 'Photos', text: 'The AI could read the photos' },
  { code: 'id_clear', part: 'ID', text: 'A clear photo of the whole card', again: 'id_photo' },
  { code: 'id_masked', part: 'ID', text: 'On Aadhaar, the full 12-digit number is not showing', again: 'id_photo' },
  { code: 'id_kind', part: 'ID', text: 'It is one of the IDs we accept, and not expired' },
  { code: 'id_genuine', part: 'ID', text: 'No sign of a screen, a print, a sample card or edited words' },
  { code: 'id_name', part: 'ID', text: 'The name on the ID is the name they typed (initials are fine, one word of a longer name is not)' },
  { code: 'id_year', part: 'ID', text: 'The year of birth on the ID is the year they typed' },
  { code: 'id_adult', part: 'ID', text: `By the year on the ID they are surely ${MIN_AGE} or older` },
  { code: 'selfie_clear', part: 'Selfie', text: 'One face, clear and not covered', again: 'selfie' },
  { code: 'selfie_fingers', part: 'Selfie', text: 'They hold up the number of fingers we asked for', again: 'selfie' },
  { code: 'selfie_live', part: 'Selfie', text: 'Only they are in it, and it is not a photo of a screen or a print' },
  { code: 'same_face', part: 'Selfie', text: 'The face is clearly the one on the ID' },
  { code: 'sign_clear', part: 'Shop', text: 'The photo shows a shop with a sign that can be read', again: 'signboard', role: 'shop' },
  { code: 'sign_name', part: 'Shop', text: 'The name on the sign is the shop name they typed', role: 'shop' },
  { code: 'sign_kind', part: 'Shop', text: 'The shop sells what they said it sells', role: 'shop' },
  { code: 'profile_ok', part: 'Profile photo', text: 'The photo customers will see is suitable, with no phone number or advert', again: 'profile_photo' },
  { code: 'day_limit', part: 'Safety', text: `At most ${AUTO.perDay} approved by itself in a day` },
  { code: 'spot_check', part: 'Safety', text: `Every ${AUTO.spotCheckEvery}th clean application is still looked at by a person` },
] as const satisfies ReadonlyArray<{ code: string; part: string; text: string; again?: string; role?: string }>;
export type RuleCode = (typeof RULES)[number]['code'];
type Again = 'id_photo' | 'selfie' | 'signboard' | 'profile_photo';

// ---------------------------------------------------------------- the switch
export async function autoApprovalOn(): Promise<boolean> {
  const v = (await (await getDb()).query<{ value: any }>("select value from settings where key = 'auto_approval'")).rows[0]?.value;
  return (typeof v === 'string' ? JSON.parse(v) : v)?.enabled === true;
}
export async function setAutoApproval(on: boolean, admin: string): Promise<void> {
  await (await getDb()).query("insert into settings (key, value) values ('auto_approval', $1) on conflict (key) do update set value = excluded.value", [JSON.stringify({ enabled: on })]);
  await audit({ actor: admin, action: on ? 'admin.auto_approval_on' : 'admin.auto_approval_off', subjectRef: 'auto_approval', reason: 'Switched on the ID checks page' });
}
/** Should this application be told about the AI check now, and then be checked by it? */
export const autoCheckFor = async (role: string): Promise<boolean> => AUTO_ROLES.includes(role) && aiOn() && (await autoApprovalOn()) && (await getLimits()).enabled;

export async function queueAutoCheck(memberId: number): Promise<void> {
  await cancelJobs(`autocheck:${memberId}`);
  await enqueue({ type: 'member.autocheck', key: `autocheck:${memberId}`, payload: { memberId }, delayMs: randomInt(AUTO.waitMin * 60_000, AUTO.waitMax * 60_000 + 1) });
}

// ---------------------------------------------------------------- 1. plain rules
const year = () => new Date(clock.now().getTime() + 330 * 60000).getUTCFullYear();
const words = (s: string) => s.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
/** Words many shops share: they do not show that it is the same shop. */
const COMMON = new Set(['shop', 'store', 'stores', 'mart', 'the', 'and', 'sri', 'shri', 'sree', 'new', 'traders', 'trading', 'enterprises', 'agency', 'agencies', 'hardware', 'hardwares', 'electrical', 'electricals',
  'electric', 'medical', 'medicals', 'pharmacy', 'stationery', 'stationeries', 'co', 'company', 'chennai', 'ambattur', 'kadai']);
export function shopNameFits(typed: string, onSign: string): boolean {
  const a = words(typed), b = words(onSign);
  if (!a.length || !b.length) return false;
  if (a.join('') === b.join('')) return true;
  const own = a.filter((w) => !COMMON.has(w));
  return own.length > 0 && own.every((w) => b.includes(w));
}

/** The same full name; initials may stand for a word, but "Kumar" alone is not enough for "Selvam Kumar". */
export function sameName(typed: string, onId: string): boolean {
  const r = nameMatch(typed, onId);
  return r === 'match' || (r === 'partial' && words(typed).length > 1 && words(onId).length > 1);
}

type Result = { code: RuleCode; ok: boolean };
interface Files { id_photo?: string; selfie?: string; signboard?: string; profile?: string }

async function filesOf(m: Member): Promise<Files> {
  const rows = (await (await getDb()).query<{ kind: string; file: string }>("select kind, file from member_files where member_id = $1 and kind in ('id_photo', 'selfie', 'signboard')", [m.id])).rows;
  const f = (kind: string) => { const x = rows.find((r) => r.kind === kind); return x && path.join(privateDir(), path.basename(x.file)); };
  return { id_photo: f('id_photo'), selfie: f('selfie'), signboard: f('signboard'), profile: m.profile_photo ? path.join(filesDir(), path.basename(m.profile_photo)) : undefined };
}
const needed = (m: Member): Array<keyof Files> => ['id_photo', 'selfie', 'profile', ...(m.role === 'shop' ? ['signboard' as const] : [])];
const hashOf = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

async function plainRules(m: Member, told: boolean, f: Files, hashes: string[]): Promise<Result[]> {
  const db = await getDb();
  const one = async (sql: string, p: unknown[]) => Number((await db.query<{ n: number }>(sql, p)).rows[0]?.n ?? 0);
  const at = (await db.query<{ lat: number | null; lng: number | null }>('select st_y(location::geometry) as lat, st_x(location::geometry) as lng from members where id = $1', [m.id])).rows[0];
  const age = m.birth_year ? year() - m.birth_year : 0;
  const answers = !!(m.full_name && m.birth_year && m.category_id && at?.lat != null && (m.role === 'worker' ? m.reference_phone && m.reference_name && m.experience_years != null : m.business_name));
  const photos = needed(m).filter((k) => !(m.id_method !== 'manual' && k === 'id_photo')).every((k) => f[k] && existsSync(f[k]!));
  const ref = m.reference_phone;
  return [
    { code: 'told', ok: told },
    { code: 'complete', ok: answers && photos },
    { code: 'real_id_photo', ok: m.id_method === 'manual' },
    // turning 18 this year is not enough here: the year alone cannot show it
    { code: 'adult', ok: age > MIN_AGE },
    { code: 'area', ok: at?.lat != null && at.lng != null && !!areaOf(Number(at.lat), Number(at.lng)) },
    { code: 'experience', ok: m.experience_years == null || age - m.experience_years >= 14 },
    { code: 'reference', ok: m.role !== 'worker' || (!!ref && ref !== m.phone && nameMatch(m.full_name ?? '', m.reference_name ?? '') !== 'match'
      && (await one("select count(*)::int as n from members where reference_phone = $1 and id <> $2 and status <> 'draft'", [ref, m.id])) < AUTO.sameReference
      && !(await one("select count(*)::int as n from members where phone = $1 and status in ('suspended', 'rejected')", [ref]))) },
    { code: 'history', ok: !(m as Member & { needs_person: boolean }).needs_person && !(await blockedUntil(m.phone)) && !(await one(
      `select (select count(*) from members where phone = $1 and id <> $2 and status in ('suspended', 'rejected'))
            + (select count(*) from strikes s join members x on x.id = s.member_id where x.phone = $1 and s.status = 'active' and s.expires_at > $3) as n`, [m.phone, m.id, clock.now()])) },
    { code: 'one_person', ok: !(await one(
      `select count(*)::int as n from members where id <> $1 and status <> 'draft' and (
         (phone = $2 and lower(coalesce(full_name, '')) <> lower($3)) or (phone <> $2 and lower(full_name) = lower($3) and birth_year = $4))`,
      [m.id, m.phone, m.full_name ?? '', m.birth_year ?? 0])) },
    { code: 'new_photos', ok: new Set(hashes).size === hashes.length && !(await one(
      'select count(*)::int as n from member_auto_checks c join members x on x.id = c.member_id where x.phone <> $1 and c.photo_hashes && $2::text[]', [m.phone, hashes])) },
  ];
}

// ---------------------------------------------------------------- 2. what the AI is asked to report
const bool = (description: string) => ({ type: 'boolean', description });
const tool = (name: string, properties: Record<string, unknown>) => ({ name, description: 'Report what is in the photo.', input_schema: { type: 'object', additionalProperties: false, required: Object.keys(properties), properties } });
const COPY = bool('true if it looks like a photo of a screen, a printout or another photo (moire lines, screen edges, paper edges, glare of a display)');
const ID_TOOL = tool('id_card', {
  kind: { type: 'string', enum: ['aadhaar', 'voter_id', 'driving_licence', 'pan', 'passport', 'other_card', 'not_an_id'] },
  readable: bool('the name and the photo on the card can be read and seen clearly'),
  whole_card: bool('the whole front of the card is in the picture'),
  name: { type: 'string', description: "The holder's name exactly as printed in English letters (not the father's or husband's name). In Tamil letters only if there is no English. Empty if you cannot read every letter." },
  birth_year: { type: 'integer', description: 'The year of birth printed on the card. 0 if it is not printed or not certain.' },
  full_aadhaar_number: bool('an Aadhaar number with all 12 digits visible. false when the first 8 are hidden or covered. Never write the number.'),
  expired_year: { type: 'integer', description: 'The year the card is valid until, 0 if none is printed.' },
  copy: COPY,
  altered_or_sample: bool('words or the photo look edited, pasted or covered (a covered Aadhaar number is fine), or it is a sample, specimen, drawing or toy card'),
});
const SELFIE_TOOL = tool('selfie', {
  people: { type: 'integer', description: 'How many people are in the photo' },
  face_clear: bool('the whole face is sharp, well lit and not covered by a mask, sunglasses, cap or hand'),
  fingers: { type: 'integer', description: 'How many fingers are held up in total, thumb included. 0 if no hand is raised. Count carefully.' },
  copy: COPY,
  not_a_photo: bool('a drawing, a cartoon or a computer picture, not a photo of a real person'),
});
const FACE_TOOL = tool('faces', {
  id_face_usable: bool('the face printed on the card is big and clear enough to compare'),
  same: { type: 'string', enum: ['clearly_same', 'not_sure', 'different'], description: 'Compare the shape of face, eyes, nose, mouth and ears. Ignore hair, beard, glasses, age and light. clearly_same only if you have no doubt; otherwise not_sure.' },
});
const SIGN_TOOL = tool('shop_front', {
  is_shop: bool('a real shop, from outside or at its counter'),
  sign_readable: bool('a sign with the name of the shop can be read'),
  name: { type: 'string', description: 'The name on the sign, in English letters. A Tamil sign: write how the name sounds in English letters.' },
  sells: { type: 'array', items: { type: 'string', enum: ['hardware', 'electrical', 'stationery', 'medical', 'other'] }, description: 'Every kind the sign or the goods show' },
  copy: COPY,
});
const PROFILE_TOOL = tool('profile_photo', {
  shows: { type: 'string', enum: ['one_person', 'several_people', 'shop', 'something_else'] },
  clear: bool('sharp and bright enough for customers'),
  contact_or_advert: bool('a phone number, web address, QR code or advert text can be read (the name board of a shop is fine)'),
  unsuitable: bool('nudity, violence, a weapon, alcohol, hate, politics, or a famous person'),
  id_card: bool('it shows an ID card or a document'),
});

/** A photo in a form the AI takes; undefined when it is not one, or too big. */
function picture(file: string): Picture | undefined {
  const data = readFileSync(file);
  const type = data[0] === 0xff && data[1] === 0xd8 ? 'image/jpeg' : data.subarray(1, 4).toString() === 'PNG' ? 'image/png'
    : data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP' ? 'image/webp' : undefined;
  return type && data.length < 7_000_000 ? { type, data: data.toString('base64') } : undefined;
}

// ---------------------------------------------------------------- 3. the decision
/** undefined: the AI did not answer. */
async function photoRules(m: Member, f: Files, who: string, slug: string): Promise<{ results: Result[]; idName: string } | undefined> {
  const pics = Object.fromEntries(needed(m).map((k) => [k, picture(f[k]!)])) as Partial<Record<keyof Files, Picture>>;
  if (needed(m).some((k) => !pics[k])) return undefined;
  const [id, selfie, faces, sign, profile] = await Promise.all([
    aiLook([pics.id_photo!], ID_TOOL, who), aiLook([pics.selfie!], SELFIE_TOOL, who), aiLook([pics.id_photo!, pics.selfie!], FACE_TOOL, who, 'Photo 1 is an ID card, photo 2 is a selfie. Is it the same person?'),
    m.role === 'shop' ? aiLook([pics.signboard!], SIGN_TOOL, who) : null, aiLook([pics.profile!], PROFILE_TOOL, who)]);
  if (!id || !selfie || !faces || !profile || (m.role === 'shop' && !sign)) return undefined;
  const name = String(id.name ?? '').trim().slice(0, 80), born = Number(id.birth_year) || 0, until = Number(id.expired_year) || 0;
  const accepted = ['aadhaar', 'voter_id', 'driving_licence', 'pan', 'passport'].includes(id.kind);
  // only an explicit "false" clears a warning, and only an explicit "true" passes a check
  const results: Result[] = [
    { code: 'ai_ready', ok: true },
    { code: 'id_clear', ok: id.kind !== 'not_an_id' && id.readable === true && id.whole_card === true },
    { code: 'id_masked', ok: id.full_aadhaar_number === false },
    { code: 'id_kind', ok: accepted && (until === 0 || until >= year()) },
    { code: 'id_genuine', ok: id.copy === false && id.altered_or_sample === false },
    { code: 'id_name', ok: sameName(m.full_name ?? '', name) },
    { code: 'id_year', ok: born > 0 && born === m.birth_year },
    { code: 'id_adult', ok: born > 0 && year() - born > MIN_AGE },
    { code: 'selfie_clear', ok: selfie.people >= 1 && selfie.face_clear === true },
    { code: 'selfie_fingers', ok: selfie.fingers === m.liveness_code },
    { code: 'selfie_live', ok: selfie.people === 1 && selfie.copy === false && selfie.not_a_photo === false },
    { code: 'same_face', ok: faces.id_face_usable === true && faces.same === 'clearly_same' },
    ...(sign ? [
      { code: 'sign_clear' as const, ok: sign.is_shop === true && sign.sign_readable === true },
      { code: 'sign_name' as const, ok: sign.copy === false && shopNameFits(m.business_name ?? '', String(sign.name ?? '')) },
      { code: 'sign_kind' as const, ok: Array.isArray(sign.sells) && sign.sells.includes(slug) }] : []),
    { code: 'profile_ok', ok: (m.role === 'shop' ? ['one_person', 'shop'] : ['one_person']).includes(profile.shows) && profile.clear === true
      && profile.contact_or_advert === false && profile.unsuitable === false && profile.id_card === false },
  ];
  return { results, idName: name };
}

/** What a set of results means. A photo they can send again never hides a real doubt: a doubt comes first,
 *  except one that only comes from that unclear photo. */
export function verdict(results: Result[], askedBefore: number): { outcome: 'approved' | 'again' | 'person'; reason: RuleCode | null; again?: Again } {
  const bad = results.filter((r) => !r.ok).map((r) => r.code);
  if (!bad.length) return { outcome: 'approved', reason: null };
  const rule = (c: RuleCode) => RULES.find((r) => r.code === c) as { code: RuleCode; again?: Again };
  const retake = bad.filter((c) => rule(c).again);
  const follows: Partial<Record<RuleCode, RuleCode[]>> = { // cannot be judged from an unclear photo
    id_clear: ['id_kind', 'id_name', 'id_year', 'id_adult', 'same_face'], selfie_clear: ['same_face', 'selfie_fingers'], sign_clear: ['sign_name', 'sign_kind'],
  };
  const excused = new Set(retake.flatMap((c) => follows[c] ?? []));
  // a full Aadhaar number: that photo is gone already, so there is nothing a person could look at
  if (bad.includes('id_masked') && askedBefore < AUTO.askAgain) return { outcome: 'again', reason: 'id_masked', again: 'id_photo' };
  const doubt = bad.find((c) => !rule(c).again && !excused.has(c));
  if (doubt) return { outcome: 'person', reason: doubt };
  const first = retake[0];
  return askedBefore >= AUTO.askAgain ? { outcome: 'person', reason: first } : { outcome: 'again', reason: first, again: rule(first).again };
}

async function record(m: Member, outcome: string, reason: string | null, results: Result[], idName: string, hashes: string[]): Promise<void> {
  await (await getDb()).query(
    `insert into member_auto_checks (member_id, submitted_at, outcome, reason, rules, id_name, photo_hashes, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (member_id, submitted_at) do update set outcome = excluded.outcome, reason = excluded.reason, rules = excluded.rules, id_name = excluded.id_name`,
    [m.id, m.submitted_at, outcome, reason, JSON.stringify(results), outcome === 'person' && idName ? idName : null, hashes, clock.now()]);
  await audit({ actor: 'system', action: `member.auto_check_${outcome}`, subjectRef: m.ref, reason: reason ?? undefined, data: { role: m.role } });
}

/** Checks one waiting application. Safe to run twice: a decided or already checked one is left alone. */
export async function autoCheck(memberId: number, lastTry = true): Promise<'approved' | 'again' | 'person' | 'skipped'> {
  const db = await getDb();
  const m = await getMember(memberId);
  if (!m || m.status !== 'pending_review' || !AUTO_ROLES.includes(m.role) || !(await autoApprovalOn())) return 'skipped';
  const told = (m as Member & { ai_check_ok: boolean }).ai_check_ok === true;
  if (!told) return 'skipped'; // sent before the switch, or they asked for a person
  if ((await db.query('select 1 from member_auto_checks where member_id = $1 and submitted_at = $2', [m.id, m.submitted_at])).rows.length) return 'skipped';
  const f = await filesOf(m);
  const hashes = Object.values(f).filter((x): x is string => !!x && existsSync(x)).map(hashOf);
  const person = async (reason: RuleCode, results: Result[], idName = '') => { await record(m, 'person', reason, results, idName, hashes); return 'person' as const; };

  const plain = await plainRules(m, told, f, hashes);
  const doubt = plain.find((r) => !r.ok);
  if (doubt) return person(doubt.code, plain);

  const contact = (await getContact(m.phone))!;
  const looks = Number((await db.query<{ n: number }>("select count(*)::int as n from ai_calls where purpose = 'verify' and contact_ref = $1 and at > $2", [contact.ref, new Date(clock.now().getTime() - 86400_000)])).rows[0].n);
  const slug = (await db.query<{ slug: string }>('select slug from categories where id = $1', [m.category_id])).rows[0]?.slug ?? '';
  const seen = looks < AUTO.looksPerDay ? await photoRules(m, f, contact.ref, slug) : undefined;
  if (!seen) {
    if (!lastTry) throw new Error('The AI did not answer; trying again');
    return person('ai_ready', [...plain, { code: 'ai_ready', ok: false }]);
  }
  const results = [...plain, ...seen.results];
  // switched off, or decided by a person, while the AI was reading: nothing happens by itself any more
  const now = await getMember(memberId);
  if (!(await autoApprovalOn()) || now?.status !== 'pending_review' || String(now.submitted_at) !== String(m.submitted_at)) return 'skipped';

  if (seen.results.some((r) => r.code === 'id_masked' && !r.ok)) await dropIdPhoto(m.id); // a full Aadhaar number never stays with us
  const asked = Number((await db.query<{ n: number }>("select count(*)::int as n from member_auto_checks where member_id = $1 and outcome = 'again'", [m.id])).rows[0].n);
  const v = verdict(results, asked);
  if (v.outcome === 'person') return person(v.reason!, results, seen.idName);
  if (v.outcome === 'again') {
    if (!(await askAgain(m, v.reason!, v.again!))) return person(v.reason!, results, seen.idName);
    await record(m, 'again', v.reason, results, '', hashes);
    return 'again';
  }
  // clean: the two safety rules last
  const day = new Date(clock.now().getTime() - 86400_000);
  const c = (await db.query<{ today: number; since: number }>(
    `select count(*) filter (where outcome = 'approved' and created_at > $1)::int as today,
            count(*) filter (where outcome = 'approved' and id > coalesce((select max(id) from member_auto_checks where reason = 'spot_check'), 0))::int as since from member_auto_checks`, [day])).rows[0];
  results.push({ code: 'day_limit', ok: c.today < AUTO.perDay });
  if (c.today >= AUTO.perDay) return person('day_limit', results, seen.idName);
  results.push({ code: 'spot_check', ok: c.since < AUTO.spotCheckEvery - 1 });
  if (c.since >= AUTO.spotCheckEvery - 1) return person('spot_check', results, seen.idName);
  if (!(await approveMember(m, { by: 'Automatic check', idName: seen.idName, auto: true }))) return 'skipped';
  await record(m, 'approved', null, results, '', hashes);
  return 'approved';
}

registerJobHandler('member.autocheck', async (p, job) => { await autoCheck(Number(p.memberId), job.attempts >= 3); });

async function dropIdPhoto(memberId: number): Promise<void> {
  const gone = (await (await getDb()).query<{ file: string }>("delete from member_files where member_id = $1 and kind = 'id_photo' returning file", [memberId])).rows;
  for (const g of gone) rmSync(path.join(privateDir(), path.basename(g.file)), { force: true });
}

// ---------------------------------------------------------------- asking for one photo again
const stepData = (m: Member, what: Again) => ({ memberId: Number(m.id), role: m.role, ...(what === 'signboard' ? { editing: true } : {}) });
async function askAgain(m: Member, reason: RuleCode, what: Again): Promise<boolean> {
  const lang = (await getContact(m.phone))?.lang ?? 'en', db = await getDb();
  await updateMember(m.id, { status: 'draft' });
  const n = Number((await db.query<{ n: number }>("select count(*)::int as n from conversation_state where phone = $1 and flow is not null", [m.phone])).rows[0].n);
  const fingers = randomInt(1, 6);
  if (what === 'selfie') await updateMember(m.id, { liveness_code: fingers }); // a new number, so an old photo does not fit
  // the number their present selfie was taken for: a person who looks at that selfie must see this one
  const before = m.liveness_code ?? 0;
  if (!n) await db.query(
    `insert into conversation_state (phone, flow, step, data, updated_at) values ($1, 'register', $2, $3, $4)
     on conflict (phone) do update set flow = excluded.flow, step = excluded.step, data = excluded.data, updated_at = excluded.updated_at`, [m.phone, what, JSON.stringify(stepData(m, what)), clock.now()]);
  const sent = await send(m.phone, { kind: 'buttons', text: t(lang, `again_${reason}` as TextKey, { n: fingers }), buttons: [
    { id: `reg:again:${m.id}:${what}`, title: t(lang, 'btn_new_photo') }, { id: `reg:person:${m.id}:${before}`, title: t(lang, 'btn_person_checks') }] });
  if (sent === 'sent') return true;
  await updateMember(m.id, { status: 'pending_review', liveness_code: m.liveness_code }); // they did not hear from us: a person takes it
  return false;
}

/** Their own application, waiting for a new photo. */
async function waiting(ctx: Ctx, id: string): Promise<Member | undefined> {
  const m = await getMember(Number(id.split(':')[2]) || 0);
  if (m && m.phone === ctx.phone && m.status === 'draft' && m.submitted_at) return m;
  await ctx.showMenu();
  return undefined;
}
registerChoice('reg:again:', async (ctx, id) => {
  const m = await waiting(ctx, id);
  if (!m) return;
  const what = id.split(':')[3] as Again;
  if (!['id_photo', 'selfie', 'signboard', 'profile_photo'].includes(what)) return ctx.showMenu();
  await (await import('../flows/register.js')).resumeAt(ctx, what, stepData(m, what));
});
registerChoice('reg:person:', async (ctx, id) => {
  const m = await waiting(ctx, id);
  if (!m) return;
  const db = await getDb(), before = Number(id.split(':')[3]) || null;
  const newSelfie = (await db.query("select 1 from member_files where member_id = $1 and kind = 'selfie' and created_at > $2", [m.id, m.submitted_at])).rows.length > 0;
  if (!newSelfie && before) await updateMember(m.id, { liveness_code: before });
  await db.query("update members set status = 'pending_review', ai_check_ok = false, submitted_at = $2, updated_at = $2 where id = $1", [m.id, clock.now()]);
  await audit({ actor: ctx.contact.ref, action: 'member.asked_for_person', subjectRef: m.ref });
  await ctx.clearState();
  await ctx.reply(ctx.t('submitted_person'));
});

// ---------------------------------------------------------------- for the dashboard
export async function autoReport() {
  const db = await getDb(), since = new Date(clock.now().getTime() - 30 * 86400_000);
  const n = (await db.query<{ approved: number; again: number; person: number }>(
    `select count(*) filter (where outcome = 'approved')::int as approved, count(*) filter (where outcome = 'again')::int as again,
            count(*) filter (where outcome = 'person')::int as person from member_auto_checks where created_at > $1`, [since])).rows[0];
  const recent = (await db.query(
    `select m.id, m.role, m.status, m.full_name, m.business_name, c.name_en as category, m.profile_photo, a.created_at
     from member_auto_checks a join members m on m.id = a.member_id left join categories c on c.id = m.category_id
     where a.outcome = 'approved' order by a.id desc limit 20`)).rows;
  const cost = Number((await db.query<{ c: string }>("select coalesce(sum(cost_usd), 0) as c from ai_calls where purpose = 'verify' and at > $1", [since])).rows[0].c);
  return { enabled: await autoApprovalOn(), aiReady: aiOn() && (await getLimits()).enabled, last30: { ...n, cost }, recent, rules: RULES.map(({ code, part, text }) => ({ code, part, text })), limits: AUTO };
}
/** The latest check of one application, with the rules in words. */
export async function autoCheckOf(memberId: number) {
  const c = (await (await getDb()).query<any>('select outcome, reason, rules, id_name, created_at from member_auto_checks where member_id = $1 order by id desc limit 1', [memberId])).rows[0];
  const text = (code: string) => RULES.find((r) => r.code === code)?.text ?? code;
  return c ? { ...c, reasonText: c.reason ? text(c.reason) : null, rules: (c.rules as Result[]).map((r) => ({ ...r, text: text(r.code) })) } : null;
}
export const ruleText = (code: string | null) => RULES.find((r) => r.code === code)?.text ?? null;
