// Speech, used only when AZURE_SPEECH_KEY is set (Microsoft Azure Speech, free plan F0; Claude cannot hear sound).
//  1. listen: a voice note -> its words and the language spoken, Tamil or English.
//  2. speak: a reply -> a voice note in that language.
// The free plan gives an amount each month. Every call is recorded (never the words), and we stop just below that
// amount. No key, over the limit or an error: null, and the chat goes on in writing.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { clock } from '../clock.js';
import { config, uploadsDir } from '../config.js';
import { getDb } from '../db/index.js';
import type { Lang } from '../i18n.js';
import { periodStarts } from './aiUsage.js';

type Kind = 'listen' | 'speak';
/** Free each month: 5 hours heard, 500,000 letters spoken. We stop at 95%, as Microsoft's count may differ a little. */
export const MONTHLY: Record<Kind, number> = { listen: 5 * 3600 * 0.95, speak: 500_000 * 0.95 };
/** The longest voice note we take, so a few long ones do not use up the month. */
export const MAX_SECONDS = 30;
/** The most we say in one voice note; the whole text is always in the chat as well. */
const MAX_SPOKEN = 600;
/** As sure as this, and the other language is not tried. Our first guess: to be tuned with real voice notes. */
const SURE = 0.75;
const LOCALE: Record<Lang, string> = { ta: 'ta-IN', en: 'en-IN' };
export const VOICES: Record<Lang, string> = { ta: 'ta-IN-PallaviNeural', en: 'en-IN-NeerjaNeural' };

export const voiceOn = (): boolean => !!config.voice.apiKey;
const host = (what: 'stt' | 'tts') => `https://${config.voice.region}.${what}.speech.microsoft.com`;

async function record(r: { kind: Kind; who: string; status: 'ok' | 'error' | 'blocked'; units?: number; note?: string; ms?: number }): Promise<void> {
  await (await getDb()).query('insert into voice_calls (at, kind, contact_ref, units, status, note, ms) values ($1, $2, $3, $4, $5, $6, $7)',
    [clock.now(), r.kind, r.who, r.units ?? 0, r.status, r.note?.slice(0, 300) ?? null, r.ms ?? null]);
}
async function allowed(kind: Kind, who: string, units: number): Promise<boolean> {
  const used = Number((await (await getDb()).query<{ n: string }>('select coalesce(sum(units), 0) as n from voice_calls where kind = $1 and at >= $2', [kind, periodStarts().month])).rows[0]!.n);
  if (used + units <= MONTHLY[kind]) return true;
  await record({ kind, who, status: 'blocked', note: 'This month\'s free amount is used' });
  return false;
}

/** The free plan hears one voice note at a time: the others wait their turn. */
let line: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const next = line.then(task, task);
  line = next.catch(() => {});
  return next;
}

/** Seconds of sound in an Ogg Opus file (what WhatsApp sends): the last page says how far it goes. undefined: another kind of file. */
export function oggSeconds(b: Buffer): number | undefined {
  if (b.subarray(0, 4).toString('latin1') !== 'OggS') return undefined;
  const at = b.lastIndexOf('OggS');
  return at + 14 <= b.length ? Number(b.readBigInt64LE(at + 6)) / 48_000 : undefined;
}
/** The same for the 16 kHz mono WAV the simulator records. */
const wavSeconds = (b: Buffer): number | undefined => (b.subarray(0, 4).toString('latin1') === 'RIFF' ? Math.max(0, b.length - 44) / 32_000 : undefined);

export type Heard = { text: string; lang: Lang } | { problem: 'long' | 'failed' };

async function hearAs(lang: Lang, bytes: Buffer, type: string, secs: number, who: string): Promise<{ text: string; sure: number }> {
  const t0 = Date.now();
  const call = () => fetch(`${host('stt')}/speech/recognition/conversation/cognitiveservices/v1?language=${LOCALE[lang]}&format=detailed&profanity=raw`, {
    method: 'POST', headers: { 'Ocp-Apim-Subscription-Key': config.voice.apiKey, 'Content-Type': type, Accept: 'application/json' }, body: new Uint8Array(bytes), signal: AbortSignal.timeout(20_000) });
  try {
    let r = await call();
    if (r.status === 429) { await new Promise((w) => setTimeout(w, 1500)); r = await call(); } // another copy of the app was listening
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok || !j.RecognitionStatus || j.RecognitionStatus === 'Error') throw new Error(`Azure ${r.status}: ${j?.error?.message ?? j.RecognitionStatus ?? 'no answer'}`);
    await record({ kind: 'listen', who, status: 'ok', units: secs, ms: Date.now() - t0 });
    const best = j.RecognitionStatus === 'Success' ? j.NBest?.[0] : undefined;
    return { text: String(best?.Display ?? '').replace(/\s+/g, ' ').trim().slice(0, 600), sure: Number(best?.Confidence ?? 0) };
  } catch (e) {
    await record({ kind: 'listen', who, status: 'error', note: (e as Error).message, ms: Date.now() - t0 }).catch(() => {});
    throw e;
  }
}

/**
 * The words of a voice note (a file in the uploads folder). text '': nothing was said that could be made out.
 * Azure must be told the language. first: the one to try first; both: always try the two and keep the surer one
 * (their first voice note, or we just heard them wrong).
 */
export async function listen(file: string, who: string, first: Lang, both: boolean): Promise<Heard> {
  if (!voiceOn()) return { problem: 'failed' };
  try {
    const bytes = readFileSync(path.join(uploadsDir(), path.basename(file)));
    const ogg = oggSeconds(bytes), secs = ogg ?? wavSeconds(bytes);
    if (secs === undefined) throw new Error('not a WhatsApp voice note (Ogg) or WAV');
    if (secs > MAX_SECONDS) return { problem: 'long' };
    const type = ogg === undefined ? 'audio/wav; codecs=audio/pcm; samplerate=16000' : 'audio/ogg; codecs=opus';
    return await oneAtATime(async () => {
      if (!(await allowed('listen', who, secs))) return { problem: 'failed' as const };
      const a = { ...(await hearAs(first, bytes, type, secs, who)), lang: first };
      if (!both && a.text && a.sure >= SURE) return { text: a.text, lang: a.lang };
      if (!(await allowed('listen', who, secs))) return { text: a.text, lang: a.lang };
      const other: Lang = first === 'ta' ? 'en' : 'ta';
      const b = await hearAs(other, bytes, type, secs, who).then((x) => ({ ...x, lang: other }), () => undefined);
      const best = b?.text && (!a.text || b.sure > a.sure) ? b : a;
      return { text: best.text, lang: best.lang };
    });
  } catch (e) {
    console.warn(`Voice note not heard: ${(e as Error).message}`);
    return { problem: 'failed' };
  }
}

/** What is said aloud for a written message: no stars, pictures or web addresses, and no more than a minute or so. */
export function spokenText(text: string): string {
  const s = text.replace(/https?:\/\/\S+/g, '').replace(/[*_~`]/g, '').replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, '')
    .replace(/\s*\n+\s*/g, '. ').replace(/([.!?:,])\s*\.(?=\s|$)/g, '$1').replace(/\s+/g, ' ').trim();
  if (s.length <= MAX_SPOKEN) return s;
  const cut = s.slice(0, MAX_SPOKEN), end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '));
  return end > 100 ? cut.slice(0, end + 1) : cut.slice(0, cut.lastIndexOf(' '));
}
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A voice note of this text (Ogg Opus, as WhatsApp wants it), as a file in the uploads folder; null when it cannot be made. */
export async function speak(text: string, who: string): Promise<string | null> {
  const words = spokenText(text);
  if (!voiceOn() || !words) return null;
  const t0 = Date.now();
  try {
    if (!(await allowed('speak', who, words.length))) return null;
    const lang: Lang = /[\u0B80-\u0BFF]/.test(words) ? 'ta' : 'en';
    const r = await fetch(`${host('tts')}/cognitiveservices/v1`, {
      method: 'POST', signal: AbortSignal.timeout(20_000),
      headers: { 'Ocp-Apim-Subscription-Key': config.voice.apiKey, 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': 'ogg-24khz-16bit-mono-opus', 'User-Agent': 'voice-client' },
      body: `<speak version='1.0' xml:lang='${LOCALE[lang]}'><voice xml:lang='${LOCALE[lang]}' name='${VOICES[lang]}'>${xml(words)}</voice></speak>`,
    });
    if (!r.ok) throw new Error(`Azure ${r.status}: ${(await r.text().catch(() => '')).slice(0, 120) || 'no sound'}`);
    const bytes = Buffer.from(await r.arrayBuffer());
    await record({ kind: 'speak', who, status: 'ok', units: words.length, ms: Date.now() - t0 });
    if (oggSeconds(bytes) === undefined) throw new Error('Azure sent no Ogg sound');
    const file = `say-${randomUUID()}.ogg`;
    mkdirSync(uploadsDir(), { recursive: true });
    writeFileSync(path.join(uploadsDir(), file), bytes);
    return file;
  } catch (e) {
    console.warn(`Reply not spoken: ${(e as Error).message}`);
    await record({ kind: 'speak', who, status: 'error', note: (e as Error).message, ms: Date.now() - t0 }).catch(() => {});
    return null;
  }
}

/** For the AI usage page. */
export async function voiceReport() {
  const { day, month } = periodStarts();
  const sum = async (from: Date) => (await (await getDb()).query<any>(
    `select count(*) filter (where kind = 'listen' and status = 'ok')::int as heard, count(*) filter (where kind = 'speak' and status = 'ok')::int as spoken,
            count(*) filter (where status = 'error')::int as errors, count(*) filter (where status = 'blocked')::int as blocked,
            coalesce(sum(units) filter (where kind = 'listen'), 0)::float8 as seconds, coalesce(sum(units) filter (where kind = 'speak'), 0)::float8 as letters
     from voice_calls where at >= $1`, [from])).rows[0];
  return { keySet: voiceOn(), limit: { seconds: MONTHLY.listen, letters: MONTHLY.speak }, today: await sum(day), month: await sum(month) };
}
