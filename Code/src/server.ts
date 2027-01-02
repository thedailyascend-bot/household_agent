// Two listeners, both on 127.0.0.1:
//  - local app (PORT): simulator, clock, later the admin dashboard. Never tunnelled.
//  - webhook app (WEBHOOK_PORT): Meta's /webhook and the static public website. The tunnel exposes this port alone.
import { timingSafeEqual } from 'node:crypto';
import type { Server } from 'node:http';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import './modules.js';
import { adminRouter } from './admin/routes.js';
import { settingsEditRouter } from './admin/settings-edit.js';
import { membersAdminRouter } from './admin/members.js';
import { requestsAdminRouter } from './admin/requests.js';
import { propertyAdminRouter } from './admin/property.js';
import { statsAdminRouter } from './admin/stats.js';
import { aiAdminRouter } from './admin/ai.js';
import { assistantAdminRouter } from './admin/assistant.js';
import { opsAdminRouter } from './admin/ops.js';
import { safetyAdminRouter } from './admin/safety.js';
import { notificationsAdminRouter } from './admin/notifications.js';
import { supportAdminRouter } from './admin/support.js';
import { authRouter, requireAdmin } from './admin/auth.js';
import { ensureRetentionScheduled } from './privacy/retention.js';
import { ensureMonthlyScheduled } from './reports/monthly.js';
import { ensureWeeklyScheduled } from './members/weekly.js';
import { ensureBackupScheduled } from './ops/backup.js';
import { pullStoredFiles, saveStoredFiles } from './ops/fileStore.js';
import { ensureRateScheduled } from './ops/rate.js';
import { reportsAdminRouter } from './admin/reports.js';
import { billingAdminRouter } from './admin/billing.js';
import { ensureBillingDailyScheduled } from './billing/announce.js';
import { useAiIfConfigured } from './services/ai.js';
import { checkOpenRazorpayLinks, paymentsRouter, razorpayWebhookRouter, startRazorpayPoller, stopRazorpayPoller } from './billing/payments.js';
import { background } from './background.js';
import { webhookRouter } from './channels/whatsapp/webhook.js';
import { websiteRouter } from './website/pages.js';
import { housePagesRouter } from './website/house.js';
import { profilePagesRouter } from './website/profile.js';
import { setLocalLinkBase } from './website/siteBase.js';
import { sendWhatsApp, whatsappConfigured } from './channels/whatsapp/client.js';
import { simRouter } from './channels/sim/routes.js';
import { loadClock } from './clock.js';
import { config, missingEnv } from './config.js';
import { closeDb } from './db/index.js';
import { migrate } from './db/migrate.js';
import { resetStuckJobs, runDueJobs, startWorker, stopWorker } from './jobs/queue.js';
import { setWhatsAppSender } from './messaging/outbox.js';

/** Refuses anything proxied (tunnel) or addressed to a non-local host name (DNS rebinding). */
function localOnly(req: Request, res: Response, next: NextFunction): void {
  const host = (req.get('host') ?? '').replace(/:\d+$/, '');
  const proxied = req.get('cf-connecting-ip') || req.get('x-forwarded-for');
  const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
  if (proxied || !loopback || !['localhost', '127.0.0.1'].includes(host)) { res.status(403).send('Local access only'); return; }
  // A page from another site open in the same browser must not be able to press dashboard buttons.
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.get('origin');
    const site = req.get('sec-fetch-site');
    if ((origin && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) || (site && site !== 'same-origin' && site !== 'none')) {
      res.status(403).send('Cross-site request refused');
      return;
    }
  }
  next();
}

export function createLocalApp(): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(localOnly);
  app.use(authRouter());      // /login and /logout are the only routes open without signing in
  app.use(requireAdmin);      // everything below needs a signed-in admin (no bypass, no "open when no admin exists")
  app.get('/', (_req, res) => res.redirect('/admin'));
  app.get('/health', (_req, res) => {
    res.json({ ok: true, agent: config.agentName, area: config.launchArea, billing: config.billingEnabled, whatsapp: whatsappConfigured(), notSetYet: missingEnv() });
  });
  mountAdminRoutes(app);
  return app;
}

/** The signed-in part: simulator, dashboard pages and their APIs (behind requireAdmin in both apps). */
function mountAdminRoutes(app: Express): void {
  app.use(simRouter());
  app.use(membersAdminRouter());
  app.use(requestsAdminRouter());
  app.use(propertyAdminRouter());
  app.use(statsAdminRouter());
  app.use(aiAdminRouter());
  app.use(assistantAdminRouter());
  app.use(opsAdminRouter());
  app.use(safetyAdminRouter());
  app.use(notificationsAdminRouter());
  app.use(supportAdminRouter());
  app.use(reportsAdminRouter());
  app.use(billingAdminRouter());
  app.use(paymentsRouter()); // TEST checkout: local port only, never tunnelled
  app.use(settingsEditRouter());
  app.use(adminRouter());
}

export function createWebhookApp(): Express {
  const app = express();
  app.disable('x-powered-by');
  app.get('/health', (_req, res) => res.json({ ok: true }));
  mountPublicRoutes(app);
  app.use((_req, res) => res.sendStatus(404));
  return app;
}

/** Open to the internet: website, token pages and the signature-checked webhooks. */
function mountPublicRoutes(app: Express): void {
  app.use(websiteRouter()); // public policy pages (static, no forms, no personal data)
  app.use(housePagesRouter()); // private house pages from property search links (token per seeker)
  app.use(profilePagesRouter()); // private job profile pages from a company's candidate list (token per company)
  app.use(webhookRouter());
  app.use(razorpayWebhookRouter()); // Razorpay payment_link.* events (signature-checked)
}

/** Live site: a dashboard button press must come from the site's own pages (no cross-site form posts). */
function sameOriginWrites(req: Request, res: Response, next: NextFunction): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.get('origin');
    const site = req.get('sec-fetch-site');
    let sameHost = true;
    if (origin) { try { sameHost = new URL(origin).host === req.get('host'); } catch { sameHost = false; } }
    if (!sameHost || (site && site !== 'same-origin' && site !== 'none')) { res.status(403).send('Cross-site request refused'); return; }
  }
  next();
}

/** Cold start on Vercel: same order as startServer, minus timers and listeners. Runs once per instance. */
let ready: Promise<void> | undefined;
function initServerless(): Promise<void> {
  ready ??= (async () => {
    await migrate();
    useAiIfConfigured();
    await loadClock();
    await ensureRetentionScheduled();
    await ensureMonthlyScheduled();
    await ensureBillingDailyScheduled();
    await ensureWeeklyScheduled();
    await ensureBackupScheduled();
    await ensureRateScheduled();
    if (whatsappConfigured()) setWhatsAppSender(sendWhatsApp);
  })().catch((e) => { ready = undefined; throw e; }); // a failed start is tried again on the next request
  return ready;
}

/**
 * One app for Vercel (serverless). Public routes and webhooks first, then sign-in, then the dashboard.
 * There are no background timers on Vercel, so due jobs run after each request (kept alive with waitUntil)
 * and on /cron/tick, which Supabase pg_cron calls every minute (see DEPLOY.md).
 */
export function createVercelApp(): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true);
  app.use(async (req, _res, next) => {
    try {
      await initServerless();
      await loadClock(); // a time-skip made on another instance moves this one's clock too
      // photos and documents: this instance's empty disk catches up with the database (not for the
      // dashboard's own scripts, styles and logo, which come with the app)
      if (!/^\/(brand\/|admin\/.*\.(js|css)$)/.test(req.path)) await pullStoredFiles();
      next();
    } catch (e) { next(e); }
  });
  app.use((req, res, next) => {
    // after each page or API call (not for scripts, styles and pictures): save new files, run due timers
    if (!/\.\w+$/.test(req.path)) res.on('finish', () => background(saveStoredFiles().then(() => runDueJobs()), 'After request'));
    next();
  });
  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.get('/cron/tick', async (req, res) => {
    const key = (req.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!config.cronSecret || key.length !== config.cronSecret.length || !timingSafeEqual(Buffer.from(key), Buffer.from(config.cronSecret))) {
      res.sendStatus(401);
      return;
    }
    const ran = await runDueJobs();
    await checkOpenRazorpayLinks().catch((e) => console.warn(`Razorpay check: ${(e as Error).message}`));
    res.json({ ok: true, jobsRun: ran, at: new Date().toISOString() });
  });
  mountPublicRoutes(app);
  app.use(sameOriginWrites);
  app.use(authRouter());
  app.use(requireAdmin);
  app.get('/admin/health', (_req, res) => {
    res.json({ ok: true, agent: config.agentName, area: config.launchArea, billing: config.billingEnabled, whatsapp: whatsappConfigured(), notSetYet: missingEnv() });
  });
  mountAdminRoutes(app);
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error('Request failed:', err.message);
    if (!res.headersSent) res.status(500).json({ error: config.supabase.databaseUrl ? 'Something went wrong. Try again.' : err.message });
  });
  return app;
}

const listen = (app: Express, port: number) =>
  new Promise<Server>((resolve, reject) => {
    const s = app.listen(port, '127.0.0.1', () => resolve(s));
    s.once('error', reject);
  });

export interface Running { local: Server; webhook: Server; stop(): Promise<void> }

/** Order matters: database and migrations first, then the job worker, then the listeners. */
export async function startServer(opts: { port?: number; webhookPort?: number; worker?: boolean } = {}): Promise<Running> {
  await migrate();
  useAiIfConfigured(); // AI request reader when ANTHROPIC_API_KEY is set (keywords stay as its fallback)
  await loadClock();
  await resetStuckJobs();
  await ensureRetentionScheduled();
  await ensureMonthlyScheduled();
  await ensureBillingDailyScheduled();
  await ensureWeeklyScheduled();
  await ensureBackupScheduled();
  await ensureRateScheduled();
  if (whatsappConfigured()) setWhatsAppSender(sendWhatsApp);
  if (opts.worker !== false) { startWorker(); startRazorpayPoller(); }
  const local = await listen(createLocalApp(), opts.port ?? config.port);
  const webhook = await listen(createWebhookApp(), opts.webhookPort ?? config.webhookPort);
  setLocalLinkBase(`http://localhost:${(webhook.address() as { port: number }).port}`); // house and policy links, when PUBLIC_SITE_URL is not set
  return {
    local, webhook,
    stop: async () => {
      await stopWorker();
      stopRazorpayPoller();
      await Promise.all([local, webhook].map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); })));
      await closeDb();
    },
  };
}
