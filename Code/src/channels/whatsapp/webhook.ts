// Meta webhook: GET = subscription check, POST = incoming messages (signed with the app secret).
import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { type Router } from 'express';
import { background } from '../../background.js';
import { config } from '../../config.js';
import { handleInbound } from '../../messaging/inbox.js';
import { normalizePhone, type Inbound } from '../../messaging/types.js';
import { voiceOn } from '../../services/voice.js';
import { downloadMedia, showTyping, whatsappConfigured } from './client.js';

export function validSignature(rawBody: Buffer, header: string | undefined, secret: string): boolean {
  if (!secret || !header?.startsWith('sha256=')) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(rawBody).digest('hex'), 'hex');
  const given = Buffer.from(header.slice(7), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

type PendingImage = { mediaId: string; mime?: string };

/** Pure: Meta payload -> our Inbound messages (images still need downloading). */
export function parseWebhook(body: any, phoneNumberId: string): Array<Inbound | (Omit<Inbound, 'kind'> & { kind: 'pending_image' } & PendingImage)> {
  const out: any[] = [];
  for (const entry of body?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const v = change?.value;
      if (change?.field !== 'messages' || !v?.messages) continue; // delivery statuses etc. are ignored
      if (phoneNumberId && v.metadata?.phone_number_id && v.metadata.phone_number_id !== phoneNumberId) continue;
      const names = new Map<string, string>((v.contacts ?? []).map((c: any) => [c.wa_id, c.profile?.name]));
      for (const m of v.messages) {
        let phone: string;
        try { phone = normalizePhone(String(m.from)); } catch { continue; }
        const common = { phone, channel: 'whatsapp' as const, externalId: m.id, profileName: names.get(m.from) };
        switch (m.type) {
          case 'text':
            out.push({ ...common, kind: 'text', text: String(m.text?.body ?? '') });
            break;
          case 'interactive': {
            const r = m.interactive?.button_reply ?? m.interactive?.list_reply;
            out.push(r ? { ...common, kind: 'choice', id: r.id, title: r.title } : { ...common, kind: 'unsupported', type: `interactive:${m.interactive?.type}` });
            break;
          }
          case 'button': // quick-reply button on a template
            out.push({ ...common, kind: 'choice', id: m.button?.payload, title: m.button?.text });
            break;
          case 'location':
            out.push({ ...common, kind: 'location', lat: m.location?.latitude, lng: m.location?.longitude, name: m.location?.name, address: m.location?.address });
            break;
          case 'contacts': { // shared from the phone book: the first card that has a number
            const c = (m.contacts ?? []).find((x: any) => x?.phones?.length);
            const p = c?.phones?.find((x: any) => x?.wa_id || x?.phone);
            const name = String(c?.name?.formatted_name ?? [c?.name?.first_name, c?.name?.last_name].filter(Boolean).join(' ') ?? '').trim();
            out.push(p ? { ...common, kind: 'contact', name: name.slice(0, 60), number: String(p.wa_id || p.phone).slice(0, 30) } : { ...common, kind: 'unsupported', type: 'contacts' });
            break;
          }
          case 'image':
            out.push({ ...common, kind: 'pending_image', mediaId: m.image?.id, mime: m.image?.mime_type, caption: m.image?.caption });
            break;
          case 'audio': // a voice note ("audio/ogg; codecs=opus")
            out.push(m.audio?.id ? { ...common, kind: 'pending_image', asAudio: true, mediaId: m.audio.id, mime: m.audio.mime_type } : { ...common, kind: 'unsupported', type: 'audio' });
            break;
          case 'document': // only PDFs (company certificates); other files are not opened
            out.push(m.document?.mime_type === 'application/pdf'
              ? { ...common, kind: 'pending_image', asDocument: true, mediaId: m.document?.id, mime: 'application/pdf', filename: m.document?.filename, caption: m.document?.caption }
              : { ...common, kind: 'unsupported', type: 'document' });
            break;
          default:
            out.push({ ...common, kind: 'unsupported', type: String(m.type) });
        }
      }
    }
  }
  return out;
}

async function processWebhook(body: any): Promise<void> {
  for (const item of parseWebhook(body, config.meta.phoneNumberId)) {
    let inbound: Inbound;
    if (item.kind === 'pending_image') {
      const { mediaId, mime, kind, asDocument, asAudio, filename, ...rest } = item as any;
      if (asAudio && !voiceOn()) inbound = { ...rest, kind: 'unsupported', type: 'audio' }; // nobody could listen to it: not fetched
      else try {
        const file = await downloadMedia(mediaId, mime);
        inbound = asAudio ? { ...rest, kind: 'audio', file, mime } : asDocument ? { ...rest, kind: 'document', file, mime, filename } : { ...rest, kind: 'image', file, mime };
      } catch (e: any) {
        console.error('Download failed:', e.message);
        inbound = { ...rest, kind: 'unsupported', type: asAudio ? 'audio_download_failed' : 'image_download_failed' };
      }
    } else {
      inbound = item as Inbound;
    }
    if (inbound.externalId && whatsappConfigured()) void showTyping(inbound.externalId).catch(() => {}); // only a nicety: never holds up the answer
    await handleInbound(inbound);
  }
}

export function webhookRouter(): Router {
  const r = express.Router();

  r.get('/webhook', (req, res) => {
    const ok = req.query['hub.mode'] === 'subscribe' && config.meta.verifyToken && req.query['hub.verify_token'] === config.meta.verifyToken;
    if (ok) res.status(200).send(String(req.query['hub.challenge'] ?? ''));
    else res.sendStatus(403);
  });

  r.post('/webhook', express.raw({ type: '*/*', limit: '2mb' }), (req, res) => {
    if (!config.meta.appSecret) { res.status(503).send('META_APP_SECRET not set'); return; }
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!validSignature(raw, req.get('x-hub-signature-256'), config.meta.appSecret)) { res.sendStatus(401); return; }
    let body: unknown;
    try { body = JSON.parse(raw.toString('utf8')); } catch { res.sendStatus(400); return; }
    res.sendStatus(200); // acknowledge fast; Meta retries slow or failed deliveries
    background(processWebhook(body), 'Webhook processing');
  });

  return r;
}
