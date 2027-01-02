// Every outgoing message goes through send(): validate -> 24-hour window rule -> channel -> log.
import { clock } from '../clock.js';
import { getDb } from '../db/index.js';
import { bus } from '../events.js';
import { type Contact, getContact, insideWindow } from './contacts.js';
import type { Outbound } from './types.js';
import { validateOutbound } from './validate.js';

export type SendStatus = 'sent' | 'failed' | 'blocked_window' | 'quiet';
export type WhatsAppSender = (phone: string, msg: Outbound) => Promise<string>; // returns Meta message id

let whatsappSender: WhatsAppSender | undefined;

/** Set by the WhatsApp channel at startup; tests inject a fake. */
export function setWhatsAppSender(sender: WhatsAppSender | undefined): void {
  whatsappSender = sender;
}

/** Looks at the answer to what a person just sent, before it goes out (conversation/readFirst.ts). */
export type BeforeReply = (phone: string, msg: Outbound, aboutOther: boolean) => Promise<Outbound>;
let beforeReply: BeforeReply | undefined;
export function setBeforeReply(h: BeforeReply | undefined): void { beforeReply = h; }

/** What to send right after a written answer: the same words spoken (conversation/voiceNotes.ts). */
export type AfterReply = (phone: string, msg: Outbound, aboutOther: boolean) => Promise<Outbound | undefined>;
let afterReply: AfterReply | undefined;
export function setAfterReply(h: AfterReply | undefined): void { afterReply = h; }

/** A template inside the window (or on the simulator) goes out free as plain buttons/text. */
function asSessionMessage(m: Extract<Outbound, { kind: 'template' }>): Outbound {
  return m.buttons?.length ? { kind: 'buttons', text: m.fallbackText, buttons: m.buttons } : { kind: 'text', text: m.fallbackText };
}

export interface StoredMessage {
  id: number;
  phone: string;
  direction: 'in' | 'out';
  channel: string;
  kind: string;
  body: any;
  status: string;
  error: string | null;
  created_at: Date;
}

export async function storeMessage(row: Omit<StoredMessage, 'id' | 'created_at'> & { externalId?: string; aboutRef?: string }): Promise<StoredMessage | undefined> {
  const db = await getDb();
  const r = await db.query<StoredMessage>(
    `insert into messages (phone, direction, channel, kind, body, external_id, status, error, created_at, about_ref)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (external_id) do nothing
     returning id, phone, direction, channel, kind, body, status, error, created_at`,
    [row.phone, row.direction, row.channel, row.kind, JSON.stringify(row.body), row.externalId ?? null, row.status, row.error, clock.now(), row.aboutRef ?? null],
  );
  const stored = r.rows[0];
  if (stored) bus.emit('message', stored);
  return stored; // undefined = duplicate external id
}

/**
 * opts.aboutRef: the contact ref of ANOTHER person whose details this message carries (name, number, pin).
 * If that person deletes their data, the message is blanked in this chat too.
 * opts.unasked: something we send on our own (a follow-up, a weekly note). Not sent to someone who said
 * "stop messaging me" (messaging/quiet.ts).
 */
export async function send(phone: string, prepared: Outbound, opts: { aboutRef?: string; unasked?: boolean } = {}): Promise<SendStatus> {
  validateOutbound(prepared);
  const contact = await getContact(phone);
  if (!contact) throw new Error(`Unknown contact ${phone}`);

  if (opts.unasked && contact.quiet_since) return 'quiet';

  const msg = beforeReply ? await beforeReply(phone, prepared, !!opts.aboutRef) : prepared;
  const inWindow = insideWindow(contact);
  const isTemplate = msg.kind === 'template';
  // Simulated phones have no Meta template approval, so templates always show as their fallback.
  const out: Outbound = isTemplate && (inWindow || contact.channel === 'sim') ? asSessionMessage(msg) : msg;

  const status = await deliver(contact, out, inWindow || isTemplate, opts.aboutRef);
  if (status === 'sent' && afterReply && !isTemplate) {
    try {
      const extra = await afterReply(phone, out, !!opts.aboutRef);
      if (extra) { validateOutbound(extra); await deliver(contact, extra, inWindow); }
    } catch (e) { console.warn('Reply not spoken:', (e as Error).message); } // the written answer has gone out already
  }
  return status;
}

/** To the phone, and into the chat's log. */
async function deliver(contact: Contact, out: Outbound, mayGo: boolean, aboutRef?: string): Promise<SendStatus> {
  const phone = contact.phone;
  let status: SendStatus = 'sent';
  let error: string | null = null;
  let externalId: string | undefined;

  if (!mayGo) {
    status = 'blocked_window';
    error = 'Outside the 24-hour window: only an approved template can be sent';
  } else if (contact.channel === 'whatsapp') {
    try {
      if (!whatsappSender) throw new Error('WhatsApp is not configured (Meta keys not set)');
      externalId = (await whatsappSender(phone, out)) || undefined; // '' would collide on the unique index
    } catch (e: any) {
      status = 'failed';
      error = String(e.message).slice(0, 1000);
    }
  }
  if (status !== 'sent') console.warn(`Message to ${contact.ref} ${status}: ${error}`);
  if (status === 'failed' && !/not configured/i.test(String(error ?? ''))) void import('../ops/teamAlerts.js').then((m) => m.raiseTeamAlert('send_failed', `send_failed:${m.istHour()}`,
    'WhatsApp messages failed to send', String(error ?? '').slice(0, 200)));
  await storeMessage({ phone, direction: 'out', channel: contact.channel, kind: out.kind, body: out, status, error, externalId, aboutRef });
  return status;
}
