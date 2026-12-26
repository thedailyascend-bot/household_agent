// Demo database, kept apart from the real one (Code\data). Everything here uses Code\demo-data.
//   npm run demo -- seed [--fresh]      fill demo-data with simulated, ID-verified workers and shops near the launch area
//   npm run demo -- start               run the server on demo-data (same ports as npm start: stop the real one first)
//   npm run demo -- admin add <name>    create YOUR admin in the demo database (the real one's admins do not carry over)
// The seed goes through the same chat flow and dashboard approval as a real member (no SQL inserts), using a
// temporary admin "demo-seed" that is disabled at the end; the legal log shows it approved the demo members.
// Simulated numbers are 91 90000 xxxxx and never receive real WhatsApp messages.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const DEMO_DIR = path.resolve(process.env.DEMO_DATA_DIR || 'demo-data');
const REAL_DIR = path.resolve('data');
const same = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const inside = (a: string, b: string) => same(a, b) || (process.platform === 'win32' ? a.toLowerCase() : a).startsWith((process.platform === 'win32' ? b.toLowerCase() : b) + path.sep);

if (inside(DEMO_DIR, REAL_DIR) || inside(REAL_DIR, DEMO_DIR)) {
  console.error(`Refusing: ${DEMO_DIR} is the real database folder (or contains it). The demo uses its own folder.`);
  process.exit(1);
}
// Must be set before config is loaded (dotenv never overrides a value that is already set). The online
// database settings are blanked too: with DATABASE_URL set, the app would otherwise use the REAL online database.
process.env.DATA_DIR = DEMO_DIR;
for (const k of ['DATABASE_URL', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) process.env[k] = '';
process.env.HH_DEMO = '1';
// The demo shows billing working end to end (test checkout only, no real money). The REAL server keeps
// whatever .env says (BILLING_ENABLED=false by default): set before dotenv, which never overrides it.
process.env.BILLING_ENABLED = 'true';
const MARKER = path.join(DEMO_DIR, 'DEMO-DATABASE.txt');

const CENTRE = { lat: 13.1143, lng: 80.1548 }; // Ambattur OT
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const GOOD_AT: Record<string, string> = {
  plumber: 'pipe leaks, bathroom fittings, motor repair', electrician: 'wiring, fan and light fitting, MCB faults', ac: 'AC service, gas filling, fridge repair',
  carpenter: 'door repair, hinges and locks, modular shelves', painter: 'wall painting, damp walls, wood polish',
};
const PEOPLE: { role: 'worker' | 'shop'; name: string; business?: string; cat: string; dLat: number; dLng: number; place: string }[] = [
  { role: 'worker', name: 'Ravi Kumar', cat: 'plumber', dLat: 0.002, dLng: 0.001, place: 'Ambattur OT' },
  { role: 'worker', name: 'Suresh Babu', cat: 'plumber', dLat: -0.004, dLng: 0.003, place: 'Ambattur Estate' },
  { role: 'worker', name: 'Arun Prakash', cat: 'plumber', dLat: 0.006, dLng: -0.002, place: 'Mogappair' },
  { role: 'worker', name: 'Senthil Murugan', cat: 'electrician', dLat: 0.001, dLng: 0.004, place: 'Ambattur OT' },
  { role: 'worker', name: 'Karthik Raja', cat: 'electrician', dLat: -0.003, dLng: -0.003, place: 'Padi' },
  { role: 'worker', name: 'Manikandan', cat: 'ac', dLat: 0.004, dLng: 0.002, place: 'Korattur' },
  { role: 'worker', name: 'Prabhu Das', cat: 'carpenter', dLat: -0.002, dLng: 0.005, place: 'Ambattur' },
  { role: 'shop', name: 'Lakshmi Narayanan', business: 'Sri Balaji Hardware', cat: 'hardware', dLat: 0.003, dLng: 0.001, place: 'Ambattur OT' },
  { role: 'shop', name: 'Murugan Pillai', business: 'Murugan Traders', cat: 'hardware', dLat: -0.005, dLng: 0.002, place: 'Ambattur' },
  { role: 'shop', name: 'Kavitha Ramesh', business: 'KR Electricals', cat: 'electrical', dLat: 0.002, dLng: -0.004, place: 'Ambattur OT' },
  { role: 'shop', name: 'Fathima Begum', business: 'Nalam Medicals', cat: 'medical', dLat: 0.001, dLng: 0.002, place: 'Ambattur OT' },
];

function liveLock(): string | undefined {
  if (!existsSync(DEMO_DIR)) return undefined;
  for (const f of [path.join(path.dirname(DEMO_DIR), `${path.basename(DEMO_DIR)}.lock`), ...readdirSync(DEMO_DIR).filter((x) => x.endsWith('.lock')).map((x) => path.join(DEMO_DIR, x))]) {
    if (!existsSync(f)) continue;
    const pid = Number(readFileSync(f, 'utf8'));
    try { if (pid) { process.kill(pid, 0); return f; } } catch { /* not running */ }
  }
  return undefined;
}

async function seed(fresh: boolean): Promise<void> {
  if (liveLock()) throw new Error('The demo server is running. Stop it first.');
  if (existsSync(DEMO_DIR) && readdirSync(DEMO_DIR).length) {
    if (!fresh) throw new Error(`${DEMO_DIR} already has demo data. Use "npm run demo -- seed --fresh" to wipe the DEMO data and start again.`);
    if (!existsSync(MARKER)) throw new Error(`Refusing to wipe ${DEMO_DIR}: it was not made by the demo seed (no DEMO-DATABASE.txt).`);
    rmSync(DEMO_DIR, { recursive: true, force: true });
  }
  mkdirSync(DEMO_DIR, { recursive: true });
  writeFileSync(MARKER, 'Demo database made by "npm run demo -- seed". Simulated people only. Safe to wipe with --fresh.\n');
  const { startServer } = await import('../server.js');
  const { getDb } = await import('../db/index.js');
  const { createAdmin } = await import('../admin/auth.js');
  const app = await startServer({ port: 0, webhookPort: 0, worker: false });
  const base = `http://localhost:${(app.local.address() as import('node:net').AddressInfo).port}`;
  const db = await getDb();
  try {
    const pw = randomBytes(18).toString('base64');
    await createAdmin('demo-seed', pw); // the folder is empty here, so this name is free
    const login = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ name: 'demo-seed', password: pw }) });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
    if (!cookie.startsWith('hh_session=')) throw new Error('The seed could not sign in.');
    const post = async (p: string, body: unknown) => {
      const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(`${p}: ${r.status} ${await r.text()}`);
      return r.json() as Promise<any>;
    };
    const say = (phone: string, body: unknown) => post(`/sim/api/phones/${phone}/inbound`, body);
    const step = async (phone: string) => (await db.query<{ flow: string | null; step: string | null }>('select flow, step from conversation_state where phone = $1', [phone])).rows[0];
    const catId = async (slug: string) => Number((await db.query<{ id: number }>('select id from categories where slug = $1', [slug])).rows[0].id);

    let made = 0;
    for (const p of PEOPLE) {
      const { phone } = await post('/sim/api/phones', { name: p.name.split(' ')[0] });
      await say(phone, { kind: 'text', text: 'hi' }); // -> English / Tamil buttons
      await say(phone, { kind: 'choice', id: 'consent:lang:en', title: 'English' }); // -> the short notice in English
      await say(phone, { kind: 'choice', id: 'consent:yes:en', title: 'I agree' });
      await say(phone, { kind: 'choice', id: 'menu:register', title: 'Join' });
      await say(phone, { kind: 'choice', id: `reg:role:${p.role}`, title: p.role });
      for (let i = 0; i < 20; i++) {
        const s = await step(phone);
        if (s?.flow !== 'register') break;
        const answer: Record<string, unknown> = {
          name: { kind: 'text', text: p.name },
          birth_year: { kind: 'text', text: '1988' },
          business: { kind: 'text', text: p.business ?? '-' },
          category: { kind: 'choice', id: `reg:cat:${await catId(p.cat)}`, title: p.cat },
          location: { kind: 'location', lat: CENTRE.lat + p.dLat, lng: CENTRE.lng + p.dLng, name: p.place },
          signboard: { kind: 'image', dataUrl: PNG },
          experience: { kind: 'text', text: String(3 + ((made * 5) % 14)) },
          about: { kind: 'text', text: GOOD_AT[p.cat] ?? '-' },
          reference: { kind: 'text', text: 'Selvam 98765 43210' },
          id_method: { kind: 'choice', id: 'reg:id:photo', title: 'photo' },
          id_type: { kind: 'choice', id: 'reg:idt:aadhaar_masked', title: 'Aadhaar' },
          id_photo: { kind: 'image', dataUrl: PNG },
          selfie: { kind: 'image', dataUrl: PNG },
          profile_photo: { kind: 'image', dataUrl: PNG },
          confirm: { kind: 'choice', id: 'reg:submit', title: 'Submit' },
        };
        const a = answer[s.step ?? ''];
        if (!a) throw new Error(`${p.name}: unexpected registration step "${s.step}"`);
        await say(phone, a);
      }
      const m = (await db.query<{ id: number; status: string }>('select id, status from members where phone = $1 and role = $2', [phone, p.role])).rows[0];
      if (m?.status !== 'pending_review') throw new Error(`${p.name}: registration did not reach the review queue (${m?.status ?? 'none'})`);
      const d = await post(`/admin/api/members/${m.id}/decision`, { decision: 'approve', ageConfirmed: true, idName: p.name.toUpperCase(), note: 'Demo member (simulated)' });
      if (d.status !== 'verified') throw new Error(`${p.name}: not verified`);
      made++;
      console.log(`  ${p.role === 'shop' ? `${p.business} (shop)` : `${p.name} (${p.cat})`} · +${phone} · ${p.place}`);
    }
    console.log(`\n${made} simulated members registered in chat and approved, in ${DEMO_DIR}`);
  } finally {
    await db.query("update admins set disabled_at = now() where name = 'demo-seed'");
    await db.query("delete from admin_sessions where admin_id in (select id from admins where name = 'demo-seed')");
    await app.stop();
  }
  console.log('Next: npm run demo -- admin add <yourname>   (once), then: npm run demo -- start');
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'seed') return seed(rest.includes('--fresh'));
  if (cmd === 'start') { await import('../index.js'); return; }
  if (cmd === 'admin') { process.argv = [process.argv[0], process.argv[1], ...rest]; await import('./admin.js'); return; }
  console.log('Usage: npm run demo -- seed [--fresh] | start | admin add <name>');
}

main().catch((e) => { console.error(e.message); process.exit(1); });
