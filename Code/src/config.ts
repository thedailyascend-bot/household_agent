import 'dotenv/config';
import os from 'node:os';
import path from 'node:path';

const str = (name: string, fallback = ''): string => (process.env[name] ?? fallback).trim();

function build() {
  /** Running as a Vercel function (or told to act like one): one public app, no timers, read-only disk. */
  const serverless = !!process.env.VERCEL || str('SERVERLESS') === 'true';
  /** On Vercel the public address defaults to the project's production domain. */
  const vercelUrl = str('VERCEL_PROJECT_PRODUCTION_URL') || str('VERCEL_URL');
  const siteUrl = (str('PUBLIC_SITE_URL') || (serverless && vercelUrl ? `https://${vercelUrl}` : '')).replace(/\/+$/, '');
  return {
  serverless,
  /** Secret for /cron/tick (Supabase pg_cron or Vercel cron runs the due timers through it). */
  cronSecret: str('CRON_SECRET'),
  agentName: str('AGENT_NAME', 'Household Agent'),
  launchArea: str('LAUNCH_AREA', 'Ambattur'),
  /** Simulator + admin (localhost only, never tunnelled). */
  port: Number(str('PORT', '3000')),
  /** Meta webhook only. This is the one port the tunnel exposes. */
  webhookPort: Number(str('WEBHOOK_PORT', '3001')),
  /** Our first answer comes about this long after their message (reading and typing). None on a test database. */
  replyPauseMs: Number(str('REPLY_PAUSE_MS', str('DATA_DIR') === 'memory' ? '0' : '2000')) || 0,
  /** The AI reads every message, and the fixed answer prepared for it, before it goes out. */
  aiReadsReplies: str('AI_READS_REPLIES', 'on') !== 'off',
  billingEnabled: str('BILLING_ENABLED', 'false') === 'true',
  /** Local database and uploaded files live here (used when DATABASE_URL / SUPABASE_URL are empty). */
  dataDir: str('DATA_DIR', serverless ? '/tmp/household-agent' : './data'),
  /** DPDP Act: named grievance officer. Never invented: shown as missing until set in .env. */
  grievance: {
    name: str('GRIEVANCE_OFFICER_NAME'),
    email: str('GRIEVANCE_OFFICER_EMAIL'),
  },
  /** DEMO stand-in for DigiLocker in registration. Turn off (DEMO_IDENTITY_CHECK=off) before launch. */
  demoIdentityCheck: str('DEMO_IDENTITY_CHECK', 'on') !== 'off',
  /** Launch date (YYYY-MM-DD): monthly reports start from month 2 (PDF p2). Shown as missing until set. */
  launchDate: /^\d{4}-\d{2}-\d{2}$/.test(str('LAUNCH_DATE')) ? str('LAUNCH_DATE') : '',
  /** The agent's own WhatsApp number (digits), for the QR on property sheets. Changes at launch. */
  agentWhatsAppNumber: str('AGENT_WHATSAPP_NUMBER').replace(/\D/g, ''),
  /** Browser used to print PDF sheets (headless). Defaults to Microsoft Edge on Windows. */
  pdfBrowser: str('PDF_BROWSER', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'),
  /** Public website address (Phase 11), e.g. https://example.in — the pages are served on the webhook port. */
  siteUrl,
  /** Public privacy policy page: PRIVACY_POLICY_URL, else PUBLIC_SITE_URL + /privacy. */
  privacyUrl: str('PRIVACY_POLICY_URL') || (siteUrl ? `${siteUrl}/privacy` : ''),
  /** Tamil privacy policy and terms page, linked from the Tamil consent notice: PRIVACY_POLICY_URL_TA, else
   *  PUBLIC_SITE_URL + /privacy/ta (a placeholder until the lawyer-reviewed Tamil text exists), else the English one. */
  privacyUrlTa: str('PRIVACY_POLICY_URL_TA') || (siteUrl ? `${siteUrl}/privacy/ta` : '') || str('PRIVACY_POLICY_URL'),
  /** Business details shown on the website (Razorpay and DigiLocker ask for them). Never invented. */
  company: {
    legalName: str('COMPANY_LEGAL_NAME'),
    address: str('COMPANY_ADDRESS'),
    email: str('CONTACT_EMAIL'),
    phone: str('CONTACT_PHONE'),
  },
  meta: {
    phoneNumberId: str('META_PHONE_NUMBER_ID'),
    wabaId: str('META_WABA_ID'),
    accessToken: str('META_ACCESS_TOKEN'),
    appSecret: str('META_APP_SECRET'),
    verifyToken: str('META_VERIFY_TOKEN'),
    graphVersion: str('META_GRAPH_VERSION', 'v26.0'),
  },
  anthropic: {
    apiKey: str('ANTHROPIC_API_KEY'),
    model: str('AI_MODEL', 'claude-haiku-5-5'),
    /** Rupees per US dollar, for showing AI costs in rupees (the API bills in US$). */
    usdToInr: Number(str('USD_TO_INR', '88')) || 88,
  },
  /** Speech (Azure Speech, free plan): voice notes are heard, and answered by voice too. Off until the key is set. */
  voice: {
    apiKey: str('AZURE_SPEECH_KEY'),
    /** Where the Speech resource was created. */
    region: str('AZURE_SPEECH_REGION', 'centralindia').toLowerCase().replace(/[^a-z0-9]/g, '') || 'centralindia',
  },
  razorpay: {
    keyId: str('RAZORPAY_KEY_ID'),
    keySecret: str('RAZORPAY_KEY_SECRET'),
    webhookSecret: str('RAZORPAY_WEBHOOK_SECRET'),
  },
  supabase: {
    databaseUrl: str('DATABASE_URL'),
    url: str('SUPABASE_URL').replace(/\/+$/, ''),
    serviceRoleKey: str('SUPABASE_SERVICE_ROLE_KEY'),
  },
  } as const;
}

export const config = build();

/**
 * Re-reads process.env into the same config object, so settings saved from the dashboard apply at once.
 * Every module reads config.x when it needs it (none keeps a copy), so nothing else has to change.
 * PORT, WEBHOOK_PORT and DATA_DIR are not editable from the dashboard: they only take effect on restart.
 */
export function reloadConfig(): void {
  Object.assign(config as Record<string, unknown>, build());
}

/** Folder for photos sent in chat and generated files. */
export function uploadsDir(): string {
  return config.dataDir === 'memory' ? path.join(os.tmpdir(), 'household-agent-uploads') : path.resolve(config.dataDir, 'uploads');
}

/** Listing photos and generated PDF sheets (shown to seekers; removed with the listing). */
export function filesDir(): string {
  return config.dataDir === 'memory' ? path.join(os.tmpdir(), 'household-agent-files') : path.resolve(config.dataDir, 'files');
}

/** Private folder for verification photos (ID, selfie). Served only through the logged admin route. */
export function privateDir(): string {
  return config.dataDir === 'memory' ? path.join(os.tmpdir(), 'household-agent-private') : path.resolve(config.dataDir, 'private');
}

/** Keys added later (decision 4 Dec 2026). Until then the web simulator and local database are used. */
export function missingEnv(): string[] {
  const later = [
    'META_PHONE_NUMBER_ID', 'META_WABA_ID', 'META_ACCESS_TOKEN', 'META_APP_SECRET',
    'ANTHROPIC_API_KEY', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET',
  ];
  return later.filter((n) => !str(n));
}
