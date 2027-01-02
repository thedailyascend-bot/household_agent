// WhatsApp's limits, enforced for BOTH channels, so anything that works in the simulator
// also works on a real phone. Sources: Meta docs for reply buttons and list messages
// (3 buttons, 20-char button titles, 10 rows total, 24-char row titles, 72-char descriptions,
// 1024-char interactive body). Re-check against Meta's docs if a send is rejected.
import type { Outbound } from './types.js';

export const LIMITS = {
  textBody: 4096,
  interactiveBody: 1024,
  headerText: 60,
  footerText: 60,
  buttons: 3,
  buttonTitle: 20,
  buttonId: 256,
  listButtonLabel: 20,
  listSections: 10,
  listRowsTotal: 10,
  listRowTitle: 24,
  listRowDescription: 72,
  listRowId: 200,
  listSectionTitle: 24,
  caption: 1024,
} as const;

const len = (s: string) => [...s].length; // count characters, not UTF-16 units

export function validateOutbound(m: Outbound): void {
  const errors: string[] = [];
  const max = (what: string, s: string | undefined, n: number, required = false) => {
    if (s === undefined || s === '') { if (required) errors.push(`${what} is required`); return; }
    if (len(s) > n) errors.push(`${what} is ${len(s)} chars, max ${n}: "${s.slice(0, 30)}..."`);
  };
  const unique = (what: string, values: string[]) => {
    if (new Set(values).size !== values.length) errors.push(`${what} must be unique`);
  };

  switch (m.kind) {
    case 'text':
      max('text', m.text, LIMITS.textBody, true);
      break;
    case 'buttons':
      max('body', m.text, LIMITS.interactiveBody, true);
      max('header', m.header, LIMITS.headerText);
      max('footer', m.footer, LIMITS.footerText);
      if (m.header && m.headerImage) errors.push('a button message has one header: text or image, not both');
      if (m.buttons.length < 1 || m.buttons.length > LIMITS.buttons) errors.push(`buttons: ${m.buttons.length}, allowed 1-${LIMITS.buttons}`);
      m.buttons.forEach((b, i) => { max(`button ${i + 1} title`, b.title, LIMITS.buttonTitle, true); max(`button ${i + 1} id`, b.id, LIMITS.buttonId, true); });
      unique('button titles', m.buttons.map((b) => b.title));
      unique('button ids', m.buttons.map((b) => b.id));
      break;
    case 'list': {
      max('body', m.text, LIMITS.interactiveBody, true);
      max('header', m.header, LIMITS.headerText);
      max('footer', m.footer, LIMITS.footerText);
      max('list button label', m.buttonLabel, LIMITS.listButtonLabel, true);
      if (m.sections.length < 1 || m.sections.length > LIMITS.listSections) errors.push(`sections: ${m.sections.length}, allowed 1-${LIMITS.listSections}`);
      const rows = m.sections.flatMap((s) => s.rows);
      if (rows.length < 1 || rows.length > LIMITS.listRowsTotal) errors.push(`list rows: ${rows.length}, allowed 1-${LIMITS.listRowsTotal}`);
      m.sections.forEach((s, i) => max(`section ${i + 1} title`, s.title, LIMITS.listSectionTitle, m.sections.length > 1));
      rows.forEach((r, i) => {
        max(`row ${i + 1} title`, r.title, LIMITS.listRowTitle, true);
        max(`row ${i + 1} description`, r.description, LIMITS.listRowDescription);
        max(`row ${i + 1} id`, r.id, LIMITS.listRowId, true);
      });
      unique('row titles', rows.map((r) => r.title));
      unique('row ids', rows.map((r) => r.id));
      break;
    }
    case 'location_request':
      max('body', m.text, LIMITS.interactiveBody, true);
      break;
    case 'location':
      if (!(Math.abs(m.lat) <= 90 && Math.abs(m.lng) <= 180)) errors.push('location out of range');
      break;
    case 'image':
    case 'document':
      max('caption', m.caption, LIMITS.caption);
      if (!m.url && !m.file) errors.push('url or file is required');
      break;
    case 'audio':
      if (!m.file) errors.push('file is required');
      break;
    case 'template':
      if (!/^[a-z0-9_]+$/.test(m.name)) errors.push('template name must be lowercase letters, digits and _');
      max('fallback text', m.fallbackText, LIMITS.interactiveBody, true);
      if (m.buttons) {
        if (m.buttons.length > LIMITS.buttons) errors.push(`template buttons: max ${LIMITS.buttons}`);
        m.buttons.forEach((b, i) => max(`button ${i + 1} title`, b.title, LIMITS.buttonTitle, true));
      }
      break;
  }
  if (errors.length) throw new Error(`Message breaks WhatsApp limits: ${errors.join('; ')}`);
}
