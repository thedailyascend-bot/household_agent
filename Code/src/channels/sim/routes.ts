// Web simulator API (localhost only): fake phones that go through the exact same inbox/outbox as WhatsApp.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import express, { type Router } from 'express';
import { backToRealTime, clock, loadClock } from '../../clock.js';
import { config, filesDir, uploadsDir } from '../../config.js';
import { audit } from '../../audit.js';
import { currentAdmin } from '../../admin/auth.js';
import { getDb } from '../../db/index.js';
import { bus } from '../../events.js';
import { skipAndRun } from '../../jobs/queue.js';
import { getContact, upsertContact } from '../../messaging/contacts.js';
import { handleInbound } from '../../messaging/inbox.js';
import { normalizePhone, type InboundContent } from '../../messaging/types.js';
import { voiceOn } from '../../services/voice.js';
import { addReadyPerson, checkReady, newSimContact, readyOptions, type ReadyInput } from './ready.js';
import { fromRoot } from '../../paths.js';

const page = fromRoot('public', 'sim.html');
const IMAGE_TYPES: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };

// Plain names for the timers the app sets, shown in the simulator's "Up next" list.
const TIMER: Record<string, string> = {
  'request.round_timeout': 'No reply yet: ask the next 3 people',
  'request.pick_timeout': "Customer's time to pick ends: best one is chosen",
  'request.followup': '24-hour check-in: how did it go?',
  'lead.followup': 'Property lead check-in',
  'listing.expire': 'Property listing expires',
  'member.reinstate': 'Paused member comes back',
  'admin.deadline': 'Team deadline (review or appeal)',
  'billing.switch_on': 'Billing switches on',
  'billing.daily': 'Daily billing run',
  'privacy.retention': 'Daily automatic deletion',
  'reports.monthly': 'Monthly reports to members',
};

/** App time, how far ahead of real time it is, and the next timers due. */
async function clockState() {
  const db = await getDb();
  const next = (await db.query<{ id: string; type: string; run_at: Date }>(
    "select id, type, run_at from jobs where status = 'pending' order by run_at, id limit 8")).rows;
  return {
    now: clock.now(), offsetMs: clock.offsetMs(),
    upcoming: next.map((j) => ({ id: Number(j.id), type: j.type, label: TIMER[j.type] ?? j.type, runAt: j.run_at })),
  };
}

export function simRouter(): Router {
  const r = express.Router();
  r.use(express.json({ limit: '8mb' }));

  r.get('/sim', (_req, res) => { res.sendFile(page); });

  // Listing photos and PDF sheets sent to simulated phones.
  r.get('/sim/files/:file', (req, res) => {
    const file = path.join(filesDir(), path.basename(req.params.file));
    if (existsSync(file)) res.sendFile(file); else res.sendStatus(404);
  });

  r.get('/sim/media/:file', (req, res) => {
    const file = path.join(uploadsDir(), path.basename(req.params.file));
    if (existsSync(file)) res.sendFile(file); else res.sendStatus(404);
  });

  r.get('/sim/api/phones', async (_req, res) => {
    const db = await getDb();
    const rows = await db.query(
      `select c.phone, c.channel, c.display_name, c.lang, c.created_at,
              (select count(*)::int from messages m where m.phone = c.phone) as messages,
              (select s.flow from conversation_state s where s.phone = c.phone) as flow,
              (select json_agg(json_build_object('role', m.role, 'status', m.status, 'category', cat.name_en, 'area', m.location_name) order by m.id)
                 from members m left join categories cat on cat.id = m.category_id where m.phone = c.phone) as members
       from contacts c where c.channel = 'sim' order by c.created_at`, // real chats: dashboard only (views are logged)
    );
    res.json(rows.rows);
  });

  r.get('/sim/api/ready-options', async (_req, res) => { res.json(await readyOptions()); });

  r.post('/sim/api/phones', async (req, res) => {
    const name = String(req.body?.name ?? '').trim().slice(0, 40) || 'Test user';
    // Ready-made person: a member who is already verified (or a blank customer), on a new simulated number.
    if (req.body?.as) {
      const x: ReadyInput = { name, as: req.body.as, category: req.body.category, place: req.body.place, business: String(req.body.business ?? '').trim().slice(0, 60) || undefined,
        jobs: String(req.body.jobs ?? '').trim().slice(0, 120) || undefined };
      const bad = await checkReady(x);
      if (bad) { res.status(400).json({ error: bad }); return; }
      res.json(await addReadyPerson(x));
      return;
    }
    let phone: string;
    if (req.body?.phone) {
      try { phone = normalizePhone(String(req.body.phone)); } catch (e: any) { res.status(400).json({ error: e.message }); return; }
      const existing = await getContact(phone);
      if (existing?.channel === 'whatsapp') { res.status(409).json({ error: 'That number is a real WhatsApp phone' }); return; }
    } else {
      res.json(await newSimContact(name));
      return;
    }
    res.json(await upsertContact(phone, 'sim', name));
  });

  r.get('/sim/api/phones/:phone/messages', async (req, res) => {
    if ((await getContact(req.params.phone))?.channel !== 'sim') { res.status(404).json({ error: 'No such simulated phone' }); return; }
    const db = await getDb();
    const rows = await db.query(
      'select id, phone, direction, channel, kind, body, status, error, created_at from messages where phone = $1 order by id',
      [req.params.phone],
    );
    res.json(rows.rows);
  });

  // A simulated phone sends something: text, a button/list choice, a location or a photo.
  r.post('/sim/api/phones/:phone/inbound', async (req, res) => {
    const contact = await getContact(req.params.phone);
    if (!contact || contact.channel !== 'sim') { res.status(404).json({ error: 'No such simulated phone' }); return; }
    const b = req.body ?? {};
    let content: InboundContent;
    switch (b.kind) {
      case 'text':
        if (!String(b.text ?? '').trim()) { res.status(400).json({ error: 'Empty message' }); return; }
        content = { kind: 'text', text: String(b.text).slice(0, 4096) };
        break;
      case 'choice':
        content = { kind: 'choice', id: String(b.id), title: String(b.title ?? '') };
        break;
      case 'location':
        if (!(Math.abs(b.lat) <= 90 && Math.abs(b.lng) <= 180)) { res.status(400).json({ error: 'Bad location' }); return; }
        content = { kind: 'location', lat: Number(b.lat), lng: Number(b.lng), name: b.name, address: b.address };
        break;
      case 'contact': {
        const name = String(b.name ?? '').trim(), number = String(b.number ?? '').trim();
        if (!name || name.length > 60 || !number || number.length > 30) { res.status(400).json({ error: 'A contact needs a name and a phone number' }); return; }
        content = { kind: 'contact', name, number };
        break;
      }
      case 'image': {
        const m = /^data:(image\/[a-z]+);base64,(.+)$/.exec(String(b.dataUrl ?? ''));
        if (!m || !IMAGE_TYPES[m[1]]) { res.status(400).json({ error: 'Send a JPEG, PNG or WebP image' }); return; }
        const buf = Buffer.from(m[2], 'base64');
        if (buf.length > 5 * 1024 * 1024) { res.status(400).json({ error: 'Image over 5 MB' }); return; }
        const file = `sim-${randomUUID()}${IMAGE_TYPES[m[1]]}`;
        mkdirSync(uploadsDir(), { recursive: true });
        writeFileSync(path.join(uploadsDir(), file), buf);
        content = { kind: 'image', file, mime: m[1], caption: b.caption };
        break;
      }
      case 'document': { // a PDF (company certificates)
        const m = /^data:application\/pdf;base64,(.+)$/.exec(String(b.dataUrl ?? ''));
        if (!m) { res.status(400).json({ error: 'Send a PDF file' }); return; }
        const buf = Buffer.from(m[1], 'base64');
        if (buf.length > 5 * 1024 * 1024) { res.status(400).json({ error: 'PDF over 5 MB' }); return; }
        const file = `sim-${randomUUID()}.pdf`;
        mkdirSync(uploadsDir(), { recursive: true });
        writeFileSync(path.join(uploadsDir(), file), buf);
        content = { kind: 'document', file, mime: 'application/pdf', filename: String(b.filename ?? 'document.pdf').slice(0, 80) };
        break;
      }
      case 'voice': { // a voice note recorded in the browser; with no speech key it arrives as on WhatsApp, unheard
        const m = /^data:(audio\/[a-z0-9.+-]+)(?:;[^,]*)?;base64,(.+)$/.exec(String(b.dataUrl ?? ''));
        if (!m || !voiceOn()) { content = { kind: 'unsupported', type: 'audio' }; break; }
        const ext = ({ 'audio/ogg': '.ogg', 'audio/wav': '.wav' } as Record<string, string>)[m[1]!];
        if (!ext) { res.status(400).json({ error: 'That sound format is not supported' }); return; }
        const buf = Buffer.from(m[2]!, 'base64');
        if (buf.length > 5 * 1024 * 1024) { res.status(400).json({ error: 'Voice note over 5 MB' }); return; }
        const file = `sim-${randomUUID()}${ext}`;
        mkdirSync(uploadsDir(), { recursive: true });
        writeFileSync(path.join(uploadsDir(), file), buf);
        content = { kind: 'audio', file, mime: m[1] };
        break;
      }
      default:
        res.status(400).json({ error: 'Unknown kind' });
        return;
    }
    await handleInbound({ ...content, phone: contact.phone, channel: 'sim' });
    res.json({ ok: true });
  });

  r.get('/sim/api/clock', async (_req, res) => { res.json(await clockState()); });

  // Time-skip from the simulator: by minutes, or straight to an upcoming timer (it then runs).
  r.post('/sim/api/clock/skip', async (req, res) => {
    let ms: number;
    if (req.body?.untilJob) {
      const db = await getDb();
      const j = (await db.query<{ run_at: Date }>("select run_at from jobs where id = $1 and status = 'pending'", [Number(req.body.untilJob)])).rows[0];
      if (!j) { res.status(404).json({ error: 'That timer has already run or was cancelled' }); return; }
      ms = Math.max(1000, new Date(j.run_at).getTime() - clock.now().getTime() + 1000);
    } else {
      const minutes = Number(req.body?.minutes);
      if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 400 * 24 * 60) { res.status(400).json({ error: 'minutes must be 1 to 576000' }); return; }
      ms = minutes * 60_000;
    }
    const ran = await skipAndRun(ms);
    let actor = 'simulator';
    try { actor = currentAdmin(); } catch { /* not signed in (tests) */ }
    await audit({ actor, action: 'admin.clock_skipped', reason: 'Demo time-skip (simulator)', data: { minutes: Math.round(ms / 60_000), jobsRun: ran } });
    res.json({ ...(await clockState()), jobsRun: ran });
  });

  r.post('/sim/api/clock/real', async (_req, res) => {
    const was = await backToRealTime();
    let actor = 'simulator';
    try { actor = currentAdmin(); } catch { /* not signed in (tests) */ }
    await audit({ actor, action: 'admin.clock_real', reason: 'Clock set back to real time (simulator)', data: { wasAheadMinutes: Math.round(was / 60_000) } });
    res.json(await clockState());
  });

  // Live updates for the simulator page (Server-Sent Events).
  r.get('/sim/api/events', (req, res) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    if (config.serverless) { streamFromDb(req, res).catch((e) => { console.error('Live updates:', e.message); res.end(); }); return; }
    const sendEvent = (type: string) => (data: unknown) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    const toPage = sendEvent('message');
    // Real WhatsApp messages are not streamed to this page; the dashboard gets only a "something changed" ping.
    const onMessage = (m: { channel: string; phone: string; id: number }) => toPage(m.channel === 'sim' ? m : { channel: m.channel, id: m.id });
    const onClock = sendEvent('clock');
    bus.on('message', onMessage);
    bus.on('clock', onClock);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => { clearInterval(ping); bus.off('message', onMessage); bus.off('clock', onClock); });
  });

  return r;
}

/**
 * Live updates on Vercel. A reply may be made by a different function instance than the one holding this
 * stream, so in-process events would miss it. Instead the stream looks for new message rows (and a moved
 * clock) every 1.5 s, and closes after about 50 s; the browser's EventSource reconnects by itself and sends
 * Last-Event-ID, so nothing is missed between connections.
 */
async function streamFromDb(req: express.Request, res: express.Response): Promise<void> {
  const db = await getDb();
  let closed = false;
  req.on('close', () => { closed = true; });
  const clockOffset = async () => String((await db.query<{ value: unknown }>("select value from settings where key = 'clock_offset_ms'")).rows[0]?.value ?? '0');
  let last = Number(req.get('last-event-id')) || 0;
  if (!last) last = Number((await db.query<{ id: number }>('select coalesce(max(id), 0) as id from messages')).rows[0].id);
  let offset = await clockOffset();
  res.write(`id: ${last}\nretry: 1000\n\n`); // sets Last-Event-ID even if no message comes before the reconnect
  const end = Date.now() + 50_000;
  while (!closed && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 1500));
    if (closed) break;
    const rows = (await db.query<{ id: number; phone: string; channel: string }>(
      'select id, phone, direction, channel, kind, body, status, error, created_at from messages where id > $1 order by id limit 200', [last])).rows;
    for (const m of rows) {
      last = Number(m.id);
      // Real WhatsApp messages are not streamed to this page; the dashboard gets only a "something changed" ping.
      res.write(`id: ${last}\nevent: message\ndata: ${JSON.stringify(m.channel === 'sim' ? m : { channel: m.channel, id: m.id })}\n\n`);
    }
    const now = await clockOffset();
    if (now !== offset) {
      offset = now;
      await loadClock(); // this instance's clock catches up too
      res.write(`event: clock\ndata: ${JSON.stringify({ now: clock.now().toISOString(), offsetMs: Number(now) })}\n\n`);
    }
  }
  res.end();
}
