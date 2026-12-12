// Dashboard: things that need the team (Home page card), backups, and the US$ to ₹ rate (AI usage page).
import express, { type Router } from 'express';
import { backupNow, backupStatus } from '../ops/backup.js';
import { getRate, refreshRate } from '../ops/rate.js';
import { markSeen, openTeamAlerts } from '../ops/teamAlerts.js';
import { currentAdmin } from './auth.js';

export function opsAdminRouter(): Router {
  const r = express.Router();
  r.use('/admin/api/ops', express.json({ limit: '5kb' }));

  r.get('/admin/api/ops', async (_req, res) => {
    res.json({ alerts: await openTeamAlerts(), backup: await backupStatus(), rate: await getRate() });
  });

  r.post('/admin/api/ops/alerts/seen', async (req, res) => {
    const id = req.body?.id === 'all' ? 'all' : Number(req.body?.id);
    if (id !== 'all' && !(id > 0)) { res.status(400).json({ error: 'Which alert?' }); return; }
    res.json({ ok: true, seen: await markSeen(id, currentAdmin()) });
  });

  r.post('/admin/api/ops/backup', async (_req, res) => {
    try {
      const b = await backupNow(currentAdmin());
      if (!b) { res.status(400).json({ error: 'Backups here are kept by the database provider (or this is a test database).' }); return; }
      res.json({ ok: true, backup: b });
    } catch (e) { res.status(500).json({ error: `Backup failed: ${(e as Error).message}` }); }
  });

  r.post('/admin/api/ops/rate', async (_req, res) => {
    try { res.json({ ok: true, rate: await refreshRate(currentAdmin()) }); }
    catch (e) { res.status(502).json({ error: `Could not get the rate: ${(e as Error).message}. The last rate is kept.` }); }
  });

  return r;
}
