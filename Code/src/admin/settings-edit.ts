// Editable settings: the dashboard reads and saves the business values that live in Code\.env.
// Secrets (tokens, API keys) are write-only: the dashboard learns only whether one is set, never its value.
// Saving rewrites just the changed lines of .env (comments and order kept), updates process.env and reloads
// config, so the change applies without a restart. Each save is recorded in the legal log by key name only.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import express, { type Router } from 'express';
import { audit } from '../audit.js';
import { config, reloadConfig } from '../config.js';
import { currentAdmin } from './auth.js';

type Check = (v: string) => string | null; // returns a problem, or null when fine

interface Field {
  key: string;
  label: string;
  help?: string;
  secret?: boolean;
  placeholder?: string;
  kind?: 'text' | 'email' | 'url' | 'date' | 'onoff' | 'textarea';
  check?: Check;
}

const len = (max: number): Check => (v) => (v.length > max ? `Keep it under ${max} characters.` : null);
const required: Check = (v) => (v ? null : 'This cannot be empty.');
const email: Check = (v) => (!v || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? null : 'Enter an email address like name@example.in.');
const url: Check = (v) => (!v || /^https?:\/\/[^\s]+$/.test(v) ? null : 'Enter a full address starting with https://');
const digits: Check = (v) => (!v || /^\d{10,15}$/.test(v.replace(/[\s+-]/g, '')) ? null : 'Use 10 to 15 digits with the country code, e.g. 919876543210.');
const date: Check = (v) => (!v || /^\d{4}-\d{2}-\d{2}$/.test(v) ? null : 'Use the format YYYY-MM-DD.');
const all = (...c: Check[]): Check => (v) => c.map((f) => f(v)).find(Boolean) ?? null;

export const SECTIONS: { id: string; title: string; description: string; fields: Field[] }[] = [
  {
    id: 'business', title: 'Business details', description: 'How the agent introduces itself and where it works.',
    fields: [
      { key: 'AGENT_NAME', label: 'Agent name', help: 'Shown to customers and on the website.', check: all(required, len(60)) },
      { key: 'LAUNCH_AREA', label: 'Launch area', help: 'The neighbourhood the service covers first.', check: all(required, len(60)) },
      { key: 'LAUNCH_DATE', label: 'Launch date', kind: 'date', help: 'Monthly reports start from month 2.', check: date },
      { key: 'AGENT_WHATSAPP_NUMBER', label: 'Agent WhatsApp number', placeholder: '919876543210', help: 'Digits with country code. Puts a scan-to-chat QR on property sheets.', check: digits },
    ],
  },
  {
    id: 'company', title: 'Company and website', description: 'Shown on the public website. Razorpay and DigiLocker review these.',
    fields: [
      { key: 'COMPANY_LEGAL_NAME', label: 'Legal company name', check: len(120) },
      { key: 'COMPANY_ADDRESS', label: 'Registered address', kind: 'textarea', check: len(240) },
      { key: 'CONTACT_EMAIL', label: 'Contact email', kind: 'email', check: email },
      { key: 'CONTACT_PHONE', label: 'Contact phone', placeholder: '+91 98765 43210', check: len(20) },
      { key: 'PUBLIC_SITE_URL', label: 'Website address', kind: 'url', placeholder: 'https://yourdomain.in', help: 'The privacy link in the consent notice becomes this address + /privacy.', check: url },
      { key: 'PRIVACY_POLICY_URL', label: 'Privacy policy address', kind: 'url', help: 'Only if the policy lives somewhere other than the website above.', check: url },
      { key: 'PRIVACY_POLICY_URL_TA', label: 'Tamil privacy policy address', kind: 'url', help: 'Linked from the Tamil consent notice. Empty: the website address + /privacy/ta.', check: url },
    ],
  },
  {
    id: 'privacy', title: 'Privacy (DPDP Act)', description: 'A named grievance officer is required before launch.',
    fields: [
      { key: 'GRIEVANCE_OFFICER_NAME', label: 'Grievance officer name', check: len(80) },
      { key: 'GRIEVANCE_OFFICER_EMAIL', label: 'Grievance officer email', kind: 'email', check: email },
      { key: 'DEMO_IDENTITY_CHECK', label: 'Demo ID check (stand-in for DigiLocker)', kind: 'onoff', help: 'Turn off before launch, then re-verify members marked "DEMO DigiLocker".' },
    ],
  },
  {
    id: 'whatsapp', title: 'WhatsApp (Meta)', description: 'From developers.facebook.com → your app → WhatsApp → API Setup.',
    fields: [
      { key: 'META_PHONE_NUMBER_ID', label: 'Phone number ID', check: all(len(40), (v) => (!v || /^\d+$/.test(v) ? null : 'Digits only.')) },
      { key: 'META_WABA_ID', label: 'WhatsApp Business Account ID', check: all(len(40), (v) => (!v || /^\d+$/.test(v) ? null : 'Digits only.')) },
      { key: 'META_ACCESS_TOKEN', label: 'Permanent access token', secret: true, help: 'From a Business Manager system user (the temporary one expires in 24 h).', check: len(1000) },
      { key: 'META_APP_SECRET', label: 'App secret', secret: true, help: 'App settings → Basic. Used to check webhook signatures.', check: len(200) },
      { key: 'META_VERIFY_TOKEN', label: 'Webhook verify token', secret: true, help: 'Any random text; type the same in Meta\'s webhook settings.', check: len(200) },
    ],
  },
  {
    id: 'ai', title: 'AI (Anthropic Haiku)', description: 'Optional. Reads requests and answers questions in the chat. Until a key is set, requests are read by keyword rules. Only Haiku models are used.',
    fields: [
      { key: 'ANTHROPIC_API_KEY', label: 'Anthropic API key', secret: true, check: len(300) },
      { key: 'AI_MODEL', label: 'Model', placeholder: 'claude-haiku-5-5', help: 'Haiku only: claude-haiku-5-5 (cheapest) or claude-haiku-4-5.', check: (v) => (!v || ['claude-haiku-5-5', 'claude-haiku-4-5'].includes(v) ? null : 'Only Haiku models are allowed: claude-haiku-5-5 or claude-haiku-4-5.') },
    ],
  },
  {
    id: 'voice', title: 'Voice notes (Azure Speech)', description: 'Optional, free plan. Listens to voice notes in Tamil and English, asks "is this correct?", and answers in writing and by voice. Until a key is set, people are asked to type.',
    fields: [
      { key: 'AZURE_SPEECH_KEY', label: 'Azure Speech key', secret: true, help: 'portal.azure.com → your Speech resource (pricing tier Free F0) → Keys and Endpoint → KEY 1.', check: len(300) },
      { key: 'AZURE_SPEECH_REGION', label: 'Azure region', placeholder: 'centralindia', help: 'The Location/Region shown next to the key. Empty: centralindia.', check: (v) => (!v || /^[a-z0-9]{3,30}$/.test(v) ? null : 'Small letters without spaces, e.g. centralindia.') },
    ],
  },
  {
    id: 'payments', title: 'Payments (Razorpay test mode)', description: 'Only needed once billing is switched on. Test keys only.',
    fields: [
      { key: 'RAZORPAY_KEY_ID', label: 'Key ID', placeholder: 'rzp_test_…', check: (v) => (!v || v.startsWith('rzp_test_') ? null : 'Only test keys (starting rzp_test_) are allowed here.') },
      { key: 'RAZORPAY_KEY_SECRET', label: 'Key secret', secret: true, check: len(200) },
      { key: 'RAZORPAY_WEBHOOK_SECRET', label: 'Webhook secret', secret: true, help: 'Optional. The secret you type when adding the webhook in Razorpay (Settings → Webhooks, event payment_link.paid). Without it, payments are still confirmed by asking Razorpay directly.', check: len(200) },
    ],
  },
  {
    id: 'advanced', title: 'Advanced', description: 'Rarely changed.',
    fields: [
      { key: 'PDF_BROWSER', label: 'PDF printer (browser path)', help: 'Headless Edge or Chrome used to print property sheets.', check: len(300) },
    ],
  },
];

const FIELDS = new Map(SECTIONS.flatMap((s) => s.fields.map((f) => [f.key, f] as const)));
const envPath = () => path.resolve('.env');

/** Writes KEY=value lines into .env, keeping everything else as it was. */
function writeEnv(changes: Record<string, string>): void {
  const file = envPath();
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text ? text.split(/\r?\n/) : [];
  const done = new Set<string>();
  // single quotes are taken literally by dotenv (safe for Windows paths); values never contain double quotes
  const fmt = (v: string) => (!/[\s#'"=\\]/.test(v) ? v : v.includes("'") ? `"${v}"` : `'${v}'`);
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*([A-Z0-9_]+)\s*=/.exec(lines[i]);
    if (m && m[1] in changes) {
      if (done.has(m[1])) { lines[i] = `# ${lines[i]}  (duplicate, replaced from the dashboard)`; continue; }
      lines[i] = `${m[1]}=${fmt(changes[m[1]])}`;
      done.add(m[1]);
    }
  }
  const added = Object.keys(changes).filter((k) => !done.has(k));
  if (added.length) {
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    lines.push('', '# --- Saved from the dashboard ---', ...added.map((k) => `${k}=${fmt(changes[k])}`));
  }
  // write to a temp file and swap it in, so a crash never leaves a half-written .env
  const tmp = `${file}.saving`;
  writeFileSync(tmp, lines.join(eol).replace(new RegExp(`(${eol})*$`), '') + eol, 'utf8');
  renameSync(tmp, file);
}

const current = (k: string) => (process.env[k] ?? '').trim();

/** Checks dashboard values with each field's rules. Returns the cleaned changes and any problems per key. */
function validate(values: Record<string, unknown>): { changes: Record<string, string>; problems: Record<string, string> } {
  const changes: Record<string, string> = {};
  const problems: Record<string, string> = {};
  for (const [k, raw] of Object.entries(values)) {
    const f = FIELDS.get(k);
    if (!f) { problems[k] = 'This setting cannot be changed from the dashboard.'; continue; }
    if (typeof raw !== 'string') { problems[k] = 'Invalid value.'; continue; }
    let v = raw.trim();
    if (/[\r\n"]/.test(f.kind === 'textarea' ? v.replace(/\r?\n/g, ', ') : v)) { problems[k] = 'Remove line breaks and double quotes.'; continue; }
    if (f.kind === 'textarea') v = v.replace(/\s*,?\s*\r?\n\s*/g, ', ');
    if (f.kind === 'onoff') v = v === 'off' ? 'off' : 'on';
    if (k === 'AGENT_WHATSAPP_NUMBER') v = v.replace(/[\s+-]/g, '');
    const problem = f.check?.(v);
    if (problem) { problems[k] = problem; continue; }
    if (v !== current(k)) changes[k] = v;
  }
  return { changes, problems };
}

export function settingsEditRouter(): Router {
  const r = express.Router();
  r.use('/admin/api/settings', express.json({ limit: '50kb' }));

  /** Values to edit. Secrets come back only as set / not set. */
  r.get('/admin/api/settings/edit', (_req, res) => {
    res.json({
      demo: !!process.env.HH_DEMO,
      envFile: envPath(),
      sections: SECTIONS.map((s) => ({
        ...s,
        fields: s.fields.map(({ check: _c, ...f }) => (f.secret ? { ...f, isSet: !!current(f.key) } : { ...f, value: f.kind === 'onoff' ? (current(f.key) === 'off' ? 'off' : 'on') : current(f.key) })),
      })),
    });
  });

  /** Save changed values. Body: { values: { KEY: "value", ... } }; an empty secret means "remove it". */
  // Same rules as saving, nothing written: the form checks each field as the admin leaves it.
  r.post('/admin/api/settings/check', (req, res) => {
    const { problems } = validate((req.body?.values ?? {}) as Record<string, unknown>);
    res.json({ problems });
  });

  r.post('/admin/api/settings/save', async (req, res) => {
    const { changes, problems } = validate((req.body?.values ?? {}) as Record<string, unknown>);
    if (Object.keys(problems).length) return res.status(400).json({ error: 'Some values need fixing. Nothing was saved.', problems });
    const keys = Object.keys(changes);
    if (!keys.length) return res.json({ ok: true, saved: [] });
    if (config.serverless) {
      return res.status(400).json({ error: 'On the live (Vercel) site settings cannot be saved here. Change them in Vercel: Project → Settings → Environment Variables, then redeploy. Nothing was saved.' });
    }
    try {
      writeEnv(changes);
    } catch (e) {
      return res.status(500).json({ error: `Could not write ${envPath()}: ${(e as Error).message}` });
    }
    for (const k of keys) process.env[k] = changes[k];
    reloadConfig();
    // key names only: values (even business ones) stay out of the permanent log
    await audit({ actor: currentAdmin() ?? 'admin', action: 'settings.changed', data: { keys, secrets: keys.filter((k) => FIELDS.get(k)?.secret) } });
    res.json({ ok: true, saved: keys });
  });

  return r;
}
