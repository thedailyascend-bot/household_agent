// One message model for both channels (real WhatsApp and the web simulator).

export type Channel = 'whatsapp' | 'sim';

export interface Button { id: string; title: string }
export interface ListRow { id: string; title: string; description?: string }
export interface ListSection { title?: string; rows: ListRow[] }

export type Outbound =
  | { kind: 'text'; text: string }
  // headerImage: a photo above the text (file in the uploads folder), instead of a text header
  | { kind: 'buttons'; text: string; buttons: Button[]; header?: string; headerImage?: string; footer?: string }
  | { kind: 'list'; text: string; buttonLabel: string; sections: ListSection[]; header?: string; footer?: string }
  | { kind: 'location_request'; text: string }
  | { kind: 'location'; lat: number; lng: number; name?: string; address?: string }
  /** url: a public link; or file: a file in the files folder (uploaded to Meta for real phones). */
  | { kind: 'image'; url?: string; file?: string; caption?: string }
  /** A voice note (voice: true, Ogg Opus) or a plain sound; file = name in the uploads folder. Follows the same words in writing. */
  | { kind: 'audio'; file: string; voice: boolean }
  | { kind: 'document'; url?: string; file?: string; filename: string; caption?: string }
  /**
   * Meta-approved template, needed for real phones outside the 24-hour window (job alerts).
   * Inside the window, and on the simulator, it is delivered as fallbackText (+ buttons) instead, free.
   * `buttons` must match the template's quick-reply buttons, in order.
   */
  | { kind: 'template'; name: string; lang: string; params: string[]; fallbackText: string; buttons?: Button[] };

export type InboundContent =
  | { kind: 'text'; text: string }
  | { kind: 'choice'; id: string; title: string }          // reply button, list row or template quick reply
  | { kind: 'location'; lat: number; lng: number; name?: string; address?: string }
  | { kind: 'image'; file: string; mime?: string; caption?: string } // file = name in the uploads folder
  | { kind: 'document'; file: string; mime: string; filename?: string; caption?: string } // a PDF (company certificates)
  | { kind: 'audio'; file: string; mime?: string }           // a voice note; file = name in the uploads folder
  | { kind: 'contact'; name: string; number: string }        // a contact card shared from the phone book (first one)
  | { kind: 'unsupported'; type: string };

export type Inbound = InboundContent & {
  phone: string;
  channel: Channel;
  externalId?: string;
  profileName?: string;
};

/** Digits only, country code, no '+'. 10-digit Indian numbers get 91 added. */
export function normalizePhone(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  const phone = digits.length === 10 ? `91${digits}` : digits;
  if (!/^[0-9]{10,15}$/.test(phone)) throw new Error(`Invalid phone number: ${raw}`);
  return phone;
}
