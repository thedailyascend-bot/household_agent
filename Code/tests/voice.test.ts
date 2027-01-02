// Voice notes: heard, asked "is this correct?" in writing and by voice, in the language spoken; Yes goes on as if typed.
// The speech service (Azure) and Meta are faked: no real calls.
Object.assign(process.env, {
  DATA_DIR: 'memory', DATABASE_URL: '', SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '',
  META_APP_SECRET: 'test-app-secret', META_VERIFY_TOKEN: 'test-verify', META_PHONE_NUMBER_ID: '', META_ACCESS_TOKEN: '',
  ANTHROPIC_API_KEY: '', AGENT_NAME: 'Household Agent', LAUNCH_AREA: 'Ambattur', DEMO_IDENTITY_CHECK: 'on',
  RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', AGENT_WHATSAPP_NUMBER: '', PUBLIC_SITE_URL: '', AZURE_SPEECH_KEY: 'test-key', AZURE_SPEECH_REGION: 'centralindia',
});

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

/** An Ogg page that says the sound is this long. */
const ogg = (secs: number) => { const b = Buffer.alloc(40); b.write('OggS', 0, 'latin1'); b.writeBigInt64LE(BigInt(secs * 48000), 6); return b; };
/** What was said, in which language (the other one hears it badly), or an error. */
let hears: { transcript?: string; language_code?: string; status?: number } = {};
let sounds = () => ogg(3);
let said: string[] = [], listened: { lang: string; type: string }[] = [], meta: any[] = [];
const real = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input?.url ?? input);
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  if (url.startsWith('https://centralindia.stt.speech.microsoft.com/')) {
    const lang = new URL(url).searchParams.get('language')!;
    listened.push({ lang, type: init.headers['Content-Type'] });
    if (hears.status) return json({ error: { message: 'down' } }, hears.status);
    const right = lang === hears.language_code;
    return json({ RecognitionStatus: 'Success', NBest: [{ Confidence: right ? 0.9 : 0.3, Display: right ? hears.transcript : 'something else' }] });
  }
  if (url === 'https://centralindia.tts.speech.microsoft.com/cognitiveservices/v1') { said.push(init.body); return new Response(new Uint8Array(sounds())); }
  if (url.startsWith('https://graph.facebook.com/')) {
    if (url.endsWith('/media')) { meta.push({ upload: init.body }); return json({ id: 'UP1' }); }
    if (url.endsWith('/messages')) { const b = JSON.parse(init.body); meta.push(b); return json({ messages: [{ id: `wamid.${meta.length}.${Math.random()}` }] }); }
    return json({ url: 'https://lookaside.test/x', mime_type: 'audio/ogg; codecs=opus' });
  }
  if (url === 'https://lookaside.test/x') return new Response(new Uint8Array(ogg(4)));
  return real(input, init);
}) as typeof fetch;

const { startServer } = await import('../src/server.js');
const { getDb } = await import('../src/db/index.js');
const { clock } = await import('../src/clock.js');
const { config, uploadsDir } = await import('../src/config.js');
const { MONTHLY, oggSeconds, spokenText } = await import('../src/services/voice.js');
const { deleteContactData } = await import('../src/privacy/delete.js');
const { setWhatsAppSender } = await import('../src/messaging/outbox.js');
const { sendWhatsApp } = await import('../src/channels/whatsapp/client.js');

let app: Awaited<ReturnType<typeof startServer>>;
let base = '', hook = '';
const post = (p: string, body: unknown = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const text = (phone: string, t: string) => post(`/sim/api/phones/${phone}/inbound`, { kind: 'text', text: t });
const tap = (phone: string, id: string) => post(`/sim/api/phones/${phone}/inbound`, { kind: 'choice', id, title: id });
async function speaks(phone: string, transcript: string, language_code = 'en-IN', secs = 4) {
  hears = { transcript, language_code };
  return post(`/sim/api/phones/${phone}/inbound`, { kind: 'voice', dataUrl: `data:audio/ogg;codecs=opus;base64,${ogg(secs).toString('base64')}` });
}
const q = async <T = any>(sql: string, params: unknown[] = []) => (await (await getDb()).query<T>(sql, params)).rows;
const outs = async (phone: string) => (await q<any>("select body from messages where phone = $1 and direction = 'out' order by id", [phone])).map((r) => r.body);
const reqs = (phone: string) => q<any>('select r.*, c.slug from requests r left join categories c on c.id = r.category_id where seeker_phone = $1 order by r.id', [phone]);
async function person(name: string, agreed = true) {
  const phone = (await (await post('/sim/api/phones', { name })).json()).phone as string;
  if (agreed) { await text(phone, 'hi'); await tap(phone, 'consent:yes:en'); }
  return phone;
}
/** The last written answer and the voice note right after it. */
async function answer(phone: string) { const o = await outs(phone); return { voice: o.at(-1), written: o.at(-2) }; }

before(async () => {
  app = await startServer({ port: 0, webhookPort: 0, worker: false });
  base = `http://localhost:${(app.local.address() as AddressInfo).port}`;
  hook = `http://localhost:${(app.webhook.address() as AddressInfo).port}`;
  await (await import('./auth-helper.js')).signInForTests(base);
});
after(async () => { await app.stop(); globalThis.fetch = real; });
beforeEach(() => { said = []; listened = []; meta = []; sounds = () => ogg(3); hears = {}; });

test('Tamil voice note: asked in Tamil, in writing and by voice; Yes starts the request and is answered by voice', async () => {
  const c = await person('Tamil Voice');
  await speaks(c, 'அம்பத்தூரில் குழாய் ஒழுகுது, plumber வேண்டும்', 'ta-IN');
  const a = await answer(c);
  assert.equal(a.written.kind, 'buttons');
  assert.match(a.written.text, /நாங்கள் கேட்டது: "அம்பத்தூரில் குழாய்.*"\n\nஇது சரியா/s);
  assert.deepEqual(a.written.buttons.map((b: any) => b.title), ['ஆம்', 'இல்லை']);
  assert.deepEqual([a.voice.kind, a.voice.voice], ['audio', true]);
  assert.ok(existsSync(path.join(uploadsDir(), a.voice.file)));
  assert.match(said[0]!, /xml:lang='ta-IN' name='ta-IN-PallaviNeural'>நாங்கள் கேட்டது/);
  assert.deepEqual(listened.map((l) => l.lang), ['en-IN', 'ta-IN'], 'the first voice note is heard in both languages');
  assert.equal(listened[0]!.type, 'audio/ogg; codecs=opus');
  assert.equal((await reqs(c)).length, 0, 'nothing starts before they say it is right');
  await tap(c, a.written.buttons[0].id);
  assert.equal((await reqs(c)).at(-1)?.slug, 'plumber');
  assert.ok(said.length >= 2, 'the answer is spoken too');
  assert.equal((await q('select lang from contacts where phone = $1', [c]))[0].lang, 'ta');
  // tapped twice: no second request
  const n = (await reqs(c)).length;
  await tap(c, a.written.buttons[0].id);
  assert.equal((await reqs(c)).length, n);
});

test('English voice note: English question; No asks to say it again; a typed answer after that is not spoken', async () => {
  const c = await person('English Voice');
  await speaks(c, 'my fan is not working in Padi, need an electrician');
  const a = await answer(c);
  assert.match(a.written.text, /^We heard: "my fan is not working in Padi, need an electrician"\n\nIs this correct\? Yes or No\?$/);
  assert.match(said[0]!, /name='en-IN-NeerjaNeural'/);
  await text(c, 'no');
  assert.match((await answer(c)).written.text, /say it once more/);
  assert.equal((await reqs(c)).length, 0);
  said = [];
  await text(c, 'help');
  assert.equal(said.length, 0);
});

test('"yes" can be spoken: it is the answer, not one more thing to check', async () => {
  const c = await person('Spoken Yes');
  await speaks(c, 'need an electrician in Padi, fan not working');
  await speaks(c, 'ஆமாங்க', 'ta-IN');
  assert.equal((await reqs(c)).at(-1)?.slug, 'electrician');
});

test('a spoken area answers the question that was open before the voice note', async () => {
  const c = await person('Spoken Area');
  await text(c, 'tap leaking, need plumber');
  const before = (await q('select flow, step from conversation_state where phone = $1', [c]))[0];
  await speaks(c, 'Korattur');
  assert.deepEqual((await q('select flow, step from conversation_state where phone = $1', [c]))[0], before, 'the step stays');
  await tap(c, (await answer(c)).written.buttons[0].id);
  assert.equal((await reqs(c)).at(-1)?.location_name, 'Korattur');
});

test('a gas leak is answered at once, without "is this correct?"', async () => {
  const c = await person('Danger Voice');
  await speaks(c, 'gas is leaking in my kitchen');
  assert.match((await outs(c)).filter((m) => m.kind !== 'audio').at(-1).text, /1906|112|101/);
});

test('too long, nothing said, service down, the free amount used: told what to do', async () => {
  const c = await person('Trouble Voice');
  const lastText = async () => (await outs(c)).filter((m) => m.kind !== 'audio').at(-1).text;
  await speaks(c, 'x', 'en-IN', 45);
  assert.match(await lastText(), /less than 30 seconds/);
  assert.equal(listened.length, 0, 'a long one is not sent');
  await speaks(c, ' . ');
  assert.match(await lastText(), /could not hear that clearly/);
  const dataUrl = `data:audio/ogg;base64,${ogg(3).toString('base64')}`;
  hears = { status: 500 };
  await post(`/sim/api/phones/${c}/inbound`, { kind: 'voice', dataUrl });
  assert.match(await lastText(), /cannot listen to voice messages right now/);
  await q("insert into voice_calls (at, kind, units, status) values ($1, 'listen', $2, 'ok')", [clock.now(), MONTHLY.listen]); listened = [];
  await speaks(c, 'need a plumber');
  assert.match(await lastText(), /cannot listen/);
  assert.equal(listened.length, 0);
  await q('delete from voice_calls where units >= $1', [MONTHLY.listen]);
});

test('while joining, a voice note is not sent anywhere', async () => {
  const c = await person('Joining Voice');
  await tap(c, 'menu:register');
  await speaks(c, 'my name is Ravi');
  assert.equal(listened.length, 0);
  assert.match((await outs(c)).at(-1).text, /type this answer/);
});

test('before "I agree" nothing is listened to; after it, the voice note is taken up', async () => {
  const c = await person('New Voice', false);
  await speaks(c, 'need a plumber in Padi, tap leaking');
  assert.equal(listened.length, 0);
  await tap(c, 'consent:lang:en');
  assert.equal(listened.length, 0);
  await tap(c, 'consent:yes:en');
  assert.equal(listened.length, 2);
  assert.match((await answer(c)).written.text, /We heard: "need a plumber in Padi/);
});

test('after a Yes, only the language of the chat is tried, unless it is unsure', async () => {
  const c = await person('Saving Voice');
  await speaks(c, 'need a carpenter in Padi');
  await tap(c, (await answer(c)).written.buttons[0].id);
  listened = [];
  await speaks(c, 'when will the carpenter come');
  assert.deepEqual(listened.map((l) => l.lang), ['en-IN']);
  await speaks(c, 'எப்போது வருவார் என்று சொல்லுங்கள்', 'ta-IN');
  assert.match((await outs(c)).filter((m) => m.kind !== 'audio').at(-1).text, /எப்போது வருவார்/);
});

test('no sound comes back: the written answer still goes out', async () => {
  sounds = () => Buffer.from('not a sound');
  const c = await person('Silent Voice');
  await speaks(c, 'need a carpenter in Padi');
  assert.match((await outs(c)).at(-1).text, /We heard/);
});

test('deleting a person removes their voice notes and ours', async () => {
  const c = await person('Delete Voice');
  await speaks(c, 'need a carpenter in Padi');
  const files = (await q<any>("select body->>'file' as f from messages where phone = $1 and kind = 'audio'", [c])).map((r) => path.join(uploadsDir(), r.f));
  assert.equal(files.length, 2);
  await deleteContactData(c, { actor: 'test', reasonCode: 'user_request' });
  assert.ok(files.every((f) => !existsSync(f)));
});

test('WhatsApp: the voice note is fetched, and the answer goes out as buttons and a voice note', async () => {
  Object.assign(config.meta, { phoneNumberId: '111', accessToken: 'tok' });
  setWhatsAppSender(sendWhatsApp);
  const from = '919811112222';
  await q("insert into contacts (phone, ref, channel, created_at, consent_version, consented_at, lang) values ($1, 'c_wavoice', 'whatsapp', now(), $2, now(), 'en')", [from, (await import('../src/privacy/policy.js')).CONSENT_VERSION]);
  hears = { transcript: 'need a plumber in Padi', language_code: 'en-IN' };
  const raw = JSON.stringify({ entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: '111' }, messages: [{ from, id: 'wamid.in1', type: 'audio', audio: { id: 'MED1', mime_type: 'audio/ogg; codecs=opus', voice: true } }] } }] }] });
  const sig = `sha256=${createHmac('sha256', 'test-app-secret').update(raw).digest('hex')}`;
  assert.equal((await fetch(`${hook}/webhook`, { method: 'POST', headers: { 'x-hub-signature-256': sig, 'content-type': 'application/json' }, body: raw })).status, 200);
  for (let i = 0; i < 100 && !meta.some((m) => m.type === 'audio'); i++) await new Promise((r) => setTimeout(r, 50));
  const sent = meta.filter((m) => m.type);
  assert.deepEqual(sent.map((m) => m.type), ['interactive', 'audio']);
  assert.deepEqual(sent[1].audio, { id: 'UP1', voice: true });
  setWhatsAppSender(undefined);
  Object.assign(config.meta, { phoneNumberId: '', accessToken: '' });
});

test('what is said aloud: no stars, pictures or links; long texts end at a sentence', () => {
  assert.equal(spokenText('*Hello* 🙏\n\nSee https://x.in/a now'), 'Hello. See now');
  assert.ok(spokenText('One sentence here. '.repeat(80)).length <= 600);
  assert.equal(oggSeconds(ogg(12)), 12);
  assert.equal(oggSeconds(Buffer.from('webm')), undefined);
});

test('the AI usage page shows how much of the free amount is used', async () => {
  const d = await (await fetch(`${base}/admin/api/ai/usage`)).json();
  assert.equal(d.voice.keySet, true);
  assert.ok(d.voice.month.seconds > 0 && d.voice.month.letters > 0 && d.voice.month.heard > 0);
});
