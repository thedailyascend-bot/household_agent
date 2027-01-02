// Phase 0 check: confirms every key in .env works, without printing any secret.
import { accessSync, constants, mkdirSync } from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { closeDb, getDb } from '../db/index.js';
import { migrate } from '../db/migrate.js';
import { VOICES } from '../services/voice.js';

// LATER = key deliberately added later; does not fail the check.
type Result = { name: string; status: 'OK' | 'LATER' | 'FAIL'; detail: string };

async function getJson(url: string, headers: Record<string, string>) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, body: body as any };
}

const missing = (name: string, vars: string[]): Result => ({ name, status: 'LATER', detail: `not set yet: ${vars.join(', ')}` });

async function checkMeta(): Promise<Result> {
  const m = config.meta;
  const empty = Object.entries({ META_PHONE_NUMBER_ID: m.phoneNumberId, META_WABA_ID: m.wabaId, META_ACCESS_TOKEN: m.accessToken, META_APP_SECRET: m.appSecret })
    .filter(([, v]) => !v).map(([k]) => k);
  if (empty.length) return missing('Meta WhatsApp', empty);
  const base = `https://graph.facebook.com/${m.graphVersion}`;
  const auth = { Authorization: `Bearer ${m.accessToken}` };
  const phone = await getJson(`${base}/${m.phoneNumberId}?fields=display_phone_number,verified_name,quality_rating`, auth);
  if (!phone.ok) return { name: 'Meta WhatsApp', status: 'FAIL', detail: `phone number: HTTP ${phone.status} ${phone.body?.error?.message ?? ''}` };
  const waba = await getJson(`${base}/${m.wabaId}?fields=name`, auth);
  if (!waba.ok) return { name: 'Meta WhatsApp', status: 'FAIL', detail: `WABA: HTTP ${waba.status} ${waba.body?.error?.message ?? ''}` };
  const debug = await getJson(`${base}/debug_token?input_token=${encodeURIComponent(m.accessToken)}`, auth);
  const exp = debug.body?.data?.expires_at;
  const tokenNote = exp === 0 ? 'token never expires' : exp ? `token expires ${new Date(exp * 1000).toISOString()} - make a permanent system-user token` : 'token expiry unknown';
  return { name: 'Meta WhatsApp', status: 'OK', detail: `${phone.body.display_phone_number} "${phone.body.verified_name}", WABA "${waba.body.name}", ${tokenNote}` };
}

async function checkAnthropic(): Promise<Result> {
  const a = config.anthropic;
  if (!a.apiKey) return missing('Anthropic', ['ANTHROPIC_API_KEY']);
  const r = await getJson(`https://api.anthropic.com/v1/models/${a.model}`, { 'x-api-key': a.apiKey, 'anthropic-version': '2023-06-01' });
  if (!r.ok) return { name: 'Anthropic', status: 'FAIL', detail: `HTTP ${r.status} ${r.body?.error?.message ?? ''}` };
  return { name: 'Anthropic', status: 'OK', detail: `model ${r.body.id} available` };
}

/** Asks only for the list of voices, which uses none of the free amount. */
async function checkVoice(): Promise<Result> {
  const name = 'Voice (Azure)';
  if (!config.voice.apiKey) return missing(name, ['AZURE_SPEECH_KEY']);
  const r = await getJson(`https://${config.voice.region}.tts.speech.microsoft.com/cognitiveservices/voices/list`, { 'Ocp-Apim-Subscription-Key': config.voice.apiKey });
  if (!r.ok) return { name, status: 'FAIL', detail: `HTTP ${r.status}: check the key, and that the region is the one of the Speech resource (${config.voice.region})` };
  const gone = Object.values(VOICES).filter((v) => !(r.body as any[]).some((x) => x.ShortName === v));
  return gone.length ? { name, status: 'FAIL', detail: `voice not found in ${config.voice.region}: ${gone.join(', ')}` } : { name, status: 'OK', detail: `key accepted in ${config.voice.region}, Tamil and English voices found` };
}

async function checkRazorpay(): Promise<Result> {
  const r = config.razorpay;
  if (!r.keyId || !r.keySecret) return missing('Razorpay', ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET'].filter((k, i) => ![r.keyId, r.keySecret][i]));
  if (!r.keyId.startsWith('rzp_test_')) return { name: 'Razorpay', status: 'FAIL', detail: 'key is not a test-mode key (must start with rzp_test_) - no real money in the demo' };
  const basic = Buffer.from(`${r.keyId}:${r.keySecret}`).toString('base64');
  const res = await getJson('https://api.razorpay.com/v1/orders?count=1', { Authorization: `Basic ${basic}` });
  if (!res.ok) return { name: 'Razorpay', status: 'FAIL', detail: `HTTP ${res.status} ${res.body?.error?.description ?? ''}` };
  return { name: 'Razorpay', status: 'OK', detail: 'test-mode keys accepted' };
}

async function checkDatabase(): Promise<Result> {
  const db = await getDb();
  await migrate();
  const v = await db.query<{ v: string }>("select split_part(version(), ' ', 2) as v");
  const gis = await db.query<{ v: string }>('select postgis_lib_version() as v');
  // Ambattur OT -> Ambattur Estate, should be roughly 2-3 km
  const d = await db.query<{ m: number }>(
    'select round(st_distance(st_makepoint(80.1548, 13.1143)::geography, st_makepoint(80.1689, 13.0982)::geography))::int as m',
  );
  const where = db.kind === 'pglite' ? `local PGlite at ${path.resolve(config.dataDir, 'pgdata')}` : 'remote Postgres';
  return { name: 'Database', status: 'OK', detail: `${where}, Postgres ${v.rows[0].v}, PostGIS ${gis.rows[0].v}, test distance ${d.rows[0].m} m` };
}

async function checkStorage(): Promise<Result> {
  const s = config.supabase;
  if (!s.url || !s.serviceRoleKey) {
    const dir = path.resolve(config.dataDir, 'uploads');
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
    return { name: 'File storage', status: 'OK', detail: `local folder ${dir}` };
  }
  const r = await getJson(`${s.url}/storage/v1/bucket`, { apikey: s.serviceRoleKey, Authorization: `Bearer ${s.serviceRoleKey}` });
  if (!r.ok) return { name: 'Supabase storage', status: 'FAIL', detail: `HTTP ${r.status} ${r.body?.message ?? ''}` };
  return { name: 'Supabase storage', status: 'OK', detail: `${Array.isArray(r.body) ? r.body.length : 0} bucket(s)` };
}

const checks = [checkMeta, checkAnthropic, checkVoice, checkRazorpay, checkDatabase, checkStorage];
const results = await Promise.all(checks.map((c) => c().catch((e: any): Result => ({ name: c.name.replace('check', ''), status: 'FAIL', detail: e.message }))));

console.log(`\n${config.agentName} - ${config.launchArea} - setup check\n`);
for (const r of results) console.log(`${r.status.padEnd(8)} ${r.name.padEnd(18)} ${r.detail}`);
console.log(`\nWebhook verify token is ${config.meta.verifyToken ? 'set' : 'MISSING'}; billing is ${config.billingEnabled ? 'ON' : 'off'}.`);
await closeDb();
process.exitCode = results.some((r) => r.status === 'FAIL') ? 1 : 0;
