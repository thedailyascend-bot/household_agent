// Meta WhatsApp Cloud API: turns our Outbound model into Graph API calls.
// Not yet tested against Meta (keys come later): only against the payload shapes in Meta's docs.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config, filesDir, uploadsDir } from '../../config.js';
import type { Outbound } from '../../messaging/types.js';

export const whatsappConfigured = (): boolean => !!(config.meta.phoneNumberId && config.meta.accessToken);

const graph = (p: string) => `https://graph.facebook.com/${config.meta.graphVersion}/${p}`;
const auth = () => ({ Authorization: `Bearer ${config.meta.accessToken}` });

export function toGraphPayload(to: string, m: Outbound, mediaId?: string): Record<string, unknown> {
  const base = { messaging_product: 'whatsapp', recipient_type: 'individual', to };
  const extras = (x: { header?: string; footer?: string }) => ({
    ...(x.header ? { header: { type: 'text', text: x.header } } : {}),
    ...(x.footer ? { footer: { text: x.footer } } : {}),
  });
  switch (m.kind) {
    case 'text':
      return { ...base, type: 'text', text: { body: m.text, preview_url: false } };
    case 'buttons':
      return { ...base, type: 'interactive', interactive: {
        type: 'button', body: { text: m.text }, ...extras(m),
        ...(m.headerImage && mediaId ? { header: { type: 'image', image: { id: mediaId } } } : {}),
        action: { buttons: m.buttons.map((b) => ({ type: 'reply', reply: { id: b.id, title: b.title } })) },
      } };
    case 'list':
      return { ...base, type: 'interactive', interactive: {
        type: 'list', body: { text: m.text }, ...extras(m),
        action: { button: m.buttonLabel, sections: m.sections.map((s) => ({
          ...(s.title ? { title: s.title } : {}),
          rows: s.rows.map((r) => ({ id: r.id, title: r.title, ...(r.description ? { description: r.description } : {}) })),
        })) },
      } };
    case 'location_request':
      return { ...base, type: 'interactive', interactive: { type: 'location_request_message', body: { text: m.text }, action: { name: 'send_location' } } };
    case 'location':
      return { ...base, type: 'location', location: { latitude: m.lat, longitude: m.lng, name: m.name, address: m.address } };
    case 'image':
      return { ...base, type: 'image', image: { ...(mediaId ? { id: mediaId } : { link: m.url }), caption: m.caption } };
    case 'document':
      return { ...base, type: 'document', document: { ...(mediaId ? { id: mediaId } : { link: m.url }), filename: m.filename, caption: m.caption } };
    case 'template':
      return { ...base, type: 'template', template: {
        name: m.name, language: { code: m.lang },
        components: [
          ...(m.params.length ? [{ type: 'body', parameters: m.params.map((p) => ({ type: 'text', text: p })) }] : []),
          // Quick-reply payloads come back as the button id, the same as an interactive reply.
          ...(m.buttons ?? []).map((b, i) => ({ type: 'button', sub_type: 'quick_reply', index: String(i), parameters: [{ type: 'payload', payload: b.id }] })),
        ],
      } };
  }
}

const MIME: Record<string, string> = { '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

/** Uploads a local file (property photo, PDF sheet) to Meta and returns its media id. */
async function uploadMedia(file: string): Promise<string> {
  const name = path.basename(file);
  const type = MIME[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', type);
  form.append('file', new Blob([readFileSync(path.join(filesDir(), name))], { type }), name);
  const res = await fetch(graph(`${config.meta.phoneNumberId}/media`), { method: 'POST', headers: auth(), body: form, signal: AbortSignal.timeout(60000) });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok || !body.id) throw new Error(`Media upload ${res.status}: ${body?.error?.message ?? 'no id returned'}`);
  return String(body.id);
}

export async function sendWhatsApp(to: string, m: Outbound): Promise<string> {
  if (!whatsappConfigured()) throw new Error('WhatsApp is not configured (Meta keys not set)');
  const mediaId = (m.kind === 'image' || m.kind === 'document') && m.file ? await uploadMedia(m.file)
    : m.kind === 'buttons' && m.headerImage ? await uploadMedia(m.headerImage) : undefined;
  const res = await fetch(graph(`${config.meta.phoneNumberId}/messages`), {
    method: 'POST',
    headers: { ...auth(), 'Content-Type': 'application/json' },
    body: JSON.stringify(toGraphPayload(to, m, mediaId)),
    signal: AbortSignal.timeout(15000),
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Meta ${res.status}: ${body?.error?.message ?? 'unknown error'} (code ${body?.error?.code ?? '?'})`);
  return String(body?.messages?.[0]?.id ?? '');
}

/** Blue ticks and "typing..." under their message until our answer arrives (Meta ends it after 25 seconds). */
export async function showTyping(messageId: string): Promise<void> {
  await fetch(graph(`${config.meta.phoneNumberId}/messages`), {
    method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: messageId, typing_indicator: { type: 'text' } }),
  });
}

const EXT: Record<string, string> = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf' };

/** Downloads an incoming photo (ID, selfie, signboard) into the uploads folder. Returns the file name. */
export async function downloadMedia(mediaId: string, mime?: string): Promise<string> {
  const meta = await fetch(graph(mediaId), { headers: auth(), signal: AbortSignal.timeout(15000) });
  const info: any = await meta.json().catch(() => ({}));
  if (!meta.ok || !info.url) throw new Error(`Media lookup failed: HTTP ${meta.status}`);
  const file = await fetch(info.url, { headers: auth(), signal: AbortSignal.timeout(30000) });
  if (!file.ok) throw new Error(`Media download failed: HTTP ${file.status}`);
  const name = `wa-${randomUUID()}${EXT[mime ?? info.mime_type] ?? '.bin'}`;
  mkdirSync(uploadsDir(), { recursive: true });
  writeFileSync(path.join(uploadsDir(), name), Buffer.from(await file.arrayBuffer()));
  return name;
}
